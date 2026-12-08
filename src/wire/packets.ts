import { FRAME_HEADER_BYTES, HEADER_BYTES, MAX_FRAME_BYTES, MAX_FRAMES, unwrap, wrap, type Frame } from './envelope.js';
import { array, object, Reader, WireError, Writer, type ErrorDetail } from './fields.js';

export const GRADES = ['A', 'B', 'C'] as const;
export type Grade = typeof GRADES[number];
export const MAX_BIN_ITEMS = 2000;
export const MAX_BIN_GRAMS = 800_000;
export const MAX_CARTON_GRAMS = 40_000;
export const MAX_PORTIONS = 12;
export const MAX_LOAD_GRAMS = 32_000_000;

export type Header = {
  shipmentId: string;
  packetId: string;
  deviceId: string;
  issuedAt: number;
};

export type Bin = {
  id: string;
  orchard: string;
  grade: Grade;
  count: number;
  grams: number;
  defects: number;
};

export type Portion = { binId: string; count: number; grams: number };
export type Carton = { id: string; grade: Grade; grams: number; portions: Portion[] };
export type Slot = { position: number; cartonId: string; grams: number };
export type Compartment = { id: string; position: number; grams: number; slots: Slot[] };

export type SortPacket = Header & { kind: 'sort'; bins: Bin[] };
export type PackPacket = Header & { kind: 'pack'; cartons: Carton[] };
export type LoadPacket = Header & {
  kind: 'load';
  containerId: string;
  seal: string;
  grams: number;
  slots: Slot[];
};
export type CabinetPacket = Header & {
  kind: 'cabinet';
  containerId: string;
  seal: string;
  grams: number;
  refLoad?: string;
  compartments: Compartment[];
};

export type Packet = SortPacket | PackPacket | LoadPacket;
export type AnyPacket = Packet | CabinetPacket;

export type CompartmentParse =
  | { ok: true; frame: number; compartment: Compartment }
  | {
      ok: false;
      frame: number;
      ordinal: number | null;
      compartmentId: string | null;
      header: { id: string; position: number; grams: number; slotCount: number } | null;
      code: string;
      message: string;
      detail: ErrorDetail;
    };

export type Submission =
  | { kind: 'sort'; packet: SortPacket; digest: string }
  | { kind: 'pack'; packet: PackPacket; digest: string }
  | { kind: 'load'; packet: LoadPacket; digest: string }
  | { kind: 'cabinet'; packet: CabinetPacket; digest: string; parses: CompartmentParse[] };

const MAGIC = 'CQP1';
const KIND = { sort: 1, pack: 2, load: 3, cabinet: 4 } as const;
const KIND_CODES = new Set<number>(Object.values(KIND));
const MANIFEST = 1;
const BIN = 16;
const CARTON = 17;
const SLOT = 18;
const COMPARTMENT = 19;

export const COMPARTMENT_TAG = COMPARTMENT;
export const CABINET_KIND = KIND.cabinet;

function reader(frame: Frame, expected: number): Reader {
  const row = new Reader(frame.bytes, frame.offset, frame.index);
  if (row.u8('tag') !== expected) {
    throw new WireError('RECORD_TYPE', '记录类型与所在包或位置不匹配', row.detail('tag', 0));
  }
  return row;
}

export function grade(value: unknown): Grade {
  if (value === 'A' || value === 'B' || value === 'C') {
    return value;
  }
  throw new WireError('FIELD', '等级须为 A、B 或 C', { field: 'grade' });
}

function readGrade(row: Reader): Grade {
  return GRADES[row.number('grade', 1, 0, 2)];
}

function writeGrade(row: Writer, value: unknown): Writer {
  return row.u8(GRADES.indexOf(grade(value)));
}

function readHeader(row: Reader): Header {
  return {
    shipmentId: row.id('shipmentId'),
    packetId: row.id('packetId'),
    deviceId: row.id('deviceId'),
    issuedAt: row.epoch('issuedAt'),
  };
}

function writeHeader(row: Record<string, unknown>): Writer {
  return new Writer().u8(MANIFEST)
    .id(row.shipmentId, 'shipmentId')
    .id(row.packetId, 'packetId')
    .id(row.deviceId, 'deviceId')
    .epoch(row.issuedAt, 'issuedAt');
}

function decodeBin(frame: Frame): Bin {
  const row = reader(frame, BIN);
  const bin = {
    id: row.id('binId'),
    orchard: row.id('orchard'),
    grade: readGrade(row),
    count: row.number('count', 2, 1, MAX_BIN_ITEMS),
    grams: row.number('grams', 4, 1, MAX_BIN_GRAMS),
    defects: row.number('defects', 2, 0, MAX_BIN_ITEMS),
  };
  row.end();
  return bin;
}

function encodeBin(input: unknown): Buffer {
  const bin = object(input, 'bin');
  return writeGrade(new Writer().u8(BIN).id(bin.id, 'binId').id(bin.orchard, 'orchard'), bin.grade)
    .number(bin.count, 'count', 2, 1, MAX_BIN_ITEMS)
    .number(bin.grams, 'grams', 4, 1, MAX_BIN_GRAMS)
    .number(bin.defects, 'defects', 2, 0, MAX_BIN_ITEMS)
    .finish();
}

function decodeCarton(frame: Frame): Carton {
  const row = reader(frame, CARTON);
  const id = row.id('cartonId');
  const cartonGrade = readGrade(row);
  const grams = row.number('grams', 4, 1, MAX_CARTON_GRAMS);
  const portionCount = row.number('portionCount', 1, 1, MAX_PORTIONS);
  const portions: Portion[] = [];
  for (let i = 0; i < portionCount; i++) {
    portions.push({
      binId: row.id('binId'),
      count: row.number('count', 2, 1, MAX_BIN_ITEMS),
      grams: row.number('portionGrams', 4, 1, MAX_CARTON_GRAMS),
    });
  }
  row.end();
  return { id, grade: cartonGrade, grams, portions };
}

function encodeCarton(input: unknown): Buffer {
  const carton = object(input, 'carton');
  const portions = array(carton.portions, 'portions', 1, MAX_PORTIONS);
  const row = writeGrade(new Writer().u8(CARTON).id(carton.id, 'cartonId'), carton.grade)
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .u8(portions.length);
  for (const item of portions) {
    const portion = object(item, 'portion');
    row.id(portion.binId, 'binId')
      .number(portion.count, 'count', 2, 1, MAX_BIN_ITEMS)
      .number(portion.grams, 'portionGrams', 4, 1, MAX_CARTON_GRAMS);
  }
  return row.finish();
}

function decodeSlot(frame: Frame): Slot {
  const row = reader(frame, SLOT);
  const slot = {
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
  };
  row.end();
  return slot;
}

function encodeSlot(input: unknown): Buffer {
  const slot = object(input, 'slot');
  return new Writer().u8(SLOT)
    .number(slot.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(slot.cartonId, 'cartonId')
    .number(slot.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .finish();
}

function encodeCompartmentFrames(input: unknown): Buffer[] {
  const compartment = object(input, 'compartment');
  const slots = array(compartment.slots, 'slots', 1, MAX_FRAMES - 1);
  const header = new Writer().u8(COMPARTMENT)
    .id(compartment.id, 'compartmentId')
    .number(compartment.position, 'position', 2, 1, MAX_FRAMES - 1)
    .number(compartment.grams, 'compartmentGrams', 4, 1, MAX_LOAD_GRAMS)
    .u8(slots.length)
    .finish();
  return [header, ...slots.map(encodeSlot)];
}

function writeCabinetManifest(packet: CabinetPacket): Buffer {
  const row = writeHeader(packet)
    .id(packet.containerId, 'containerId')
    .id(packet.seal, 'seal')
    .number(packet.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS)
    .u8(packet.refLoad ? 1 : 0);
  if (packet.refLoad) {
    row.id(packet.refLoad, 'refLoad');
  }
  return row.finish();
}

function readCabinetManifest(row: Reader): Pick<CabinetPacket, 'containerId' | 'seal' | 'grams' | 'refLoad'> {
  const containerId = row.id('containerId');
  const seal = row.id('seal');
  const grams = row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS);
  const hasRef = row.u8('refPresent');
  if (hasRef !== 0 && hasRef !== 1) {
    throw new WireError('HEADER_FIELDS', '补投引用标志不受支持', row.detail('refPresent'));
  }
  const refLoad = hasRef === 1 ? row.id('refLoad') : undefined;
  row.end('manifest');
  return { containerId, seal, grams, ...(refLoad ? { refLoad } : {}) };
}

function readCompartmentHeader(frame: Frame): {
  id: string;
  position: number;
  grams: number;
  slotCount: number;
  row: Reader;
} {
  const row = reader(frame, COMPARTMENT);
  const id = row.id('compartmentId');
  const position = row.number('position', 2, 1, MAX_FRAMES - 1);
  const grams = row.number('compartmentGrams', 4, 1, MAX_LOAD_GRAMS);
  const slotCount = row.u8('slotCount');
  if (slotCount < 1 || slotCount > MAX_FRAMES - 1) {
    throw new WireError('COUNT', '舱内记录数超出允许范围', row.detail('slotCount'));
  }
  return { id, position, grams, slotCount, row };
}

function wireFailure(error: unknown, fallbackFrame: number): Extract<CompartmentParse, { ok: false }> {
  if (error instanceof WireError) {
    return {
      ok: false, frame: error.detail.frame ?? fallbackFrame,
      ordinal: null, compartmentId: null, header: null,
      code: error.code, message: error.message, detail: error.detail,
    };
  }
  return {
    ok: false, frame: fallbackFrame, ordinal: null, compartmentId: null, header: null,
    code: 'COMPARTMENT_DECODE', message: '舱位记录无法解码', detail: {},
  };
}

export function decodeCabinet(bytes: Buffer): CabinetDecode {
  const { frames, digest } = unwrap(bytes, MAGIC, new Set([KIND.cabinet]));
  const manifestRow = reader(frames[0]!, MANIFEST);
  const header = readHeader(manifestRow);
  const manifest = readCabinetManifest(manifestRow);
  const parses: CompartmentParse[] = [];
  type Current = {
    frame: number;
    header: { id: string; position: number; grams: number; slotCount: number };
    slots: Slot[];
    failure: Extract<CompartmentParse, { ok: false }> | null;
  };
  let current: Current | null = null;
  const finish = (entry: Current): void => {
    if (entry.failure) {
      parses.push({
        ...entry.failure,
        ordinal: entry.header.position, compartmentId: entry.header.id, header: entry.header,
      });
      return;
    }
    if (entry.slots.length !== entry.header.slotCount) {
      parses.push({
        ok: false, frame: entry.frame, ordinal: entry.header.position, compartmentId: entry.header.id,
        header: entry.header, code: 'COMPARTMENT_LENGTH_MISMATCH',
        message: '舱位内层声明的记录长度或数量与实际帧不符',
        detail: { frame: entry.frame, field: 'slotCount', expected: entry.header.slotCount, actual: entry.slots.length },
      });
      return;
    }
    parses.push({
      ok: true, frame: entry.frame,
      compartment: { id: entry.header.id, position: entry.header.position, grams: entry.header.grams, slots: entry.slots },
    });
  };
  for (let index = 1; index < frames.length; index += 1) {
    const frame = frames[index]!;
    const tag = frame.bytes[0];
    if (tag === COMPARTMENT) {
      if (current) finish(current);
      try {
        const parsed = readCompartmentHeader(frame);
        current = {
          frame: index,
          header: { id: parsed.id, position: parsed.position, grams: parsed.grams, slotCount: parsed.slotCount },
          slots: [],
          failure: null,
        };
      } catch (error) {
        const failure = wireFailure(error, index);
        parses.push({ ...failure, frame: index, ordinal: null, compartmentId: null, header: null });
        current = null;
      }
    } else if (tag === SLOT) {
      if (!current) {
        parses.push({
          ok: false, frame: index, ordinal: null, compartmentId: null, header: null,
          code: 'COMPARTMENT_ORPHAN_SLOT', message: '货位记录不属于任何舱位', detail: { frame: index },
        });
        continue;
      }
      try {
        current.slots.push(decodeSlot(frame));
      } catch (error) {
        if (!current.failure) {
          const failure = wireFailure(error, index);
          current.failure = { ...failure, ordinal: current.header.position, compartmentId: current.header.id, header: current.header };
        }
      }
    } else {
      if (current && !current.failure) {
        current.failure = {
          ok: false, frame: index, ordinal: current.header.position, compartmentId: current.header.id,
          header: current.header, code: 'RECORD_TYPE', message: '舱位内存在无法识别的记录类型',
          detail: { frame: index },
        };
      } else if (!current) {
        parses.push({
          ok: false, frame: index, ordinal: null, compartmentId: null, header: null,
          code: 'RECORD_TYPE', message: '装柜包存在无法识别的记录类型', detail: { frame: index },
        });
      }
    }
  }
  if (current) finish(current);
  const compartments = parses.flatMap((parse) => (parse.ok ? [parse.compartment] : []));
  const packet: CabinetPacket = { ...header, kind: 'cabinet', ...manifest, compartments };
  return { packet, digest, parses };
}

export type CabinetDecode = { packet: CabinetPacket; digest: string; parses: CompartmentParse[] };

export function decodeSubmission(bytes: Buffer): Submission {
  const probe = unwrap(bytes, MAGIC, KIND_CODES);
  if (probe.kind === KIND.cabinet) {
    const cabinet = decodeCabinet(bytes);
    return { kind: 'cabinet', packet: cabinet.packet, digest: cabinet.digest, parses: cabinet.parses };
  }
  const { kind, frames, digest } = probe;
  if (frames.length < 2) {
    throw new WireError('EMPTY_PACKET', '交接包缺少业务记录');
  }
  const [manifest, ...rows] = frames;
  const row = reader(manifest, MANIFEST);
  const header = readHeader(row);
  switch (kind) {
    case KIND.sort:
      row.end('manifest');
      return { kind: 'sort', packet: { ...header, kind: 'sort', bins: rows.map(decodeBin) }, digest };
    case KIND.pack:
      row.end('manifest');
      return { kind: 'pack', packet: { ...header, kind: 'pack', cartons: rows.map(decodeCarton) }, digest };
    default: {
      const containerId = row.id('containerId');
      const seal = row.id('seal');
      const grams = row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS);
      row.end('manifest');
      const packet: LoadPacket = {
        ...header, kind: 'load', containerId, seal, grams, slots: rows.map(decodeSlot),
      };
      return { kind: 'load', packet, digest };
    }
  }
}

/**
 * 即使整包校验失败，也尽力从明文清单帧读出批次/包号，
 * 让坏字节尝试仍能归到对应批次的台账中查询。
 */
export function peekPacketIdentity(bytes: Buffer): {
  shipmentId?: string;
  packetId?: string;
  kind?: string;
} {
  try {
    if (bytes.length < HEADER_BYTES + FRAME_HEADER_BYTES + 2) return {};
    if (!bytes.subarray(0, 4).equals(Buffer.from(MAGIC, 'ascii'))) return {};
    const kindCode = bytes[5];
    const kindEntry = Object.entries(KIND).find(([, code]) => code === kindCode);
    const firstFrameLength = bytes.readUInt32LE(HEADER_BYTES);
    if (firstFrameLength < 1 || firstFrameLength > MAX_FRAME_BYTES) return {};
    const recordStart = HEADER_BYTES + FRAME_HEADER_BYTES;
    const record = bytes.subarray(recordStart, recordStart + firstFrameLength);
    const row = new Reader(record, recordStart, 0);
    if (row.u8('tag') !== MANIFEST) return {};
    const shipmentId = row.id('shipmentId');
    const packetId = row.id('packetId');
    return {
      shipmentId, packetId,
      ...(kindEntry ? { kind: kindEntry[0] } : {}),
    };
  } catch {
    return {};
  }
}

export function decodePacket(bytes: Buffer): { packet: AnyPacket; digest: string } {
  const submission = decodeSubmission(bytes);
  if (submission.kind === 'cabinet') {
    const broken = submission.parses.find((parse) => !parse.ok);
    if (broken) {
      throw new WireError(broken.code, broken.message, broken.detail);
    }
    return { packet: submission.packet, digest: submission.digest };
  }
  return { packet: submission.packet, digest: submission.digest };
}

export function encodePacket(input: unknown): Buffer {
  const packet = object(input, 'packet') as Record<string, unknown> & { kind?: string };
  const header = writeHeader(packet);
  switch (packet.kind) {
    case 'sort':
      return wrap(MAGIC, KIND.sort, [header.finish(), ...array(packet.bins, 'bins', 1, MAX_FRAMES - 1).map(encodeBin)]);
    case 'pack':
      return wrap(MAGIC, KIND.pack, [header.finish(), ...array(packet.cartons, 'cartons', 1, MAX_FRAMES - 1).map(encodeCarton)]);
    case 'load': {
      const load = packet as unknown as LoadPacket;
      header.id(load.containerId, 'containerId')
        .id(load.seal, 'seal')
        .number(load.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS);
      return wrap(MAGIC, KIND.load, [header.finish(), ...array(load.slots, 'slots', 1, MAX_FRAMES - 1).map(encodeSlot)]);
    }
    case 'cabinet': {
      const cabinet = packet as unknown as CabinetPacket;
      const compartments = array(cabinet.compartments, 'compartments', 1, MAX_FRAMES - 1);
      const manifest = writeCabinetManifest(cabinet);
      const frames = [manifest, ...compartments.flatMap(encodeCompartmentFrames)];
      return wrap(MAGIC, KIND.cabinet, frames);
    }
    default:
      throw new WireError('FIELD', '包类型须为 sort、pack、load 或 cabinet', { field: 'kind' });
  }
}
