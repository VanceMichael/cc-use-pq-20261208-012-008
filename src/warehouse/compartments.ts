import type { CabinetPacket, CompartmentParse, Slot } from '../wire/packets.js';
import type { Grade } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import type { Shipment } from './intake.js';

export type CompartmentStatus = 'staged' | 'released' | 'waiting' | 'broken';

export type CompartmentRow = {
  shipment: string;
  load: string;
  ordinal: number;
  id: string;
  grams: number;
  slot_count: number;
  status: CompartmentStatus;
  plan: string | null;
  error_code: string | null;
  error_message: string | null;
  digest: string | null;
  updated_at: number;
  released_operator: string | null;
  released_at: number | null;
  receipt_digest: string | null;
};

export type CabinetVerdict = {
  compartmentId: string | null;
  ordinal: number | null;
  status: CompartmentStatus | 'conflict';
  code: string | null;
  message: string;
};

export type CabinetRecordResult = {
  loadId: string;
  containerId: string;
  seal: string;
  verdicts: CabinetVerdict[];
};

type PackedCarton = { grade: Grade; grams: number; issued_at: number };

const selectCarton = (db: WarehouseDatabase) => db.sql.prepare(`
  SELECT c.grade, c.grams, p.issued_at
  FROM cartons c JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
  WHERE c.shipment = ? AND c.id = ?
`);
const findClaim = (db: WarehouseDatabase) => db.sql.prepare(
  'SELECT load FROM carton_claims WHERE shipment = ? AND carton = ?',
);
const insertSlot = (db: WarehouseDatabase) => db.sql.prepare(`
  INSERT INTO slots (shipment, load, position, carton, grams, compartment, compartment_position)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const claimCarton = (db: WarehouseDatabase) => db.sql.prepare(
  'INSERT INTO carton_claims (shipment, carton, load) VALUES (?, ?, ?)',
);
const upsertCompartment = (db: WarehouseDatabase) => db.sql.prepare(`
  INSERT INTO compartments
    (shipment, load, ordinal, id, grams, slot_count, status, plan, error_code, error_message, digest, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (shipment, load, id) DO UPDATE SET
    ordinal = excluded.ordinal,
    grams = excluded.grams,
    slot_count = excluded.slot_count,
    status = excluded.status,
    plan = excluded.plan,
    error_code = excluded.error_code,
    error_message = excluded.error_message,
    digest = excluded.digest,
    updated_at = excluded.updated_at
`);

export function getCompartment(
  db: WarehouseDatabase,
  shipmentId: string,
  loadId: string,
  compartmentId: string,
): CompartmentRow | undefined {
  return db.one<CompartmentRow>(`
    SELECT c.*, r.operator AS released_operator, r.confirmed_at AS released_at, r.digest AS receipt_digest
    FROM compartments c
    LEFT JOIN compartment_releases r
      ON r.shipment = c.shipment AND r.load = c.load AND r.compartment = c.id
    WHERE c.shipment = ? AND c.load = ? AND c.id = ?
  `, shipmentId, loadId, compartmentId);
}

export function listCompartmentsForLoad(
  db: WarehouseDatabase,
  shipmentId: string,
  loadId: string,
): CompartmentRow[] {
  return db.all<CompartmentRow>(`
    SELECT c.*, r.operator AS released_operator, r.confirmed_at AS released_at, r.digest AS receipt_digest
    FROM compartments c
    LEFT JOIN compartment_releases r
      ON r.shipment = c.shipment AND r.load = c.load AND r.compartment = c.id
    WHERE c.shipment = ? AND c.load = ?
    ORDER BY c.ordinal
  `, shipmentId, loadId);
}

export function listShipmentCompartments(db: WarehouseDatabase, shipmentId: string): Array<CompartmentRow & { container: string; seal: string }> {
  return db.all(`
    SELECT c.*, l.container, l.seal,
           r.operator AS released_operator, r.confirmed_at AS released_at, r.digest AS receipt_digest
    FROM compartments c
    JOIN loads l ON l.shipment = c.shipment AND l.packet = c.load
    LEFT JOIN compartment_releases r
      ON r.shipment = c.shipment AND r.load = c.load AND r.compartment = c.id
    WHERE c.shipment = ?
    ORDER BY c.load, c.ordinal
  `, shipmentId);
}

function compartmentSlotRows(db: WarehouseDatabase, shipmentId: string, loadId: string, compartmentId: string) {
  return db.all<{
    position: number; compartment_position: number; carton: string; grams: number;
    grade: Grade; packing_digest: string;
  }>(`
    SELECT s.position, s.compartment_position, s.carton, s.grams, c.grade, p.digest AS packing_digest
    FROM slots s
    JOIN cartons c ON c.shipment = s.shipment AND c.id = s.carton
    JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
    WHERE s.shipment = ? AND s.load = ? AND s.compartment = ?
    ORDER BY s.compartment_position
  `, shipmentId, loadId, compartmentId);
}

export function compartmentDetail(db: WarehouseDatabase, shipmentId: string, loadId: string, compartmentId: string) {
  const compartment = getCompartment(db, shipmentId, loadId, compartmentId);
  if (!compartment) {
    throw new WarehouseError('COMPARTMENT_UNKNOWN', '舱位尚未入账', { shipmentId, loadId, compartmentId }, 404);
  }
  const slots = compartmentSlotRows(db, shipmentId, loadId, compartmentId);
  let plan: Slot[] = [];
  if (compartment.plan) {
    try {
      const parsed = JSON.parse(compartment.plan) as unknown;
      if (Array.isArray(parsed)) plan = parsed as Slot[];
    } catch {
      plan = [];
    }
  }
  return { compartment, slots, plan };
}

function declaredGrams(parses: CompartmentParse[]): number {
  return parses.reduce((sum, parse) => {
    if (parse.ok) return sum + parse.compartment.grams;
    return sum + (parse.header?.grams ?? 0);
  }, 0);
}

function sameScope(existing: CompartmentRow, slots: Slot[], grams: number): boolean {
  if (existing.grams !== grams || existing.slot_count !== slots.length || !existing.plan) return false;
  let planned: Slot[];
  try {
    const parsed = JSON.parse(existing.plan) as unknown;
    if (!Array.isArray(parsed)) return false;
    planned = parsed as Slot[];
  } catch {
    return false;
  }
  if (planned.length !== slots.length) return false;
  return slots.every((slot, index) => {
    const row = planned[index];
    return !!row && row.cartonId === slot.cartonId && row.grams === slot.grams && row.position === slot.position;
  });
}

export function recordCabinet(
  db: WarehouseDatabase,
  shipment: Shipment,
  packet: CabinetPacket,
  parses: CompartmentParse[],
  digest: string,
): CabinetRecordResult {
  const { shipmentId, packetId, containerId, seal } = packet;
  const contextBase = { shipmentId, loadId: packetId, containerId, seal };

  if (packet.grams > shipment.max_grams) {
    throw new WarehouseError('CABINET_OVERWEIGHT', '分舱柜整柜申报总重越过批次重量上限', {
      ...contextBase, declaredGrams: packet.grams, maxGrams: shipment.max_grams,
    }, 422);
  }

  const existingAnchor = db.one<{ packet: string; container: string; seal: string; grams: number; canceled_at: number | null }>(
    'SELECT packet, container, seal, grams, canceled_at FROM loads WHERE shipment = ? AND container = ? AND canceled_at IS NULL',
    shipmentId, containerId,
  );
  let anchor = existingAnchor;
  if (!anchor && packet.refLoad) {
    const referenced = db.one<{ packet: string; container: string; seal: string; grams: number; canceled_at: number | null }>(
      'SELECT packet, container, seal, grams, canceled_at FROM loads WHERE shipment = ? AND packet = ?',
      shipmentId, packet.refLoad,
    );
    if (referenced && referenced.container !== containerId) {
      throw new WarehouseError('CABINET_REF_MISMATCH', '补投引用的柜号与本包柜号不一致', {
        ...contextBase, refLoad: packet.refLoad, refContainer: referenced.container,
      }, 422);
    }
    anchor = referenced ?? undefined;
  }

  const sealOwner = db.one<{ shipment: string; packet: string; container: string }>(
    'SELECT shipment, packet, container FROM loads WHERE seal = ?', seal,
  );
  if (sealOwner && (!anchor || sealOwner.packet !== anchor.packet)) {
    throw new WarehouseError('SEAL_USED', '封签号已用于此前的装柜申报，同一物理柜不得换包复用封签', {
      seal, existingLoad: sealOwner.packet, existingContainer: sealOwner.container,
    });
  }

  if (anchor) {
    if (anchor.container !== containerId) {
      throw new WarehouseError('CONTAINER_CLAIMED', '柜号已有未撤销的装柜记录', { containerId });
    }
    if (anchor.seal !== seal) {
      throw new WarehouseError('SEAL_USED', '同一柜号对应不同封签，封签与物理柜绑定', { containerId });
    }
    if (packet.grams > anchor.grams) {
      throw new WarehouseError('CABINET_CAPACITY', '补投申报的整柜总重超过本柜封签登记的柜内总重', {
        ...contextBase, cabinetGrams: anchor.grams, submittedGrams: packet.grams,
      }, 422);
    }
  } else {
    if (declaredGrams(parses) !== packet.grams) {
      throw new WarehouseError('CABINET_TOTAL', '各舱申报重量（含内层失配舱的表头）之和与整柜总重不符', {
        ...contextBase, compartmentGrams: declaredGrams(parses), cabinetGrams: packet.grams,
      }, 422);
    }
    db.sql.prepare(`
      INSERT INTO loads (shipment, packet, container, seal, grams) VALUES (?, ?, ?, ?, ?)
    `).run(shipmentId, packetId, containerId, seal, packet.grams);
    anchor = { packet: packetId, container: containerId, seal, grams: packet.grams, canceled_at: null };
  }
  const loadId = anchor.packet;

  // 同一传输内舱号、舱序不得重复。
  const seenIds = new Set<string>();
  const seenOrdinals = new Set<number>();
  for (const parse of parses) {
    const id = parse.ok ? parse.compartment.id : parse.compartmentId;
    const ordinal = parse.ok ? parse.compartment.position : parse.ordinal;
    if (id) {
      if (seenIds.has(id)) {
        throw new WarehouseError('COMPARTMENT_ORDER', '同一交接包内舱号重复', { compartmentId: id }, 422);
      }
      seenIds.add(id);
    }
    if (ordinal !== null) {
      if (seenOrdinals.has(ordinal)) {
        throw new WarehouseError('COMPARTMENT_ORDER', '同一交接包内舱序重复', { ordinal }, 422);
      }
      seenOrdinals.add(ordinal);
    }
  }

  const verdicts: CabinetVerdict[] = [];
  const carton = selectCarton(db);
  const claim = findClaim(db);
  const insertSlotRow = insertSlot(db);
  const claimRow = claimCarton(db);
  const upsert = upsertCompartment(db);

  parses.forEach((parse, index) => {
    const savepoint = `compartment_${index}`;
    db.sql.exec(`SAVEPOINT ${savepoint}`);
    try {
      if (!parse.ok) {
        const header = parse.header;
        const existing = header ? getCompartment(db, shipmentId, loadId, header.id) : undefined;
        if (existing?.status === 'released') {
          db.sql.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          db.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
          verdicts.push({
            compartmentId: header?.id ?? parse.compartmentId, ordinal: parse.ordinal,
            status: 'released', code: 'COMPARTMENT_RELEASED',
            message: '该舱已签放，坏字节重投不得改动已交付范围',
          });
          return;
        }
        if (header) {
          const ordinalConflict = db.one<{ id: string }>(
            'SELECT id FROM compartments WHERE shipment = ? AND load = ? AND ordinal = ? AND id <> ?',
            shipmentId, loadId, header.position, header.id,
          );
          if (!ordinalConflict) {
            upsert.run(
              shipmentId, loadId, header.position, header.id, header.grams, header.slotCount,
              'broken', null, parse.code, parse.message, digest, packet.issuedAt,
            );
          }
        }
        db.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
        verdicts.push({
          compartmentId: parse.compartmentId ?? header?.id ?? null, ordinal: parse.ordinal,
          status: 'broken', code: parse.code, message: parse.message,
        });
        return;
      }

      const compartment = parse.compartment;
      const existing = getCompartment(db, shipmentId, loadId, compartment.id);
      if (existing?.status === 'released') {
        db.sql.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
        verdicts.push({
          compartmentId: compartment.id, ordinal: compartment.position, status: 'released',
          code: 'COMPARTMENT_RELEASED', message: '该舱已经签放，封签容量不得在重传中重复使用',
        });
        return;
      }
      if (existing?.status === 'staged') {
        db.sql.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
        const identical = sameScope(existing, compartment.slots, compartment.grams);
        verdicts.push({
          compartmentId: compartment.id, ordinal: compartment.position, status: 'staged',
          code: identical ? 'COMPARTMENT_DUPLICATE_SCOPE' : 'COMPARTMENT_SCOPE_CONFLICT',
          message: identical ? '该舱已核实待签，相同范围重投不重复占用' : '该舱已登记不同的箱范围',
        });
        return;
      }

      // 舱内结构与业务证据逐项核实，全部通过后才落占用。
      if (compartment.slots.length < 1) {
        throw new WarehouseError('COMPARTMENT_EMPTY', '舱位至少包含一个货位', { compartmentId: compartment.id }, 422);
      }
      const seen = new Set<string>();
      let slotTotal = 0;
      for (const [offset, slot] of compartment.slots.entries()) {
        const slotContext = { ...contextBase, compartmentId: compartment.id, position: slot.position, cartonId: slot.cartonId };
        if (slot.position !== offset + 1 || seen.has(slot.cartonId)) {
          throw new WarehouseError('SLOT_ORDER', '舱内排位须按 1 起连续递增且同舱箱号不能重列', slotContext, 422);
        }
        seen.add(slot.cartonId);
        slotTotal += slot.grams;
        const packed = carton.get(shipmentId, slot.cartonId) as PackedCarton | undefined;
        if (!packed) {
          throw new WarehouseError('CARTON_PENDING', '舱内装柜所需的箱尚未入账，可以补交后用相同箱号重投', slotContext);
        }
        if (packed.issued_at > packet.issuedAt) {
          throw new WarehouseError('SOURCE_TIME', '箱的装箱时间晚于装柜时间', slotContext, 422);
        }
        if (!shipment.grades.includes(packed.grade)) {
          throw new WarehouseError('DESTINATION_GRADE', '该箱等级超出目的地接收范围', slotContext, 422);
        }
        if (packed.grams !== slot.grams) {
          throw new WarehouseError('SLOT_WEIGHT', '装柜扫码重量与装箱记录不符', slotContext, 422);
        }
        const claimed = claim.get(shipmentId, slot.cartonId) as { load: string } | undefined;
        if (claimed) {
          throw new WarehouseError('CARTON_CLAIMED', '该箱已由柜内舱位或另一柜占用，不得重复占用', {
            ...slotContext, activeLoad: claimed.load,
          });
        }
      }
      if (slotTotal !== compartment.grams) {
        throw new WarehouseError('COMPARTMENT_TOTAL', '舱清单总重与逐箱申报重量之和不符', {
          ...contextBase, compartmentId: compartment.id, compartmentGrams: compartment.grams, slotTotal,
        }, 422);
      }

      // 合并后不得超过本柜封签登记的柜内总重（剩余容量约束）。
      const capacityRow = db.one<{ used: number }>(
        'SELECT COALESCE(SUM(grams), 0) AS used FROM compartments WHERE shipment = ? AND load = ? AND id <> ?',
        shipmentId, loadId, compartment.id,
      );
      if ((capacityRow?.used ?? 0) + compartment.grams > anchor.grams) {
        throw new WarehouseError('CABINET_CAPACITY', '舱位合计重量超过本柜封签对应的柜内总重，剩余容量不足', {
          ...contextBase, compartmentId: compartment.id, usedGrams: capacityRow?.used ?? 0,
          addingGrams: compartment.grams, cabinetGrams: anchor.grams,
        }, 422);
      }
      const ordinalConflict = db.one<{ id: string }>(
        'SELECT id FROM compartments WHERE shipment = ? AND load = ? AND ordinal = ? AND id <> ?',
        shipmentId, loadId, compartment.position, compartment.id,
      );
      if (ordinalConflict) {
        throw new WarehouseError('COMPARTMENT_ORDER', '舱序已被本柜另一舱占用', {
          compartmentId: compartment.id, ordinal: compartment.position, existingCompartment: ordinalConflict.id,
        }, 422);
      }

      const maxPosition = db.one<{ max_pos: number | null }>(
        'SELECT MAX(position) AS max_pos FROM slots WHERE shipment = ? AND load = ?', shipmentId, loadId,
      )?.max_pos ?? 0;
      compartment.slots.forEach((slot, offset) => {
        insertSlotRow.run(
          shipmentId, loadId, maxPosition + offset + 1, slot.cartonId, slot.grams, compartment.id, slot.position,
        );
        claimRow.run(shipmentId, slot.cartonId, loadId);
      });
      upsert.run(
        shipmentId, loadId, compartment.position, compartment.id, compartment.grams,
        compartment.slots.length, 'staged', JSON.stringify(compartment.slots), null, null, digest, packet.issuedAt,
      );
      db.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
      verdicts.push({
        compartmentId: compartment.id, ordinal: compartment.position, status: 'staged', code: null, message: '舱位证据核实通过，待签放',
      });
    } catch (error) {
      db.sql.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
      const code = error instanceof WarehouseError ? error.code : 'COMPARTMENT_REJECTED';
      const message = error instanceof Error ? error.message : '舱位证据未通过核实';
      const verdictId = parse.ok ? parse.compartment.id : (parse.header?.id ?? parse.compartmentId ?? null);
      const verdictOrdinal = parse.ok ? parse.compartment.position : (parse.ordinal ?? parse.header?.position ?? null);
      const currentHeader = parse.ok
        ? { id: parse.compartment.id, position: parse.compartment.position, grams: parse.compartment.grams, slotCount: parse.compartment.slots.length }
        : parse.header;
      if (currentHeader) {
        const ordinalConflict = db.one<{ id: string }>(
          'SELECT id FROM compartments WHERE shipment = ? AND load = ? AND ordinal = ? AND id <> ?',
          shipmentId, loadId, currentHeader.position, currentHeader.id,
        );
        if (!ordinalConflict) {
          upsert.run(
            shipmentId, loadId, currentHeader.position, currentHeader.id, currentHeader.grams,
            currentHeader.slotCount,
            'waiting', parse.ok ? JSON.stringify(parse.compartment.slots) : null,
            code, message, digest, packet.issuedAt,
          );
        }
      }
      verdicts.push({ compartmentId: verdictId, ordinal: verdictOrdinal, status: 'waiting', code, message });
    }
  });

  return { loadId, containerId, seal, verdicts };
}
