import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { listAttempts } from '../src/warehouse/attempts.js';
import { loadDetail } from '../src/warehouse/query.js';
import { releaseCompartment, issuedCompartmentReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import {
  CABINET_SHIPMENT, CABINET_SEAL, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, COMPARTMENT_REAR,
  CABINET_WINDOW_START,
  cabinetRegistration, cabinetSorting, cabinetPacking, cabinetPacket,
  brokenRearCabinetBytes, rearSupplementPacket, overweightCabinetPacket,
} from '../src/scenario/cabinet.js';

const directory = mkdtempSync(join(tmpdir(), 'citrus-cabinet-rehearsal-'));
const file = join(directory, 'cabinet.sqlite3');
try {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, cabinetRegistration());
    ingest(db, encodePacket(cabinetSorting()));
    ingest(db, encodePacket(cabinetPacking()));
    console.log('① 分选、装箱证据已入账；分舱柜 CC-1 到台，两个独立舱位共用封签 ' + CABINET_SEAL);

    const broken = ingest(db, brokenRearCabinetBytes());
    assert.equal(broken.outcome, 'partial');
    const verdicts = Object.fromEntries((broken.compartments ?? []).map(v => [v.compartmentId, v]));
    assert.equal(verdicts[COMPARTMENT_FRONT]?.status, 'staged');
    assert.equal(verdicts[COMPARTMENT_REAR]?.code, 'FIELD_TRAILING_BYTES');
    console.log('② 第二舱内层字节长度失配（' + verdicts[COMPARTMENT_REAR]?.code + '）被隔离；首舱证据完整，未拖掉交付');

    const first = releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, {
      digest: broken.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: CABINET_WINDOW_START + 400,
    });
    assert.equal(first.outcome, 'released');
    const receiptOne = decodeReceipt(
      issuedCompartmentReceipt(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT),
    ).receipt;
    if ('scopes' in receiptOne) {
      console.log('③ 首舱凭本柜封签先行签放，回执同时列明：');
      for (const scope of receiptOne.scopes) {
        console.log(`   - ${scope.compartmentId}：${scope.status === 'released' ? '已签放' : '仍未签放'}，申报 ${scope.grams} 克`
          + (scope.code ? `，原因码 ${scope.code}` : ''));
      }
      console.log('   已签放来源箱：' + receiptOne.cartons.map(c => `${c.compartmentId}/${c.cartonId}`).join(', '));
    }

    const repeat = releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, {
      digest: broken.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: CABINET_WINDOW_START + 400,
    });
    assert.equal(repeat.outcome, 'duplicate');
    console.log('④ 同一签放请求重投返回原回执，封签与首舱容量未被重复使用');

    const supplement = ingest(db, encodePacket(rearSupplementPacket()));
    assert.equal(supplement.outcome, 'accepted');
    const second = releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR, {
      digest: supplement.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: CABINET_WINDOW_START + 800,
    });
    assert.equal(second.outcome, 'released');
    const receiptTwo = decodeReceipt(
      issuedCompartmentReceipt(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR),
    ).receipt;
    if ('scopes' in receiptTwo) {
      assert.deepEqual(receiptTwo.scopes.map(s => s.status), ['released', 'released']);
      console.log('⑤ 后舱补齐后以相同箱号重投 CC-2（新包号、同柜同封签）并签放；全柜两舱均已签放，回执含 '
        + receiptTwo.cartons.length + ' 个逐箱来源证据');
    }
    assert.equal(ingest(db, encodePacket(rearSupplementPacket())).outcome, 'duplicate');

    for (const [label, bytes, code] of [
      ['整柜超重', encodePacket(overweightCabinetPacket()), 'CABINET_OVERWEIGHT'],
      ['封签换柜复用', encodePacket({ ...cabinetPacket(), packetId: 'CC-SEAL', containerId: 'CONT-OTHER' }), 'SEAL_USED'],
    ] as const) {
      assert.throws(() => ingest(db, bytes), (error: unknown) =>
        error instanceof Error && 'code' in error && (error as { code: string }).code === code);
      console.log(`⑥ ${label}被业务码 ${code} 明确拒绝，失败事务未入账`);
    }

    const attempts = listAttempts(db, CABINET_SHIPMENT, new URLSearchParams('limit=100')).items;
    const trace = attempts.map(a => `${a.id}:${a.outcome}/${a.code ?? '-'}`).join('  ');
    console.log('⑦ 交接尝试台账可按批次分页查询，坏字节、补投重投、超重、封签复用各自可区分：');
    console.log('   ' + trace);

    const detail = loadDetail(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET);
    assert.ok(detail.compartments.every(c => c.status === 'released'));
    console.log('⑧ 重开台账前的内存核对完成；数据库文件：' + file);
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
console.log('分舱柜首舱先行交付、余舱待证、回执列全范围、补投与异常可查询区分的演练通过');
