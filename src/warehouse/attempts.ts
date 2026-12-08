import { sha256 } from '../wire/envelope.js';
import { identifier, quantity } from '../wire/fields.js';
import { WarehouseDatabase, WarehouseError } from './database.js';

export type AttemptOutcome = 'accepted' | 'duplicate' | 'partial' | 'rejected';
export type AttemptSource = 'ingest' | 'inspect';

export type AttemptRecord = {
  id: number;
  shipment: string | null;
  packet: string | null;
  kind: string | null;
  source: AttemptSource;
  outcome: AttemptOutcome;
  code: string | null;
  message: string | null;
  detail: Record<string, unknown>;
  byte_count: number;
  input_digest: string | null;
  created_at: number;
};

export type AttemptInput = {
  shipment?: string | null;
  packet?: string | null;
  kind?: string | null;
  source: AttemptSource;
  outcome: AttemptOutcome;
  code?: string | null;
  message?: string | null;
  detail?: unknown;
  byteCount: number;
  inputBytes?: Buffer;
  inputDigest?: string | null;
  createdAt?: number;
};

export function digestOf(bytes: Buffer): string {
  return sha256(bytes).toString('hex');
}

export function logAttempt(db: WarehouseDatabase, input: AttemptInput): AttemptRecord {
  const detail = input.detail === undefined ? {} : input.detail;
  const row = db.sql.prepare(`
    INSERT INTO packet_attempts
      (shipment, packet, kind, source, outcome, code, message, detail, byte_count, input_digest, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.shipment ?? null,
    input.packet ?? null,
    input.kind ?? null,
    input.source,
    input.outcome,
    input.code ?? null,
    input.message ?? null,
    JSON.stringify(detail ?? {}),
    input.byteCount,
    input.inputDigest ?? (input.inputBytes ? digestOf(input.inputBytes) : null),
    input.createdAt ?? Date.now(),
  );
  const id = Number(row.lastInsertRowid);
  return {
    id,
    shipment: input.shipment ?? null,
    packet: input.packet ?? null,
    kind: input.kind ?? null,
    source: input.source,
    outcome: input.outcome,
    code: input.code ?? null,
    message: input.message ?? null,
    detail: detail as Record<string, unknown>,
    byte_count: input.byteCount,
    input_digest: input.inputDigest ?? (input.inputBytes ? digestOf(input.inputBytes) : null),
    created_at: input.createdAt ?? Date.now(),
  };
}

function parseRecord(row: Record<string, unknown>): AttemptRecord {
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.detail ?? '{}')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      detail = parsed as Record<string, unknown>;
    }
  } catch {
    detail = { raw: String(row.detail ?? '') };
  }
  return {
    id: Number(row.id),
    shipment: (row.shipment as string | null) ?? null,
    packet: (row.packet as string | null) ?? null,
    kind: (row.kind as string | null) ?? null,
    source: row.source as AttemptSource,
    outcome: row.outcome as AttemptOutcome,
    code: (row.code as string | null) ?? null,
    message: (row.message as string | null) ?? null,
    detail,
    byte_count: Number(row.byte_count),
    input_digest: (row.input_digest as string | null) ?? null,
    created_at: Number(row.created_at),
  };
}

export function listAttempts(
  db: WarehouseDatabase,
  shipment: string,
  query: URLSearchParams,
): { items: AttemptRecord[]; next: string | null } {
  const after = query.has('after') ? identifier(query.get('after'), 'after') : '';
  const limitText = query.get('limit');
  if (limitText !== null && !/^[1-9][0-9]{0,2}$/.test(limitText)) {
    throw new WarehouseError('PAGE_LIMIT', '每页条数须使用 1 至 100 的十进制整数', {}, 422);
  }
  const pageSize = limitText === null ? 25 : quantity(Number(limitText), 'limit', 1, 100);
  return db.transaction(() => {
    const rows = db.all<Record<string, unknown>>(`
      SELECT id, shipment, packet, kind, source, outcome, code, message, detail,
             byte_count, input_digest, created_at
      FROM packet_attempts WHERE shipment = ? AND id > ? ORDER BY id ASC LIMIT ?
    `, shipment, after === '' ? 0 : Number(after), pageSize + 1);
    const more = rows.length > pageSize;
    const items = rows.slice(0, pageSize).map(parseRecord);
    return { items, next: more ? String(items[items.length - 1]!.id) : null };
  }, true);
}
