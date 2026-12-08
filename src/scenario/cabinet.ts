import { unwrap, wrap } from '../wire/envelope.js';
import { encodePacket, type CabinetPacket, type PackPacket, type SortPacket } from '../wire/packets.js';
import { WINDOW_START } from './orchard.js';

export const CABINET_SHIPMENT = 'YD-CAB-09';
export const CABINET_WINDOW_START = WINDOW_START;
export const CABINET_CONTAINER = 'CONT-CAB-1';
export const CABINET_SEAL = 'SEAL-CAB-1';
export const CABINET_LOAD_PACKET = 'CC-1';
export const CABINET_SUPPLEMENT_PACKET = 'CC-2';
export const COMPARTMENT_FRONT = 'CAB-1';
export const COMPARTMENT_REAR = 'CAB-2';

export function cabinetRegistration() {
  return {
    id: CABINET_SHIPMENT,
    destination: 'MANILA',
    allowedGrades: ['A', 'B'],
    minCartons: 2,
    maxGrams: 20000,
    opensAt: CABINET_WINDOW_START,
    closesAt: CABINET_WINDOW_START + 10000,
    devices: [
      { id: 'CSORT-1', role: 'sort' },
      { id: 'CPACK-1', role: 'pack' },
      { id: 'CLOAD-1', role: 'load' },
    ],
  };
}

export function cabinetSorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: CABINET_SHIPMENT, packetId: 'CS-1',
    deviceId: 'CSORT-1', issuedAt: CABINET_WINDOW_START + 100,
    bins: [
      { id: 'BIN-C1', orchard: 'ORCHARD-C1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-C2', orchard: 'ORCHARD-C2', grade: 'B', count: 100, grams: 18000, defects: 5 },
    ],
  };
}

export function cabinetPacking(): PackPacket {
  return {
    kind: 'pack', shipmentId: CABINET_SHIPMENT, packetId: 'CP-1',
    deviceId: 'CPACK-1', issuedAt: CABINET_WINDOW_START + 200,
    cartons: [
      { id: 'BOX-C1', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-C1', count: 20, grams: 3600 }] },
      { id: 'BOX-C2', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-C2', count: 20, grams: 3600 }] },
    ],
  };
}

/** 整柜交接包：两个独立舱位，共用一个物理柜号与封签，柜内总重 7200。 */
export function cabinetPacket(): CabinetPacket {
  return {
    kind: 'cabinet',
    shipmentId: CABINET_SHIPMENT,
    packetId: CABINET_LOAD_PACKET,
    deviceId: 'CLOAD-1',
    issuedAt: CABINET_WINDOW_START + 300,
    containerId: CABINET_CONTAINER,
    seal: CABINET_SEAL,
    grams: 7200,
    compartments: [
      {
        id: COMPARTMENT_FRONT, position: 1, grams: 3600,
        slots: [{ position: 1, cartonId: 'BOX-C1', grams: 3600 }],
      },
      {
        id: COMPARTMENT_REAR, position: 2, grams: 3600,
        slots: [{ position: 1, cartonId: 'BOX-C2', grams: 3600 }],
      },
    ],
  };
}

/**
 * 第二舱内层字节长度失配：第二舱货位记录比其声明字段多一个未声明字节。
 * 外层帧边界、帧 CRC 与整包摘要都重新计算，因此故障精确落在第二舱的内层记录。
 */
export function brokenRearCabinetBytes(): Buffer {
  const good = encodePacket(cabinetPacket());
  const { frames } = unwrap(good, 'CQP1', new Set([4]));
  // 帧序：0 柜清单，1 第一舱舱头，2 第一舱货位，3 第二舱舱头，4 第二舱货位。
  const rearSlot = frames[4]!.bytes;
  const malformedRearSlot = Buffer.concat([rearSlot, Buffer.from([0x07])]);
  return wrap('CQP1', 4, [
    frames[0]!.bytes,
    frames[1]!.bytes,
    frames[2]!.bytes,
    frames[3]!.bytes,
    malformedRearSlot,
  ]);
}

/** 后舱补齐后的补投：新包号、同一物理柜与封签，沿用第二舱相同箱号。 */
export function rearSupplementPacket(): CabinetPacket {
  const base = cabinetPacket();
  return {
    ...base,
    packetId: CABINET_SUPPLEMENT_PACKET,
    issuedAt: CABINET_WINDOW_START + 700,
    refLoad: CABINET_LOAD_PACKET,
    grams: 7200,
    compartments: [base.compartments[1]!],
  };
}

/** 整柜超重样本：申报总重越过批次 maxGrams（20000）。 */
export function overweightCabinetPacket(): CabinetPacket {
  return {
    ...cabinetPacket(),
    packetId: 'CC-BIG',
    issuedAt: CABINET_WINDOW_START + 320,
    containerId: 'CONT-CAB-BIG',
    seal: 'SEAL-CAB-BIG',
    grams: 99999,
  };
}
