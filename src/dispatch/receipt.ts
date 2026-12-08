import { MAX_FRAMES, unwrap, wrap, type Frame } from '../wire/envelope.js';
import { Reader, WireError, Writer } from '../wire/fields.js';
import { GRADES, MAX_CARTON_GRAMS, MAX_LOAD_GRAMS, type Grade } from '../wire/packets.js';

const MAGIC = 'CQR1';
const KINDS = new Set([1, 2]);
const LEGACY_KIND = 1;
const CABINET_KIND = 2;
const SUMMARY = 32;
const CARTON_EVIDENCE = 33;
const CABINET_SUMMARY = 34;
const SCOPE_RECORD = 35;
const CABINET_CARTON_EVIDENCE = 36;

export type CartonEvidence = {
  position: number;
  cartonId: string;
  grams: number;
  grade: Grade;
  packingDigest: string;
};

export type Receipt = {
  shipmentId: string;
  loadId: string;
  destination: string;
  containerId: string;
  seal: string;
  loadDigest: string;
  operator: string;
  confirmedAt: number;
  grams: number;
  cartons: CartonEvidence[];
};

export type ScopeCarton = { cartonId: string; grams: number };

export type ReceiptScope = {
  compartmentId: string;
  position: number;
  status: 'released' | 'pending';
  grams: number;
  complete: boolean;
  cartons: ScopeCarton[];
  code?: string;
};

export type CabinetCartonEvidence = CartonEvidence & { compartmentId: string };

export type CabinetReceipt = {
  receiptKind: 'cabinet';
  shipmentId: string;
  loadId: string;
  destination: string;
  containerId: string;
  seal: string;
  loadDigest: string;
  operator: string;
  confirmedAt: number;
  grams: number;
  releasedGrams: number;
  pendingGrams: number;
  scopes: ReceiptScope[];
  cartons: CabinetCartonEvidence[];
};

export type AnyReceipt = Receipt | CabinetReceipt;

function verifyTotal(receipt: Receipt): void {
  let total = 0;
  const identifiers = new Set<string>();
  for (const [index, carton] of receipt.cartons.entries()) {
    if (carton.position !== index + 1 || identifiers.has(carton.cartonId)) {
      throw new WireError('RECEIPT_ORDER', '回执的货位须连续且箱号须唯一', { frame: index + 1 });
    }
    total += carton.grams;
    identifiers.add(carton.cartonId);
  }
  if (total !== receipt.grams) {
    throw new WireError('RECEIPT_TOTAL', '回执箱重之和与总重不符');
  }
}

function verifyCabinetReceipt(receipt: CabinetReceipt): void {
  let releasedTotal = 0;
  let pendingTotal = 0;
  const compartmentIds = new Set<string>();
  const evidenceIds = new Set<string>();
  const evidenceByCompartment = new Map<string, number>();
  for (const [index, scope] of receipt.scopes.entries()) {
    if (scope.position !== index + 1 || compartmentIds.has(scope.compartmentId)) {
      throw new WireError('RECEIPT_ORDER', '回执舱位顺序须连续且舱号须唯一', { frame: index + 1 });
    }
    compartmentIds.add(scope.compartmentId);
    if (scope.complete) {
      const listed = scope.cartons.reduce((sum, carton) => sum + carton.grams, 0);
      if (scope.cartons.length < 1 || listed !== scope.grams) {
        throw new WireError('RECEIPT_TOTAL', '舱位申报重量与舱内箱重之和不符', { field: 'scopeGrams' });
      }
    }
    if (scope.status === 'released') {
      releasedTotal += scope.grams;
    } else {
      pendingTotal += scope.grams;
    }
  }
  for (const [index, carton] of receipt.cartons.entries()) {
    const key = carton.cartonId;
    if (evidenceIds.has(key)) {
      throw new WireError('RECEIPT_ORDER', '回执箱号须唯一', { frame: index + 1 });
    }
    evidenceIds.add(key);
    if (!compartmentIds.has(carton.compartmentId)) {
      throw new WireError('RECORD_TYPE', '签放箱不属于回执列明的舱位', { field: 'compartmentId' });
    }
    evidenceByCompartment.set(
      carton.compartmentId,
      (evidenceByCompartment.get(carton.compartmentId) ?? 0) + carton.grams,
    );
  }
  for (const scope of receipt.scopes) {
    if (scope.status !== 'released') continue;
    const evidenceTotal = evidenceByCompartment.get(scope.compartmentId) ?? 0;
    if (evidenceTotal !== scope.grams) {
      throw new WireError('RECEIPT_TOTAL', '已签放舱的来源证据重量与舱重不符', { field: 'releasedScope' });
    }
  }
  if (releasedTotal !== receipt.releasedGrams || pendingTotal !== receipt.pendingGrams) {
    throw new WireError('RECEIPT_TOTAL', '回执已签放与未签放重量分列不符');
  }
  if (releasedTotal + pendingTotal !== receipt.grams) {
    throw new WireError('RECEIPT_TOTAL', '回执舱位重量之和与整柜总重不符');
  }
}

export function encodeReceipt(receipt: AnyReceipt): Buffer {
  if ('receiptKind' in receipt && receipt.receiptKind === 'cabinet') {
    return encodeCabinetReceipt(receipt);
  }
  const legacy = receipt as Receipt;
  verifyTotal(legacy);
  const header = new Writer().u8(SUMMARY)
    .id(legacy.shipmentId, 'shipmentId').id(legacy.loadId, 'loadId')
    .id(legacy.destination, 'destination').id(legacy.containerId, 'containerId')
    .id(legacy.seal, 'seal').hash(legacy.loadDigest, 'loadDigest')
    .id(legacy.operator, 'operator').epoch(legacy.confirmedAt, 'confirmedAt')
    .number(legacy.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS);
  const cartons = legacy.cartons.map((carton) => new Writer().u8(CARTON_EVIDENCE)
    .number(carton.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(carton.cartonId, 'cartonId')
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .number(GRADES.indexOf(carton.grade), 'grade', 1, 0, 1)
    .hash(carton.packingDigest, 'packingDigest').finish());
  return wrap(MAGIC, LEGACY_KIND, [header.finish(), ...cartons]);
}

function encodeCabinetReceipt(receipt: CabinetReceipt): Buffer {
  verifyCabinetReceipt(receipt);
  const header = new Writer().u8(CABINET_SUMMARY)
    .id(receipt.shipmentId, 'shipmentId').id(receipt.loadId, 'loadId')
    .id(receipt.destination, 'destination').id(receipt.containerId, 'containerId')
    .id(receipt.seal, 'seal').hash(receipt.loadDigest, 'loadDigest')
    .id(receipt.operator, 'operator').epoch(receipt.confirmedAt, 'confirmedAt')
    .number(receipt.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS)
    .number(receipt.releasedGrams, 'releasedGrams', 4, 1, MAX_LOAD_GRAMS)
    .number(receipt.pendingGrams, 'pendingGrams', 4, 0, MAX_LOAD_GRAMS)
    .u8(receipt.scopes.length)
    .u16(receipt.cartons.length);
  const scopes = receipt.scopes.map((scope) => {
    const row = new Writer().u8(SCOPE_RECORD)
      .id(scope.compartmentId, 'compartmentId')
      .number(scope.position, 'position', 2, 1, MAX_FRAMES - 1)
      .u8(scope.status === 'released' ? 1 : 0)
      .u8(scope.complete ? 1 : 0)
      .number(scope.grams, 'compartmentGrams', 4, 1, MAX_LOAD_GRAMS)
      .u8(scope.cartons.length);
    for (const carton of scope.cartons) {
      row.id(carton.cartonId, 'cartonId').number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS);
    }
    const codeBytes = scope.code ? Buffer.from(scope.code, 'ascii') : Buffer.alloc(0);
    if (codeBytes.length > 64) {
      throw new WireError('FIELD', '舱位原因码超出长度上限', { field: 'code' });
    }
    row.u8(scope.code ? 1 : 0);
    if (scope.code) {
      row.u8(codeBytes.length).raw(codeBytes);
    }
    return row.finish();
  });
  const evidence = receipt.cartons.map((carton) => new Writer().u8(CABINET_CARTON_EVIDENCE)
    .id(carton.compartmentId, 'compartmentId')
    .number(carton.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(carton.cartonId, 'cartonId')
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .number(GRADES.indexOf(carton.grade), 'grade', 1, 0, 2)
    .hash(carton.packingDigest, 'packingDigest')
    .finish());
  return wrap(MAGIC, CABINET_KIND, [header.finish(), ...scopes, ...evidence]);
}

function taggedReader(frame: Frame, tag: number): Reader {
  const row = new Reader(frame.bytes, frame.offset, frame.index);
  if (row.u8('tag') !== tag) {
    throw new WireError('RECORD_TYPE', '回执记录类型错误', row.detail('tag', 0));
  }
  return row;
}

function readCarton(frame: Frame): CartonEvidence {
  const row = taggedReader(frame, CARTON_EVIDENCE);
  const carton = {
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
    grade: GRADES[row.number('grade', 1, 0, 1)]!,
    packingDigest: row.hash('packingDigest'),
  };
  row.end();
  return carton;
}

function readScope(frame: Frame): ReceiptScope {
  const row = taggedReader(frame, SCOPE_RECORD);
  const compartmentId = row.id('compartmentId');
  const position = row.number('position', 2, 1, MAX_FRAMES - 1);
  const statusCode = row.u8('status');
  if (statusCode !== 0 && statusCode !== 1) {
    throw new WireError('FIELD', '舱位签放状态不受支持', row.detail('status'));
  }
  const completeCode = row.u8('complete');
  if (completeCode !== 0 && completeCode !== 1) {
    throw new WireError('FIELD', '舱位证据完整性标志不受支持', row.detail('complete'));
  }
  const grams = row.number('compartmentGrams', 4, 1, MAX_LOAD_GRAMS);
  const cartonCount = row.u8('cartonCount');
  const cartons: ScopeCarton[] = [];
  for (let i = 0; i < cartonCount; i += 1) {
    cartons.push({ cartonId: row.id('cartonId'), grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS) });
  }
  const hasCode = row.u8('scopeCodePresent');
  let code: string | undefined;
  if (hasCode !== 0 && hasCode !== 1) {
    throw new WireError('FIELD', '舱位原因码标志不受支持', row.detail('scopeCodePresent'));
  }
  if (hasCode === 1) {
    const codeLength = row.u8('scopeCodeLength');
    code = row.take(codeLength, 'scopeCode').toString('ascii');
  }
  row.end();
  return {
    compartmentId, position,
    status: statusCode === 1 ? 'released' : 'pending',
    complete: completeCode === 1, grams, cartons,
    ...(code ? { code } : {}),
  };
}

function readCabinetCarton(frame: Frame): CabinetCartonEvidence {
  const row = taggedReader(frame, CABINET_CARTON_EVIDENCE);
  const carton = {
    compartmentId: row.id('compartmentId'),
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
    grade: GRADES[row.number('grade', 1, 0, 2)]!,
    packingDigest: row.hash('packingDigest'),
  };
  row.end();
  return carton;
}

function decodeCabinetReceipt(frames: Frame[]): CabinetReceipt {
  const [summary, ...rest] = frames;
  const row = taggedReader(summary!, CABINET_SUMMARY);
  const receipt: CabinetReceipt = {
    receiptKind: 'cabinet',
    shipmentId: row.id('shipmentId'),
    loadId: row.id('loadId'),
    destination: row.id('destination'),
    containerId: row.id('containerId'),
    seal: row.id('seal'),
    loadDigest: row.hash('loadDigest'),
    operator: row.id('operator'),
    confirmedAt: row.epoch('confirmedAt'),
    grams: row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS),
    releasedGrams: row.number('releasedGrams', 4, 1, MAX_LOAD_GRAMS),
    pendingGrams: row.number('pendingGrams', 4, 0, MAX_LOAD_GRAMS),
    scopes: [],
    cartons: [],
  };
  const scopeCount = row.u8('scopeCount');
  const cartonCount = row.u16('cartonCount');
  row.end('summary');
  let cursor = 0;
  for (; cursor < scopeCount; cursor += 1) {
    receipt.scopes.push(readScope(rest[cursor]!));
  }
  for (; cursor < rest.length; cursor += 1) {
    receipt.cartons.push(readCabinetCarton(rest[cursor]!));
  }
  if (receipt.scopes.length !== scopeCount || receipt.cartons.length !== cartonCount) {
    throw new WireError('FRAME_COUNT_MISMATCH', '回执舱位或箱证据数量与摘要不符');
  }
  verifyCabinetReceipt(receipt);
  return receipt;
}

export function decodeReceipt(bytes: Buffer): { receipt: AnyReceipt; digest: string } {
  const { kind, frames, digest } = unwrap(bytes, MAGIC, KINDS);
  if (kind === CABINET_KIND) {
    if (frames.length < 2) {
      throw new WireError('EMPTY_RECEIPT', '回执缺少舱位范围');
    }
    return { receipt: decodeCabinetReceipt(frames), digest };
  }
  if (frames.length < 2) {
    throw new WireError('EMPTY_RECEIPT', '回执缺少装柜箱明细');
  }
  const [summary, ...cartons] = frames;
  const row = taggedReader(summary, SUMMARY);
  const receipt: Receipt = {
    shipmentId: row.id('shipmentId'),
    loadId: row.id('loadId'),
    destination: row.id('destination'),
    containerId: row.id('containerId'),
    seal: row.id('seal'),
    loadDigest: row.hash('loadDigest'),
    operator: row.id('operator'),
    confirmedAt: row.epoch('confirmedAt'),
    grams: row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS),
    cartons: cartons.map(readCarton),
  };
  row.end('summary');
  verifyTotal(receipt);
  return { receipt, digest };
}
