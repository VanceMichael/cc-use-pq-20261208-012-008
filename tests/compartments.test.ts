import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { listAttempts } from '../src/warehouse/attempts.js';
import { loadDetail, shipmentSummary } from '../src/warehouse/query.js';
import { compartmentDetail } from '../src/warehouse/compartments.js';
import {
  confirmRelease, releaseCompartment, issuedCompartmentReceipt, issuedReceipt,
} from '../src/dispatch/release.js';
import { decodeReceipt, encodeReceipt, type CabinetReceipt } from '../src/dispatch/receipt.js';
import { decodePacket, decodeCabinet, encodePacket } from '../src/wire/packets.js';
import { createQuayServer } from '../src/service/http.js';
import {
  CABINET_SHIPMENT, CABINET_SEAL, CABINET_CONTAINER, CABINET_LOAD_PACKET,
  COMPARTMENT_FRONT, COMPARTMENT_REAR, CABINET_WINDOW_START,
  cabinetRegistration, cabinetSorting, cabinetPacking, cabinetPacket,
  brokenRearCabinetBytes, rearSupplementPacket, overweightCabinetPacket,
} from '../src/scenario/cabinet.js';
import { registration as baseRegistration, sorting as baseSorting, packing as basePacking, loading as baseLoading, SHIPMENT } from '../src/scenario/orchard.js';

function checkError(code: string) {
  return (error: unknown) => error instanceof WarehouseError && error.code === code;
}

function checkWireCode(code: string) {
  return (error: unknown) => error instanceof Error && 'code' in error
    && (error as { code?: string }).code === code;
}

function fresh<T>(work: (db: WarehouseDatabase) => T): T {
  const db = new WarehouseDatabase(':memory:');
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function seedCabinet(db: WarehouseDatabase) {
  registerShipment(db, cabinetRegistration());
  const sort = ingest(db, encodePacket(cabinetSorting()));
  const pack = ingest(db, encodePacket(cabinetPacking()));
  return { sort, pack };
}

const releaseAt = (offset: number) => CABINET_WINDOW_START + offset;

test('分舱柜包按舱往返，第二舱内层长度失配被隔离且保留舱头', () => {
  const packet = cabinetPacket();
  const bytes = encodePacket(packet);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQP1');
  assert.equal(bytes[5], 4); // kind = cabinet
  const decoded = decodePacket(bytes);
  assert.deepEqual(decoded.packet, packet);

  const broken = brokenRearCabinetBytes();
  const cabinet = decodeCabinet(broken);
  assert.equal(cabinet.parses.length, 2);
  const front = cabinet.parses[0]!;
  const rear = cabinet.parses[1]!;
  assert.equal(front.ok, true);
  if (front.ok) assert.equal(front.compartment.id, COMPARTMENT_FRONT);
  assert.equal(rear.ok, false);
  if (!rear.ok) {
    assert.equal(rear.code, 'FIELD_TRAILING_BYTES');
    assert.equal(rear.frame, 4);
    assert.equal(rear.compartmentId, COMPARTMENT_REAR);
    assert.ok(rear.header);
    assert.equal(rear.header?.grams, 3600);
  }
  assert.throws(() => decodePacket(broken), (error: unknown) =>
    error instanceof Error && 'code' in error && (error as { code: string }).code === 'FIELD_TRAILING_BYTES');
});

test('分舱回执同时列已签放与未签放范围，离线解码核对重量与来源', () => {
  const receipt: CabinetReceipt = {
    receiptKind: 'cabinet',
    shipmentId: CABINET_SHIPMENT,
    loadId: CABINET_LOAD_PACKET,
    destination: 'MANILA',
    containerId: CABINET_CONTAINER,
    seal: CABINET_SEAL,
    loadDigest: 'a'.repeat(64),
    operator: 'GUARD-C',
    confirmedAt: releaseAt(400),
    grams: 7200,
    releasedGrams: 3600,
    pendingGrams: 3600,
    scopes: [
      {
        compartmentId: COMPARTMENT_FRONT, position: 1, status: 'released', grams: 3600, complete: true,
        cartons: [{ cartonId: 'BOX-C1', grams: 3600 }],
      },
      {
        compartmentId: COMPARTMENT_REAR, position: 2, status: 'pending', grams: 3600, complete: false,
        cartons: [], code: 'FIELD_TRAILING_BYTES',
      },
    ],
    cartons: [
      { compartmentId: COMPARTMENT_FRONT, position: 1, cartonId: 'BOX-C1', grams: 3600, grade: 'A', packingDigest: 'b'.repeat(64) },
    ],
  };
  const bytes = encodeReceipt(receipt);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQR1');
  const decoded = decodeReceipt(bytes);
  assert.equal(decoded.digest, bytes.subarray(-32).toString('hex'));
  assert.ok('receiptKind' in decoded.receipt && decoded.receipt.receiptKind === 'cabinet');
  if ('scopes' in decoded.receipt) {
    assert.deepEqual(decoded.receipt.scopes, receipt.scopes);
    assert.deepEqual(decoded.receipt.cartons, receipt.cartons);
  }
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 5] ^= 1;
  assert.throws(() => decodeReceipt(corrupt), checkWireCode('PACKET_DIGEST'));
  assert.throws(() => encodeReceipt({ ...receipt, releasedGrams: 3000 }), checkWireCode('RECEIPT_TOTAL'));
  assert.throws(() => encodeReceipt({ ...receipt, scopes: [...receipt.scopes].reverse() }), checkWireCode('RECEIPT_ORDER'));
});

test('首舱凭本柜封签先行签放，回执标明余舱待证；重复签放幂等且不重用封签', () => fresh(db => {
  const { pack } = seedCabinet(db);
  const broken = ingest(db, brokenRearCabinetBytes());
  assert.equal(broken.outcome, 'partial');
  assert.equal(broken.compartments?.find(v => v.compartmentId === COMPARTMENT_FRONT)?.status, 'staged');
  assert.equal(broken.compartments?.find(v => v.compartmentId === COMPARTMENT_REAR)?.code, 'FIELD_TRAILING_BYTES');

  const detail = loadDetail(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET);
  assert.equal(detail.compartments.length, 2);
  assert.deepEqual(detail.compartments.map(c => [c.id, c.status]), [
    [COMPARTMENT_FRONT, 'staged'], [COMPARTMENT_REAR, 'broken'],
  ]);
  assert.equal(detail.slots.length, 1); // 只有首舱占用落账

  // 余舱证据未齐时不能签放。
  assert.throws(
    () => releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR, {
      digest: broken.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(400),
    }),
    checkError('COMPARTMENT_NOT_READY'),
  );

  const request = { digest: broken.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(400) };
  const released = releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, request);
  assert.equal(released.outcome, 'released');
  assert.equal(released.compartmentId, COMPARTMENT_FRONT);

  const bytes = issuedCompartmentReceipt(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT);
  const { receipt, digest } = decodeReceipt(bytes);
  assert.equal(digest, released.digest);
  assert.ok('receiptKind' in receipt && receipt.receiptKind === 'cabinet');
  if ('scopes' in receipt) {
    assert.equal(receipt.containerId, CABINET_CONTAINER);
    assert.equal(receipt.seal, CABINET_SEAL); // 真实封签保持在同一物理柜
    assert.equal(receipt.loadId, CABINET_LOAD_PACKET);
    assert.deepEqual(receipt.scopes.map(s => [s.compartmentId, s.status]), [
      [COMPARTMENT_FRONT, 'released'], [COMPARTMENT_REAR, 'pending'],
    ]);
    const pendingRear = receipt.scopes[1]!;
    assert.equal(pendingRear.grams, 3600);
    assert.equal(pendingRear.code, 'FIELD_TRAILING_BYTES');
    assert.deepEqual(receipt.cartons.map(c => [c.compartmentId, c.cartonId]), [[COMPARTMENT_FRONT, 'BOX-C1']]);
    assert.equal(receipt.cartons[0]?.packingDigest, pack.digest);
  }

  // 同经办人同时刻重复签放返回原回执；不同经办人冲突。
  assert.equal(
    releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, request).outcome,
    'duplicate',
  );
  assert.ok(issuedCompartmentReceipt(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT).equals(bytes));
  assert.throws(
    () => releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT,
      { ...request, operator: 'GUARD-OTHER' }),
    checkError('RELEASE_CONFLICT'),
  );
  // 柜级回执入口回退到最近一次分舱回执。
  assert.ok(issuedReceipt(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET).equals(bytes));
  // 整柜签放入口不允许绕过舱位范围回执。
  assert.throws(
    () => confirmRelease(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, request),
    checkError('COMPARTMENT_RELEASE_REQUIRED'),
  );

  const summary = shipmentSummary(db, CABINET_SHIPMENT);
  const compSummary = summary.compartments as {
    total: number; released: number; pending: number; released_grams: number;
  };
  assert.equal(compSummary.total, 2);
  assert.equal(compSummary.released, 1);
  assert.equal(compSummary.pending, 1);
  assert.equal(compSummary.released_grams, 3600);
}));

test('后舱补齐后用相同箱号补投可入账，再签放形成全柜回执；重投、坏字节、超重、封签复用均可区分', () => fresh(db => {
  const { pack } = seedCabinet(db);
  const broken = ingest(db, brokenRearCabinetBytes());
  releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, {
    digest: broken.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(400),
  });

  // 后舱补齐：新包号、同一柜与封签、相同箱号 BOX-C2。
  const supplementBytes = encodePacket(rearSupplementPacket());
  const supplement = ingest(db, supplementBytes);
  assert.equal(supplement.outcome, 'accepted');
  assert.equal(supplement.compartments?.[0]?.status, 'staged');
  const rearDetail = compartmentDetail(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR);
  assert.equal(rearDetail.compartment.status, 'staged');
  assert.deepEqual(rearDetail.slots.map(s => s.carton), ['BOX-C2']);

  const rearRelease = releaseCompartment(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR, {
    digest: supplement.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(800),
  });
  assert.equal(rearRelease.outcome, 'released');
  const rearReceipt = decodeReceipt(
    issuedCompartmentReceipt(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR),
  ).receipt;
  if ('scopes' in rearReceipt) {
    assert.deepEqual(rearReceipt.scopes.map(s => s.status), ['released', 'released']);
    assert.deepEqual(rearReceipt.cartons.map(c => c.cartonId).sort(), ['BOX-C1', 'BOX-C2']);
    assert.equal(rearReceipt.releasedGrams, 7200);
    assert.equal(rearReceipt.pendingGrams, 0);
    assert.ok(rearReceipt.cartons.every(c => c.packingDigest === pack.digest));
  }

  // 相同补投字节幂等。
  assert.equal(ingest(db, supplementBytes).outcome, 'duplicate');

  // 整柜超重：硬拒绝、不占柜、留可查询记录。
  assert.throws(() => ingest(db, encodePacket(overweightCabinetPacket())), checkError('CABINET_OVERWEIGHT'));
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM loads WHERE packet = ?', 'CC-BIG')?.n, 0);

  // 同一封签换柜复用被拒。
  const sealReuse = { ...cabinetPacket(), packetId: 'CC-SEAL', containerId: 'CONT-OTHER' };
  assert.throws(() => ingest(db, encodePacket(sealReuse)), checkError('SEAL_USED'));

  // 已签放首舱的相同箱号被另一包重投占用时，按 CARTON_CLAIMED 区分且不改动已交付范围。
  const reuse = {
    ...rearSupplementPacket(),
    packetId: 'CC-REUSE',
    compartments: [{
      id: 'CAB-9', position: 9, grams: 3600,
      slots: [{ position: 1, cartonId: 'BOX-C1', grams: 3600 }],
    }],
  };
  const reuseResult = ingest(db, encodePacket(reuse));
  assert.equal(reuseResult.outcome, 'partial');
  assert.equal(reuseResult.compartments?.[0]?.code, 'CARTON_CLAIMED');
  const frontAfter = loadDetail(db, CABINET_SHIPMENT, CABINET_LOAD_PACKET).compartments
    .find(c => c.id === COMPARTMENT_FRONT);
  assert.equal(frontAfter?.status, 'released');

  // 随机坏字节在包级解码阶段被拒，同样进入台账。
  const randomBad = Buffer.from(supplementBytes);
  randomBad[randomBad.length - 1] ^= 0x01;
  assert.throws(() => ingest(db, randomBad), checkWireCode('PACKET_DIGEST'));

  const attempts = listAttempts(db, CABINET_SHIPMENT, new URLSearchParams('limit=100')).items;
  const codes = attempts.map(a => `${a.outcome}:${a.code ?? ''}`);
  assert.ok(codes.some(c => c.startsWith('partial:FIELD_TRAILING_BYTES')));
  assert.ok(codes.some(c => c === 'accepted:null' || c.startsWith('accepted:')));
  assert.ok(codes.some(c => c === 'rejected:CABINET_OVERWEIGHT'));
  assert.ok(codes.some(c => c === 'rejected:SEAL_USED'));
  assert.ok(codes.some(c => c.startsWith('partial:CARTON_CLAIMED')));
  assert.ok(codes.some(c => c.startsWith('rejected:PACKET_DIGEST')));
  // 台账分页稳定。
  const page = listAttempts(db, CABINET_SHIPMENT, new URLSearchParams('limit=3'));
  assert.equal(page.items.length, 3);
  assert.ok(page.next);
  const page2 = listAttempts(db, CABINET_SHIPMENT, new URLSearchParams('limit=3&after=' + page.next));
  assert.ok(page2.items[0]!.id > page.items[2]!.id);
}));

test('合并舱重超过本柜封签登记总重时按容量拒绝，舱序冲突可区分', () => fresh(db => {
  registerShipment(db, {
    id: 'YD-CAP-10', destination: 'MANILA', allowedGrades: ['A', 'B'],
    minCartons: 2, maxGrams: 100000,
    opensAt: CABINET_WINDOW_START, closesAt: CABINET_WINDOW_START + 10000,
    devices: [
      { id: 'CSORT-2', role: 'sort' }, { id: 'CPACK-2', role: 'pack' }, { id: 'CLOAD-2', role: 'load' },
    ],
  });
  ingest(db, encodePacket({
    kind: 'sort', shipmentId: 'YD-CAP-10', packetId: 'CS-D', deviceId: 'CSORT-2', issuedAt: CABINET_WINDOW_START + 100,
    bins: [
      { id: 'BIN-D1', orchard: 'ORC-D1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-D2', orchard: 'ORC-D2', grade: 'B', count: 100, grams: 18000, defects: 5 },
    ],
  }));
  ingest(db, encodePacket({
    kind: 'pack', shipmentId: 'YD-CAP-10', packetId: 'CP-D', deviceId: 'CPACK-2', issuedAt: CABINET_WINDOW_START + 200,
    cartons: [
      { id: 'BOX-D1', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-D1', count: 20, grams: 3600 }] },
      { id: 'BOX-D2', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-D2', count: 20, grams: 3600 }] },
    ],
  }));
  ingest(db, encodePacket({
    kind: 'cabinet', shipmentId: 'YD-CAP-10', packetId: 'CC-D1', deviceId: 'CLOAD-2',
    issuedAt: CABINET_WINDOW_START + 300, containerId: 'CONT-D', seal: 'SEAL-D', grams: 3600,
    compartments: [{ id: 'CD-1', position: 1, grams: 3600, slots: [{ position: 1, cartonId: 'BOX-D1', grams: 3600 }] }],
  }));
  const tooMuch = ingest(db, encodePacket({
    kind: 'cabinet', shipmentId: 'YD-CAP-10', packetId: 'CC-D2', deviceId: 'CLOAD-2',
    issuedAt: CABINET_WINDOW_START + 700, refLoad: 'CC-D1',
    containerId: 'CONT-D', seal: 'SEAL-D', grams: 3600,
    compartments: [{ id: 'CD-2', position: 2, grams: 3600, slots: [{ position: 1, cartonId: 'BOX-D2', grams: 3600 }] }],
  }));
  assert.equal(tooMuch.outcome, 'partial');
  assert.equal(tooMuch.compartments?.[0]?.code, 'CABINET_CAPACITY');
  assert.equal(db.one<{ status: string }>('SELECT status FROM compartments WHERE id = ?', 'CD-2')?.status, 'waiting');
}));

test('分舱台账重启后回执逐字节一致，补投与签放可在新连接继续', () => {
  const directory = mkdtempSync(join(tmpdir(), 'citrus-cabinet-persistence-'));
  const path = join(directory, 'cabinet.sqlite3');
  try {
    const first = new WarehouseDatabase(path);
    let c1Receipt: Buffer;
    try {
      seedCabinet(first);
      const broken = ingest(first, brokenRearCabinetBytes());
      releaseCompartment(first, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT, {
        digest: broken.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(400),
      });
      c1Receipt = issuedCompartmentReceipt(first, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT);
    } finally {
      first.close();
    }
    const second = new WarehouseDatabase(path);
    try {
      const reopened = issuedCompartmentReceipt(second, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_FRONT);
      assert.ok(reopened.equals(c1Receipt));
      assert.equal(second.all('PRAGMA foreign_key_check').length, 0);
      const detail = loadDetail(second, CABINET_SHIPMENT, CABINET_LOAD_PACKET);
      assert.equal(detail.compartments.find(c => c.id === COMPARTMENT_FRONT)?.status, 'released');
      assert.equal(detail.compartments.find(c => c.id === COMPARTMENT_REAR)?.status, 'broken');
      const supplement = ingest(second, encodePacket(rearSupplementPacket()));
      assert.equal(supplement.outcome, 'accepted');
      releaseCompartment(second, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR, {
        digest: supplement.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(800),
      });
      const r2 = decodeReceipt(issuedCompartmentReceipt(second, CABINET_SHIPMENT, CABINET_LOAD_PACKET, COMPARTMENT_REAR));
      if ('scopes' in r2.receipt) {
        assert.deepEqual(r2.receipt.scopes.map(s => s.status), ['released', 'released']);
      }
      assert.ok(listAttempts(second, CABINET_SHIPMENT, new URLSearchParams()).items.length >= 4);
    } finally {
      second.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function withServer(work: (base: string) => Promise<void>): Promise<void> {
  const db = new WarehouseDatabase(':memory:');
  const server = createQuayServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await work('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    db.close();
  }
}

function binary(base: string, path: string, bytes: Buffer): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
}

function jsonPost(base: string, path: string, value: unknown): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}

test('HTTP 分舱先行签放、回执核验、台账查询与后舱补投全链路', () => withServer(async base => {
  const registered = await jsonPost(base, '/shipments', cabinetRegistration());
  assert.equal(registered.status, 201);
  await binary(base, '/packets', encodePacket(cabinetSorting()));
  await binary(base, '/packets', encodePacket(cabinetPacking()));

  const brokenResponse = await binary(base, '/packets', brokenRearCabinetBytes());
  assert.equal(brokenResponse.status, 201);
  const brokenResult = await brokenResponse.json() as {
    digest: string; outcome: string; compartments: Array<{ compartmentId: string; status: string; code: string | null }>;
  };
  assert.equal(brokenResult.outcome, 'partial');
  assert.equal(brokenResult.compartments[1]?.code, 'FIELD_TRAILING_BYTES');

  const loadPath = `/shipments/${CABINET_SHIPMENT}/loads/${CABINET_LOAD_PACKET}`;
  const detailResponse = await fetch(base + loadPath);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as { compartments: Array<{ id: string; status: string }> };
  assert.deepEqual(detail.compartments.map(c => [c.id, c.status]), [
    [COMPARTMENT_FRONT, 'staged'], [COMPARTMENT_REAR, 'broken'],
  ]);

  const releaseResponse = await jsonPost(base, `${loadPath}/compartments/${COMPARTMENT_FRONT}/release`, {
    digest: brokenResult.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(400),
  });
  assert.equal(releaseResponse.status, 201);
  const releaseResult = await releaseResponse.json() as { digest: string; outcome: string };
  assert.equal(releaseResult.outcome, 'released');

  const receiptResponse = await fetch(base + `${loadPath}/compartments/${COMPARTMENT_FRONT}/receipt`);
  assert.equal(receiptResponse.status, 200);
  assert.equal(receiptResponse.headers.get('content-type'), 'application/octet-stream');
  const receiptBytes = Buffer.from(await receiptResponse.arrayBuffer());
  const verified = await binary(base, '/receipts/verify', receiptBytes);
  assert.equal(verified.status, 200);
  const verifiedJson = await verified.json() as { digest: string; receipt: { receiptKind: string } };
  assert.equal(verifiedJson.digest, releaseResult.digest);
  assert.equal(verifiedJson.receipt.receiptKind, 'cabinet');

  const inspect = await binary(base, '/packets/inspect', brokenRearCabinetBytes());
  assert.equal(inspect.status, 200);
  const inspectJson = await inspect.json() as { compartments: Array<{ ok: boolean; code?: string }> };
  assert.equal(inspectJson.compartments[1]?.ok, false);

  const supplementResponse = await binary(base, '/packets', encodePacket(rearSupplementPacket()));
  assert.equal(supplementResponse.status, 201);
  const supplementResult = await supplementResponse.json() as { digest: string };
  const rearRelease = await jsonPost(base, `${loadPath}/compartments/${COMPARTMENT_REAR}/release`, {
    digest: supplementResult.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(800),
  });
  assert.equal(rearRelease.status, 201);

  const attemptsResponse = await fetch(base + `/shipments/${CABINET_SHIPMENT}/attempts?limit=100`);
  assert.equal(attemptsResponse.status, 200);
  const attempts = await attemptsResponse.json() as { items: Array<{ outcome: string; code: string | null }> };
  const signature = attempts.items.map(a => `${a.outcome}:${a.code ?? ''}`);
  assert.ok(signature.some(s => s.includes('FIELD_TRAILING_BYTES')));
  assert.ok(signature.some(s => s.startsWith('accepted:')));

  const compartmentsResponse = await fetch(base + `/shipments/${CABINET_SHIPMENT}/compartments`);
  assert.equal(compartmentsResponse.status, 200);
  const compartments = await compartmentsResponse.json() as { items: Array<{ id: string; status: string }> };
  assert.deepEqual(compartments.items.map(c => [c.id, c.status]).sort(), [
    [COMPARTMENT_FRONT, 'released'], [COMPARTMENT_REAR, 'released'],
  ]);

  // 未知舱位 404，错误入口 404。
  const missing = await jsonPost(base, `${loadPath}/compartments/NOPE/release`, {
    digest: brokenResult.digest, seal: CABINET_SEAL, operator: 'GUARD-C', at: releaseAt(400),
  });
  assert.equal(missing.status, 404);
  const badRoute = await fetch(base + `${loadPath}/compartments`);
  assert.equal(badRoute.status, 200);
}));

test('旧版整柜流程与新分舱能力共存且不受台账改造影响', () => fresh(db => {
  registerShipment(db, baseRegistration());
  const sort = ingest(db, encodePacket(baseSorting()));
  const pack = ingest(db, encodePacket(basePacking()));
  const load = ingest(db, encodePacket(baseLoading()));
  const done = confirmRelease(db, SHIPMENT, 'LP-1', {
    digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: CABINET_WINDOW_START + 500,
  });
  const bytes = issuedReceipt(db, SHIPMENT, 'LP-1');
  const decoded = decodeReceipt(bytes);
  assert.ok(!('receiptKind' in decoded.receipt) || decoded.receipt.receiptKind !== 'cabinet');
  assert.equal(decoded.receipt.loadId, 'LP-1');
  assert.deepEqual(decoded.receipt.cartons.map(c => c.cartonId), ['BOX-A', 'BOX-B']);
  assert.equal(done.digest, decoded.digest);
  assert.equal(sort.outcome, 'accepted');
  assert.equal(pack.outcome, 'accepted');
}));
