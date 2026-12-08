import { digestHex, identifier, object, quantity } from '../wire/fields.js';
import { WarehouseDatabase, WarehouseError } from '../warehouse/database.js';
import { checkWindow, requireShipment } from '../warehouse/intake.js';
import { requireManifest, type Manifest } from '../warehouse/loading.js';
import { getCompartment, listCompartmentsForLoad, type CompartmentRow } from '../warehouse/compartments.js';
import { decodeReceipt, encodeReceipt, type CabinetCartonEvidence, type CabinetReceipt, type CartonEvidence, type ReceiptScope } from './receipt.js';

type Confirmation = { digest: string; seal: string; at: number };
type SavedRelease = { operator: string; confirmed_at: number; digest: string; body: Uint8Array };
type SavedCompartmentRelease = SavedRelease & { compartment: string; released_grams: number };
type ReleaseResult = { outcome: 'released' | 'duplicate'; digest: string; confirmedAt: number };
type CompartmentReleaseResult = ReleaseResult & { compartmentId: string };

function confirmation(input: Record<string, unknown>): Confirmation {
  return {
    digest: digestHex(input.digest, 'digest'),
    seal: identifier(input.seal, 'seal'),
    at: quantity(input.at, 'at', 1, 253402300799999),
  };
}

function matchLoad(load: Manifest, check: Confirmation): void {
  if (load.digest !== check.digest || load.seal !== check.seal) {
    throw new WarehouseError('LOAD_EVIDENCE', '封签或装柜包摘要与在库申报不符', { loadId: load.packet });
  }
  if (check.at < load.issued_at) {
    throw new WarehouseError('CONFIRMATION_TIME', '确认时间早于装柜申报', { loadId: load.packet }, 422);
  }
}

export function cancelLoad(db: WarehouseDatabase, shipmentId: string, loadId: string, input: unknown): {
  outcome: 'canceled' | 'duplicate';
  canceledAt: number;
} {
  const check = confirmation(object(input, 'cancellation'));
  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    const load = requireManifest(db, shipmentId, loadId);
    matchLoad(load, check);
    if (load.released_at !== null) {
      throw new WarehouseError('ALREADY_RELEASED', '已签放的柜不能撤销装柜', { loadId });
    }
    if (load.canceled_at !== null) {
      if (check.at !== load.canceled_at) {
        throw new WarehouseError('ALREADY_CANCELED', '装柜已有不同的撤销时间', { loadId });
      }
      return { outcome: 'duplicate', canceledAt: check.at };
    }
    checkWindow(shipment, check.at);
    db.sql.prepare('UPDATE loads SET canceled_at = ? WHERE shipment = ? AND packet = ?')
      .run(check.at, shipmentId, loadId);
    db.sql.prepare('DELETE FROM carton_claims WHERE shipment = ? AND load = ?').run(shipmentId, loadId);
    return { outcome: 'canceled', canceledAt: check.at };
  });
}

export function confirmRelease(db: WarehouseDatabase, shipmentId: string, loadId: string, input: unknown): ReleaseResult {
  const body = object(input, 'release');
  const check = confirmation(body);
  const operator = identifier(body.operator, 'operator');
  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    const load = requireManifest(db, shipmentId, loadId);
    const packetKind = db.one<{ kind: string }>(
      'SELECT kind FROM packets WHERE shipment = ? AND id = ?', shipmentId, load.packet,
    );
    if (packetKind?.kind === 'cabinet') {
      throw new WarehouseError(
        'COMPARTMENT_RELEASE_REQUIRED',
        '分舱运输柜须按舱位签放，分舱回执会同时列明已签放与仍未签放的范围',
        { loadId, compartmentEndpoint: `/shipments/${shipmentId}/loads/${loadId}/compartments/{compartment}/release` },
        409,
      );
    }
    matchLoad(load, check);
    if (load.canceled_at !== null) {
      throw new WarehouseError('LOAD_CANCELED', '已撤销的装柜不能签放', { loadId });
    }
    const existing = db.one<SavedRelease>(
      'SELECT * FROM releases WHERE shipment = ? AND load = ?', shipmentId, loadId,
    );
    if (existing) {
      if (existing.operator !== operator || existing.confirmed_at !== check.at) {
        throw new WarehouseError('RELEASE_CONFLICT', '已签放的柜具有不同的经办人或确认时间', { loadId });
      }
      return { outcome: 'duplicate', digest: existing.digest, confirmedAt: existing.confirmed_at };
    }
    checkWindow(shipment, check.at);
    const cartons = db.all<CartonEvidence>(`
      SELECT s.position, s.carton AS cartonId, s.grams, c.grade, p.digest AS packingDigest
      FROM slots s
      JOIN carton_claims a ON a.shipment = s.shipment AND a.carton = s.carton AND a.load = s.load
      JOIN cartons c ON c.shipment = s.shipment AND c.id = s.carton
      JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
      WHERE s.shipment = ? AND s.load = ?
      ORDER BY s.position
    `, shipmentId, loadId);
    const recorded = db.one<{ rows: number }>(
      'SELECT rows FROM packets WHERE shipment = ? AND id = ?', shipmentId, loadId,
    );
    if (cartons.length !== recorded?.rows) {
      throw new WarehouseError('CLAIMS_INCOMPLETE', '占用箱明细不完整，无法签发回执', { loadId }, 500);
    }
    const receipt = encodeReceipt({
      shipmentId, loadId, destination: shipment.destination, containerId: load.container,
      seal: load.seal, loadDigest: load.digest, operator, confirmedAt: check.at, grams: load.grams, cartons,
    });
    const digest = receipt.subarray(-32).toString('hex');
    db.sql.prepare(`
      INSERT INTO releases (shipment, load, operator, confirmed_at, digest, body) VALUES (?, ?, ?, ?, ?, ?)
    `).run(shipmentId, loadId, operator, check.at, digest, receipt);
    return { outcome: 'released', digest, confirmedAt: check.at };
  });
}

export function issuedReceipt(db: WarehouseDatabase, shipmentId: string, loadId: string): Buffer {
  const saved = db.one<SavedRelease>(
    'SELECT operator, confirmed_at, digest, body FROM releases WHERE shipment = ? AND load = ?', shipmentId, loadId,
  );
  if (saved) {
    const bytes = Buffer.from(saved.body);
    if (decodeReceipt(bytes).digest !== saved.digest) {
      throw new WarehouseError('RECEIPT_STORAGE', '在库回执摘要与登记不符', { shipmentId, loadId }, 500);
    }
    return bytes;
  }
  // 分舱柜没有整柜签放记录时，退回该柜最近一次分舱签放回执。
  const compartmentSaved = db.one<SavedCompartmentRelease>(
    `SELECT operator, confirmed_at, digest, body, compartment, released_grams
     FROM compartment_releases WHERE shipment = ? AND load = ?
     ORDER BY confirmed_at DESC, compartment ASC LIMIT 1`, shipmentId, loadId,
  );
  if (compartmentSaved) {
    const bytes = Buffer.from(compartmentSaved.body);
    if (decodeReceipt(bytes).digest !== compartmentSaved.digest) {
      throw new WarehouseError('RECEIPT_STORAGE', '在库分舱回执摘要与登记不符', { shipmentId, loadId }, 500);
    }
    return bytes;
  }
  throw new WarehouseError('RECEIPT_PENDING', '该柜尚没有可领取的放行回执', { shipmentId, loadId }, 404);
}

function scopeCartons(compartment: CompartmentRow): ReceiptScope['cartons'] {
  if (compartment.plan) {
    try {
      const planned = JSON.parse(compartment.plan) as Array<{ cartonId: string; grams: number }>;
      if (Array.isArray(planned)) {
        const total = planned.reduce((sum, item) => sum + item.grams, 0);
        if (planned.length > 0 && total === compartment.grams) {
          return planned.map((item) => ({ cartonId: item.cartonId, grams: item.grams }));
        }
      }
    } catch {
      // 计划不可用时按无明细范围处理。
    }
  }
  return [];
}

function buildCabinetReceipt(
  db: WarehouseDatabase,
  params: {
    shipmentId: string;
    load: Manifest;
    destination: string;
    operator: string;
    confirmedAt: number;
  },
): Buffer {
  const { shipmentId, load, destination, operator, confirmedAt } = params;
  const compartments = listCompartmentsForLoad(db, shipmentId, load.packet);
  const scopes: ReceiptScope[] = compartments.map((compartment) => {
    const cartons = compartment.status === 'staged' || compartment.status === 'released'
      ? db.all<{ carton: string; grams: number }>(
        'SELECT carton, grams FROM slots WHERE shipment = ? AND load = ? AND compartment = ? ORDER BY compartment_position',
        shipmentId, load.packet, compartment.id,
      ).map((row) => ({ cartonId: row.carton, grams: row.grams }))
      : scopeCartons(compartment);
    const complete = cartons.length > 0 && cartons.reduce((sum, item) => sum + item.grams, 0) === compartment.grams;
    return {
      compartmentId: compartment.id,
      position: compartment.ordinal,
      status: compartment.status === 'released' ? 'released' as const : 'pending' as const,
      grams: compartment.grams,
      complete,
      cartons,
      ...(compartment.status !== 'released' && compartment.error_code
        ? { code: compartment.error_code }
        : {}),
    };
  });
  const evidence = db.all<CabinetCartonEvidence>(`
    SELECT s.compartment AS compartmentId, s.compartment_position AS position,
           s.carton AS cartonId, s.grams, c.grade, p.digest AS packingDigest
    FROM slots s
    JOIN compartments cm ON cm.shipment = s.shipment AND cm.load = s.load AND cm.id = s.compartment
      AND cm.status = 'released'
    JOIN cartons c ON c.shipment = s.shipment AND c.id = s.carton
    JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
    WHERE s.shipment = ? AND s.load = ?
    ORDER BY s.compartment, s.compartment_position
  `, shipmentId, load.packet);
  const releasedGrams = scopes.filter((scope) => scope.status === 'released').reduce((sum, scope) => sum + scope.grams, 0);
  const pendingGrams = scopes.filter((scope) => scope.status === 'pending').reduce((sum, scope) => sum + scope.grams, 0);
  const receipt: CabinetReceipt = {
    receiptKind: 'cabinet',
    shipmentId,
    loadId: load.packet,
    destination,
    containerId: load.container,
    seal: load.seal,
    loadDigest: load.digest,
    operator,
    confirmedAt,
    grams: load.grams,
    releasedGrams,
    pendingGrams,
    scopes,
    cartons: evidence,
  };
  return encodeReceipt(receipt) as Buffer;
}

export function releaseCompartment(
  db: WarehouseDatabase,
  shipmentId: string,
  loadId: string,
  compartmentId: string,
  input: unknown,
): CompartmentReleaseResult {
  const body = object(input, 'release');
  const check = confirmation(body);
  const operator = identifier(body.operator, 'operator');
  return db.transaction(() => {
    const shipment = requireShipment(db, shipmentId);
    const load = requireManifest(db, shipmentId, loadId);
    if (load.canceled_at !== null) {
      throw new WarehouseError('LOAD_CANCELED', '已撤销的装柜不能签放舱位', { loadId });
    }
    const compartment = getCompartment(db, shipmentId, loadId, compartmentId);
    if (!compartment) {
      throw new WarehouseError('COMPARTMENT_UNKNOWN', '舱位尚未入账，不能签放', { shipmentId, loadId, compartmentId }, 404);
    }
    // 封签必须是本柜真实封签；摘要可核对柜交接包或该舱最近一次入账包。
    if (load.seal !== check.seal) {
      throw new WarehouseError('LOAD_EVIDENCE', '封签与在库柜申报不符', { loadId });
    }
    if (check.digest !== load.digest && check.digest !== compartment.digest) {
      throw new WarehouseError('LOAD_EVIDENCE', '封签或装柜包摘要与在库申报不符', { loadId, compartmentId });
    }
    if (check.at < load.issued_at) {
      throw new WarehouseError('CONFIRMATION_TIME', '确认时间早于装柜申报', { loadId }, 422);
    }
    const existing = db.one<SavedCompartmentRelease>(
      'SELECT operator, confirmed_at, digest, body, compartment, released_grams FROM compartment_releases WHERE shipment = ? AND load = ? AND compartment = ?',
      shipmentId, loadId, compartmentId,
    );
    if (existing) {
      if (existing.operator !== operator || existing.confirmed_at !== check.at) {
        throw new WarehouseError('RELEASE_CONFLICT', '已签放舱具有不同的经办人或确认时间', { loadId, compartmentId });
      }
      return { outcome: 'duplicate', digest: existing.digest, confirmedAt: existing.confirmed_at, compartmentId };
    }
    if (compartment.status === 'released') {
      throw new WarehouseError('COMPARTMENT_RELEASE_STATE', '舱位已签放但缺少回执登记', { loadId, compartmentId }, 500);
    }
    if (compartment.status !== 'staged') {
      throw new WarehouseError('COMPARTMENT_NOT_READY', '该舱证据尚未完整核实，继续等待完整证据后才能签放', {
        loadId, compartmentId, status: compartment.status, code: compartment.error_code ?? '',
      }, 409);
    }
    checkWindow(shipment, check.at);
    db.sql.prepare('UPDATE compartments SET status = ?, updated_at = ? WHERE shipment = ? AND load = ? AND id = ?')
      .run('released', check.at, shipmentId, loadId, compartmentId);
    const receipt = buildCabinetReceipt(db, {
      shipmentId, load, destination: shipment.destination, operator, confirmedAt: check.at,
    });
    const digest = receipt.subarray(-32).toString('hex');
    db.sql.prepare(`
      INSERT INTO compartment_releases
        (shipment, load, compartment, operator, confirmed_at, digest, body, released_grams)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(shipmentId, loadId, compartmentId, operator, check.at, digest, receipt, compartment.grams);
    return { outcome: 'released', digest, confirmedAt: check.at, compartmentId };
  });
}

export function issuedCompartmentReceipt(
  db: WarehouseDatabase,
  shipmentId: string,
  loadId: string,
  compartmentId: string,
): Buffer {
  const saved = db.one<SavedCompartmentRelease>(
    'SELECT operator, confirmed_at, digest, body, compartment, released_grams FROM compartment_releases WHERE shipment = ? AND load = ? AND compartment = ?',
    shipmentId, loadId, compartmentId,
  );
  if (!saved) {
    throw new WarehouseError('RECEIPT_PENDING', '该舱尚没有可领取的放行回执', { shipmentId, loadId, compartmentId }, 404);
  }
  const bytes = Buffer.from(saved.body);
  if (decodeReceipt(bytes).digest !== saved.digest) {
    throw new WarehouseError('RECEIPT_STORAGE', '在库分舱回执摘要与登记不符', { shipmentId, loadId, compartmentId }, 500);
  }
  return bytes;
}

// 供 HTTP 层与测试复用的旧回执证据类型保持导出。
export type { CartonEvidence };
