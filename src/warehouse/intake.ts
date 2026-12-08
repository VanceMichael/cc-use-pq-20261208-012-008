import { decodeSubmission, peekPacketIdentity, MAX_LOAD_GRAMS, type Packet } from '../wire/packets.js';
import { array, identifier, object, quantity, WireError } from '../wire/fields.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { recordCartons, recordSort } from './packing.js';
import { recordLoad } from './loading.js';
import { recordCabinet, type CabinetVerdict } from './compartments.js';
import { logAttempt } from './attempts.js';
import { MAX_FRAMES } from '../wire/envelope.js';

export type Role = 'sort' | 'pack' | 'load' | 'cabinet';

export type Shipment = {
  id: string;
  destination: string;
  grades: string;
  min_cartons: number;
  max_grams: number;
  opens_at: number;
  closes_at: number;
};

export type IncomingPacket = {
  id: string;
  device: string;
  kind: Role;
  digest: string;
  issued_at: number;
  rows: number;
};

export function requireShipment(db: WarehouseDatabase, id: string): Shipment {
  const shipment = db.one<Shipment>('SELECT * FROM shipments WHERE id = ?', id);
  if (!shipment) {
    throw new WarehouseError('SHIPMENT_UNKNOWN', '出口批次未建档', { shipmentId: id }, 404);
  }
  return shipment;
}

export function checkWindow(shipment: Shipment, timestamp: number): void {
  if (timestamp < shipment.opens_at || timestamp > shipment.closes_at) {
    throw new WarehouseError('OUTSIDE_WINDOW', '办理时间不在出口批次窗口内', {
      shipmentId: shipment.id,
      timestamp,
    });
  }
}

function deviceRole(value: unknown): Role {
  if (value === 'sort' || value === 'pack' || value === 'load') {
    return value;
  }
  throw new WireError('FIELD', '设备角色须为 sort、pack 或 load', { field: 'role' });
}

export function registerShipment(db: WarehouseDatabase, input: unknown): Shipment {
  const body = object(input, 'shipment');
  const id = identifier(body.id, 'shipmentId');
  const destination = identifier(body.destination, 'destination');
  const grades = array(body.allowedGrades, 'allowedGrades', 1, 2).map((value) => {
    if (value === 'A' || value === 'B') {
      return value;
    }
    throw new WireError('FIELD', '出口接收等级需为 A 或 B', { field: 'allowedGrades' });
  });
  if (new Set(grades).size !== grades.length) {
    throw new WireError('FIELD', '出口接收等级重复', { field: 'allowedGrades' });
  }
  const minCartons = quantity(body.minCartons, 'minCartons', 1, MAX_FRAMES - 1);
  const maxGrams = quantity(body.maxGrams, 'maxGrams', 1, MAX_LOAD_GRAMS);
  const opensAt = quantity(body.opensAt, 'opensAt', 1, 253402300799999);
  const closesAt = quantity(body.closesAt, 'closesAt', opensAt, 253402300799999);
  const devices = new Map<string, Role>();
  for (const item of array(body.devices, 'devices', 3, 64)) {
    const info = object(item, 'device');
    const deviceId = identifier(info.id, 'deviceId');
    if (devices.has(deviceId)) {
      throw new WireError('FIELD', '设备编号重复', { field: 'deviceId' });
    }
    devices.set(deviceId, deviceRole(info.role));
  }
  if (new Set(devices.values()).size !== 3) {
    throw new WireError('FIELD', '批次需要分选、装箱和装柜设备', { field: 'devices' });
  }
  return db.transaction(() => {
    if (db.one('SELECT 1 FROM shipments WHERE id = ?', id)) {
      throw new WarehouseError('SHIPMENT_EXISTS', '出口批次已建档', { shipmentId: id });
    }
    db.sql.prepare(`
      INSERT INTO shipments (id, destination, grades, min_cartons, max_grams, opens_at, closes_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, destination, grades.sort().join(''), minCartons, maxGrams, opensAt, closesAt);
    const insert = db.sql.prepare('INSERT INTO devices (shipment, id, role) VALUES (?, ?, ?)');
    for (const [deviceId, role] of devices) {
      insert.run(id, deviceId, role);
    }
    return requireShipment(db, id);
  });
}

export type IngestResult = {
  shipmentId: string;
  packetId: string;
  kind: Role;
  digest: string;
  outcome: 'accepted' | 'duplicate' | 'partial';
  records: number;
  compartments?: CabinetVerdict[];
};

function errorCode(error: unknown): string {
  if (error instanceof WireError || error instanceof WarehouseError) return error.code;
  return 'INTERNAL';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '交接包处理失败';
}

function errorDetail(error: unknown): Record<string, unknown> {
  if (error instanceof WireError) return { ...error.detail };
  if (error instanceof WarehouseError) return { ...error.context };
  return {};
}

export function ingest(db: WarehouseDatabase, bytes: Buffer): IngestResult {
  let submission: ReturnType<typeof decodeSubmission>;
  try {
    submission = decodeSubmission(bytes);
  } catch (error) {
    const identity = peekPacketIdentity(bytes);
    logAttempt(db, {
      shipment: identity.shipmentId ?? null,
      packet: identity.packetId ?? null,
      kind: identity.kind ?? null,
      source: 'ingest', outcome: 'rejected', code: errorCode(error), message: errorMessage(error),
      detail: errorDetail(error), byteCount: bytes.length, inputBytes: bytes,
    });
    throw error;
  }
  const packet = submission.packet;
  const { shipmentId, packetId, kind } = packet;
  try {
    const result = db.transaction((): IngestResult => {
      const shipment = requireShipment(db, shipmentId);
      const known = db.one<IncomingPacket>(
        'SELECT * FROM packets WHERE shipment = ? AND id = ?', shipmentId, packetId,
      );
      if (known) {
        if (known.digest !== submission.digest) {
          throw new WarehouseError('PACKET_ID_CONFLICT', '包号已绑定不同的字节内容', { shipmentId, packetId });
        }
        return { shipmentId, packetId, kind, digest: submission.digest, outcome: 'duplicate', records: known.rows };
      }
      checkWindow(shipment, packet.issuedAt);
      // 分舱柜包仍由装柜设备发送，设备角色登记为 load。
      const expectedDeviceRole: Role = packet.kind === 'cabinet' ? 'load' : packet.kind;
      const device = db.one<{ role: Role }>(
        'SELECT role FROM devices WHERE shipment = ? AND id = ?', shipmentId, packet.deviceId,
      );
      if (device?.role !== expectedDeviceRole) {
        throw new WarehouseError('DEVICE_ROLE', '设备未登记为本包的业务角色', { deviceId: packet.deviceId }, 422);
      }
      const records = packet.kind === 'sort' ? packet.bins.length
        : packet.kind === 'pack' ? packet.cartons.length
        : packet.kind === 'load' ? packet.slots.length
        : submission.kind === 'cabinet'
          ? submission.parses.reduce((sum, parse) => sum + (parse.ok ? parse.compartment.slots.length : 0), 0)
          : 0;
      db.sql.prepare(`
        INSERT INTO packets (shipment, id, device, kind, digest, issued_at, rows)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(shipmentId, packetId, packet.deviceId, kind, submission.digest, packet.issuedAt, records);
      if (packet.kind === 'sort') {
        recordSort(db, packet);
      } else if (packet.kind === 'pack') {
        recordCartons(db, packet);
      } else if (packet.kind === 'load') {
        recordLoad(db, shipment, packet);
      } else if (submission.kind === 'cabinet') {
        const cabinetResult = recordCabinet(db, shipment, packet, submission.parses, submission.digest);
        const partial = cabinetResult.verdicts.some((verdict) => verdict.status !== 'staged');
        return {
          shipmentId, packetId, kind, digest: submission.digest,
          outcome: partial ? 'partial' : 'accepted', records,
          compartments: cabinetResult.verdicts,
        };
      }
      return { shipmentId, packetId, kind, digest: submission.digest, outcome: 'accepted', records };
    });
    logAttempt(db, {
      shipment: shipmentId, packet: packetId, kind, source: 'ingest',
      outcome: result.outcome === 'duplicate' ? 'duplicate' : result.outcome === 'partial' ? 'partial' : 'accepted',
      code: result.outcome === 'partial'
        ? (result.compartments?.find((verdict) => verdict.code)?.code ?? 'COMPARTMENT_PARTIAL')
        : null,
      message: result.outcome === 'partial' ? '分舱柜存在尚未核实的舱位，已先行入账可核实舱位' : null,
      detail: { compartments: result.compartments ?? [] },
      byteCount: bytes.length, inputBytes: bytes,
    });
    return result;
  } catch (error) {
    logAttempt(db, {
      shipment: shipmentId, packet: packetId, kind, source: 'ingest', outcome: 'rejected',
      code: errorCode(error), message: errorMessage(error), detail: errorDetail(error),
      byteCount: bytes.length, inputBytes: bytes,
    });
    throw error;
  }
}
