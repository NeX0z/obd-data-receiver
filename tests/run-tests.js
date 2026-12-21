// Run with:  node tests/run-tests.js
// Tests the logic that does not need a browser: safety allowlist, parsing, decoding,
// discovery + recording against the Demo car, and the CSV / JSON export.

import assert from 'node:assert/strict';
import { checkCommand, assertAllowed } from '../js/safety.js';
import { cleanResponse, parseObdLines, matchResponses, decodeDtcMessage, decodeMode09Ascii, decodeReadiness, parseProtocol } from '../js/obd-parse.js';
import { decodePid, decodeBitmap, MODE01 } from '../js/pids.js';
import { Elm327 } from '../js/elm327.js';
import { DemoTransport } from '../js/demo-transport.js';
import { runDiscovery, allSupportedPids } from '../js/discovery.js';
import { Recorder } from '../js/recorder.js';
import { buildCsv, buildSummary, fileNames, CSV_COLUMNS, isoLocal } from '../js/export.js';
import { Logger } from '../js/logger.js';
import { DriveCoach, estimateGear, rpmZone, FREESTYLE } from '../js/coach.js';
import { MotionTracker, fakeSample, mountMatrix, startPhoneSensors, FakeMotionSource } from '../js/motion.js';
import fs from 'node:fs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const val = (dec, label = '') => dec.values.find((v) => v.label === label)?.value;

// ------------------------------------------------------------ safety
test('allowlist permits read-only commands', () => {
  for (const c of ['ATZ', 'ATE0', 'ATL0', 'ATS1', 'ATH1', 'ATSP0', 'ATDPN', 'ATRV', 'ATI', 'AT@1', '0100', '010C', '01A6', '03', '07', '0A', '0902', '090A', 'at z', '01 0c\r', 'ATSH7E0', 'ATSH7E7', 'ATSH7DF']) {
    assert.ok(checkCommand(c).allowed, `${c} should be allowed`);
  }
});
test('allowlist blocks clear / write / actuator / reset commands', () => {
  for (const c of ['04', '14', '14FFFFFF', '08', '0800', '2E', '2EF190', '2F', '3101', '3B', '11', '1101', '10', '1003', '27', '05', '06', '02', '0101FF0C0D0E0F10', '0101F', '01', '09', 'AT@3 HACK', 'ATPP01SV00', 'ATSH7E8', 'ATSH712', 'ATSH7E0X', 'ATSHDA10F1', 'ATMA', '', 'hello', '0300']) {
    assert.equal(checkCommand(c).allowed, false, `${c} should be blocked`);
  }
  assert.throws(() => assertAllowed('04'), /BLOCKED/);
});
test('Elm327 never writes a blocked command to the adapter', async () => {
  const writes = [];
  const fake = { connected: true, onData() {}, write: async (t) => { writes.push(t); } };
  const elm = new Elm327(fake, new Logger());
  await assert.rejects(elm.send('04'), /BLOCKED/);
  await assert.rejects(elm.send('14FFFFFF'), /BLOCKED/);
  assert.equal(writes.length, 0);
});

// ------------------------------------------------------------ parsing
test('cleanResponse handles echo, SEARCHING, NO DATA, ?, STOPPED, BUS INIT, errors', () => {
  let r = cleanResponse('0100\rSEARCHING...\r7E8 06 41 00 BE 3E B8 11\r\r', '0100');
  assert.equal(r.status, 'OK'); assert.deepEqual(r.lines, ['7E8 06 41 00 BE 3E B8 11']); assert.ok(r.notes.includes('SEARCHING'));
  assert.equal(cleanResponse('NO DATA\r\r', '0151').status, 'NO_DATA');
  assert.equal(cleanResponse('?\r\r', 'ATXX').status, 'UNKNOWN_COMMAND');
  assert.equal(cleanResponse('STOPPED\r', '010C').status, 'STOPPED');
  assert.equal(cleanResponse('SEARCHING...\rUNABLE TO CONNECT\r', '0100').status, 'UNABLE_TO_CONNECT');
  assert.equal(cleanResponse('BUS INIT: ...ERROR\r', '0100').status, 'BUS_INIT_ERROR');
  r = cleanResponse('BUS INIT: ...OK\r48 6B 10 41 00 BE 1F B8 10 AA\r', '0100');
  assert.equal(r.status, 'OK'); assert.equal(r.lines.length, 1);
  assert.equal(cleanResponse('CAN ERROR\r', '0100').status, 'CAN_ERROR');
  assert.equal(cleanResponse('7E8 06 41 00 BE <DATA ERROR\r', '0100').status, 'DATA_ERROR');
  assert.equal(cleanResponse('OBDII to RS232 Interpreter\r', 'AT@1').status, 'OK');
});
test('parse CAN 11-bit single frames with padding, multiple ECUs', () => {
  const msgs = parseObdLines(['7E8 04 41 0C 1A F8 55 55 55', '7E9 04 41 0C 1A F0 AA AA AA']);
  assert.deepEqual(msgs.map((m) => m.ecu), ['7E8', '7E9']);
  assert.deepEqual(msgs[0].bytes, [0x41, 0x0C, 0x1A, 0xF8]);
  assert.equal(decodePid('01', 0x0C, msgs[0].bytes.slice(2)).values[0].value, 1726);
});
test('parse CAN ISO-TP multi-frame VIN (interleaved with another ECU)', () => {
  const lines = ['7E8 10 14 49 02 01 31 46 4D', '7E9 03 7F 09 12', '7E8 21 43 55 39 46 38 35 4B', '7E8 22 41 30 30 30 30 31 00'];
  const msgs = parseObdLines(lines);
  const { positive, negative } = matchResponses(msgs, '0902');
  assert.equal(negative.length, 1);
  assert.equal(decodeMode09Ascii(positive)['7E8'], '1FMCU9F85KA00001');
});
test('parse CAN 29-bit and legacy K-line (checksum removed)', () => {
  const m29 = parseObdLines(['18 DA F1 10 03 41 0D 32 00 00 00 00'], { protocol: parseProtocol('A7') });
  assert.equal(m29[0].ecu, '18DAF110'); assert.deepEqual(m29[0].bytes, [0x41, 0x0D, 0x32]);
  const leg = parseObdLines(['48 6B 10 41 0C 1A F8 9C'], { protocol: parseProtocol('A5') });
  assert.equal(leg[0].ecu, '486B10'); assert.deepEqual(leg[0].bytes, [0x41, 0x0C, 0x1A, 0xF8]); assert.equal(leg[0].can, false);
});
test('protocol parsing', () => {
  assert.deepEqual([parseProtocol('A6').number, parseProtocol('A6').auto, parseProtocol('A6').isCan], [6, true, true]);
  assert.equal(parseProtocol('5').isCan, false);
  assert.equal(parseProtocol('A7').is29bit, true);
});
test('DTC decoding (CAN with count byte, legacy without)', () => {
  assert.deepEqual(decodeDtcMessage({ can: true, bytes: [0x43, 0x02, 0x24, 0x63, 0x04, 0x01] }), ['P2463', 'P0401']);
  assert.deepEqual(decodeDtcMessage({ can: false, bytes: [0x43, 0x01, 0x33, 0x41, 0x23, 0x00, 0x00] }), ['P0133', 'C0123']);
  assert.deepEqual(decodeDtcMessage({ can: true, bytes: [0x43, 0x01, 0xC1, 0x00] }), ['U0100']);
  assert.deepEqual(decodeDtcMessage({ can: true, bytes: [0x43, 0x00] }), []);
});
test('Harrier gearbox module (7E9, 0101 = 00 04 00 00) is not labelled petrol', () => {
  const r = decodeReadiness([0x00, 0x04, 0x00, 0x00]);
  assert.match(r.engine_type, /Not an engine module/);
  assert.equal(val(decodePid('01', '01', [0x00, 0x04, 0x00, 0x00]), 'Engine type'), 'Not an engine module');
  // the Harrier engine (7E8) and AdBlue module (7EC) still read as diesel; a petrol engine still reads petrol
  assert.match(decodeReadiness([0x00, 0x0E, 0xEB, 0x08]).engine_type, /diesel/);
  assert.equal(val(decodePid('01', '01', [0x00, 0x0C, 0x02, 0x00]), 'Engine type'), 'Compression (diesel)');
  assert.equal(val(decodePid('01', '01', [0x00, 0x07, 0x65, 0x00]), 'Engine type'), 'Spark (petrol)');
});
test('NOx sensor FFFF = no value, not 65535 ppm (real Harrier reply 41 83 33 FF FF FF FF)', () => {
  const none = decodePid('01', '83', [0x33, 0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0]);
  assert.equal(val(none, 'Sensor 1'), undefined); assert.equal(val(none, 'Sensor 2'), undefined);
  const one = decodePid('01', '83', [0x33, 0x02, 0x76, 0xFF, 0xFF, 0, 0, 0, 0]);
  assert.equal(val(one, 'Sensor 1'), 630); assert.equal(val(one, 'Sensor 2'), undefined);
});
test('Tata Harrier profile: in the list, automatic, 6 estimated gears, file name prefix', async () => {
  const { CARS } = await import('../js/cars.js');
  const h = CARS.harrier;
  assert.equal(h.label, 'Tata Harrier'); assert.equal(h.fuel, 'Diesel'); assert.equal(h.transmission, 'automatic');
  assert.equal(h.gears.length, 6); assert.ok(h.gears.every((g, i) => g.gear === i + 1 && g.estimated));
  assert.ok(h.gears.every((g, i) => i === 0 || g.kmhPer1000 > h.gears[i - 1].kmhPer1000));
  assert.deepEqual(h.torqueBand, [1750, 2500]);
  assert.match(fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8'), /<option value="harrier">Tata Harrier<\/option>/);
});
test('readiness 0101 decoded in plain English (diesel)', () => {
  const r = decodeReadiness([0x81, 0x0F, 0xEB, 0x42]);
  assert.equal(r.mil_on, true); assert.equal(r.dtc_count, 1); assert.match(r.engine_type, /diesel/);
  assert.equal(r.monitors.find((m) => m.name === 'PM filter (DPF)').status, 'NOT READY (incomplete)');
  assert.equal(r.monitors.find((m) => m.name === 'Boost pressure').status, 'READY (complete)');
  assert.match(r.plain_english, /Check-engine light is ON/);
});

// ------------------------------------------------------------ decoding
test('standard PID formulas', () => {
  assert.equal(decodePid('01', 0x05, [0x7B]).values[0].value, 83);
  assert.equal(decodePid('01', 0x0D, [0x3C]).values[0].value, 60);
  assert.equal(decodePid('01', 0x10, [0x0A, 0x28]).values[0].value, 26);
  assert.equal(decodePid('01', 0x5E, [0x00, 0x64]).values[0].value, 5);
  assert.equal(decodePid('01', 0x04, [0xFF]).values[0].value, 100);
  assert.equal(decodePid('01', 0xA6, [0x00, 0x06, 0xF8, 0x4D]).values[0].value, 45678.1);
  assert.equal(decodePid('01', 0x1C, [32]).values[0].value, 'IOBD II');
});
test('multi-value PIDs 70, 78, 7A, 7C respect the support bits', () => {
  const boost = decodePid('01', 0x70, [0x03, 0x10, 0x00, 0x0F, 0x00, 0, 0, 0, 0, 0]);
  assert.equal(val(boost, 'Commanded boost A'), 128); assert.equal(val(boost, 'Boost sensor A'), 120);
  assert.equal(val(boost, 'Commanded boost B'), undefined);
  const egt = decodePid('01', 0x78, [0x01, 0x19, 0x64, 0, 0, 0, 0, 0, 0]);
  assert.equal(val(egt, 'Sensor 1'), 610); assert.equal(egt.values.length, 1);
  const dpf = decodePid('01', 0x7A, [0x07, 0x00, 0xC8, 0x27, 0x74, 0x27, 0x74]);
  assert.equal(val(dpf, 'Delta pressure'), 2); assert.equal(val(dpf, 'Inlet pressure'), 101);
  const dpfT = decodePid('01', 0x7C, [0x03, 0x19, 0x64, 0x1A, 0x2C, 0, 0, 0, 0]);
  assert.equal(val(dpfT, 'Bank 1 inlet'), 610); assert.equal(val(dpfT, 'Bank 1 outlet'), 630);
});
test('unknown / short data never throws and keeps raw', () => {
  assert.deepEqual(decodePid('01', 0xDD, [1, 2]).values, []);
  assert.deepEqual(decodePid('01', 0x0C, [1]).values, []);
  assert.deepEqual(decodePid('01', 0x86, [1, 2, 3]).values, []);
  assert.ok(MODE01['86'].name);
});
test('bitmap decoding', () => {
  assert.deepEqual(decodeBitmap([0x80, 0, 0, 0x01], 0), [0x01, 0x20]);
  assert.deepEqual(decodeBitmap([0x40, 0, 0, 0], 0x20), [0x22]);
});

// ------------------------------------------------------------ demo car end-to-end
async function demoElm(opts = {}) {
  const log = new Logger();
  const t = new DemoTransport({ log, latencyMs: [0, 2], noDataRate: 0, ...opts });
  await t.connect();
  const elm = new Elm327(t, log);
  const info = await elm.init();
  return { t, elm, info, log };
}

test('demo: init detects CAN 11-bit, adapter info and voltage', async () => {
  const { info, elm } = await demoElm();
  assert.equal(info.carAnswered, true);
  assert.equal(info.protocol.number, 6);
  assert.equal(info.adapter.ati, 'ELM327 V1.5');
  assert.ok(info.adapter.voltage > 13);
  assert.equal(elm.headersOn, true);
});

let sharedDiscovery;
test('demo: discovery finds both ECUs, VIN, ECU name, readiness, DTCs, snapshot', async () => {
  const { elm, log } = await demoElm();
  const d = await runDiscovery(elm, { log });
  sharedDiscovery = d;
  assert.deepEqual(d.ecus.sort(), ['7E8', '7E9']);
  assert.ok(d.supported['01']['7E8'].includes(0xA6), 'support chain reaches the A0 range');
  assert.ok(d.supported['01']['7E8'].includes(0x7C));
  assert.deepEqual(d.supported['01']['7E9'].filter((p) => p % 0x20), [0x01, 0x0D, 0x0F]);
  assert.equal(d.vin, 'DEMOVIN0000000001');
  assert.equal(d.ecu_names['7E8'], 'ECM-EngineControl');
  assert.equal(d.readiness['7E8'].mil_on, true);
  assert.deepEqual(d.dtcs.stored['7E8'], ['P2463']);
  assert.deepEqual(d.dtcs.pending['7E8'], ['P0401']);
  assert.deepEqual(d.dtcs.permanent['7E8'], ['P2463']);
  assert.deepEqual(d.dtcs.stored['7E9'], []);
  const pids = allSupportedPids(d);
  for (const p of pids) assert.ok(d.snapshot.some((r) => r.pid === p.toString(16).toUpperCase().padStart(2, '0')), `snapshot has PID ${p.toString(16)}`);
  assert.ok(d.snapshot.some((r) => r.mode === 'AT' && r.value > 13), 'snapshot has battery voltage');
  assert.ok(d.snapshot.some((r) => r.ecu === '7E9' && r.pid === '0D'), 'second ECU values captured');
  assert.equal(d.problems.length, 0, d.problems.join('; '));
});

test('demo: DPF regeneration pushes DPF temperature above 500 °C', async () => {
  let clock = 1_000_000;
  const { elm } = await demoElm({ now: () => clock });
  const read = async () => {
    const r = await elm.query('017C');
    return val(decodePid('01', 0x7C, r.positive[0].bytes.slice(2)), 'Bank 1 inlet');
  };
  clock += 20_000; const before = await read();
  clock += 70_000; const during = await read(); // 90 s in → regen active
  assert.ok(before < 400, `before regen ${before}`);
  assert.ok(during > 500, `during regen ${during}`);
});

test('demo: recording loop captures fast group, full sweep and voltage; export CSV + JSON', async () => {
  const { elm, log, t } = await demoElm();
  const rows = [];
  const pids = allSupportedPids(sharedDiscovery);
  const rec = new Recorder({ elm, supportedPids: pids, sink: { add: (r) => rows.push(...r) }, log, sweepIntervalMs: 10000 });
  assert.deepEqual(rec.fast, [0x0D, 0x0C, 0x10, 0x0B, 0x05, 0x5E, 0x70, 0x7A, 0x7C, 0x78, 0x8B, 0x04]);
  rec.start();
  await new Promise((r) => setTimeout(r, 2500));
  await rec.stop();
  assert.ok(rec.stats.fastLoops >= 5, `loops ${rec.stats.fastLoops}`);
  const seen = new Set(rows.map((r) => r.pid));
  for (const p of pids) assert.ok(seen.has(p.toString(16).toUpperCase().padStart(2, '0')), `recorded PID ${p.toString(16)}`);
  assert.ok(seen.has('RV'));
  const speedRows = rows.filter((r) => r.pid === '0D');
  assert.ok(speedRows.length > rows.filter((r) => r.pid === '1C').length * 3, 'fast group is sampled more often');

  // Export
  const session = {
    id: 7, type: 'drive', car: 'freestyle', started_at: new Date(2026, 11, 18, 19, 30).getTime(),
    ended_at: null, connection: { source: 'demo', protocol: elm.protocol, adapter: elm.adapter, ble: t.info }, discovery: sharedDiscovery,
  };
  const shifted = rows.map((r) => ({ ...r, t: r.t - rows[0].t + session.started_at }));
  session.ended_at = shifted[shifted.length - 1].t;
  const csv = buildCsv(shifted, session.started_at);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], CSV_COLUMNS.join(','));
  assert.equal(lines.length, shifted.length + 1);
  const first = lines[1].split(',');
  assert.equal(first.length, 10);
  assert.equal(first[2], '0.000');
  assert.ok(lines.some((l) => l.includes(',7E8,01,7C,') && l.includes('Bank 1 inlet')));
  assert.deepEqual(fileNames(session), { csv: 'freestyle_2026-12-18_1930_drive.csv', json: 'freestyle_2026-12-18_1930_drive_summary.json' });
  assert.equal(fileNames({ ...session, type: 'discovery', car: 'quanto' }).csv, 'quanto_2026-12-18_1930_discovery.csv');

  // Log times moved inside this (back-dated) session, so the per-session log filter keeps them.
  const inWindow = log.toArray().map((e) => ({ ...e, t: session.started_at + 1000, conn: undefined }));
  const summary = buildSummary({ session, samples: shifted, log: inWindow, appVersion: 'test' });
  const json = JSON.parse(JSON.stringify(summary));
  assert.equal(json.vehicle.vin, 'DEMOVIN0000000001');
  assert.equal(json.connection.protocol.number, 6);
  assert.ok(json.supported_pids['7E8'].mode_01.some((p) => p.pid === '7A' && /DPF/.test(p.name)));
  assert.deepEqual(json.fault_codes.stored['7E8'], ['P2463']);
  assert.ok(json.readiness['7E8'].plain_english);
  const rpm = json.recording_summary.find((s) => s.pid === '0C' && s.ecu_header === '7E8');
  assert.ok(rpm.min >= 700 && rpm.max >= rpm.avg && rpm.avg >= rpm.min && rpm.unit === 'rpm');
  assert.equal(json.car_profile.name, 'Ford Freestyle');
  assert.ok(Array.isArray(json.log) && json.log.length > 0);
});

test('summary log keeps only this car\'s connection (no lines from another car)', () => {
  const T = new Date(2026, 11, 20, 17, 0).getTime();
  const min = 60000;
  const F = T, Q = T + 10 * min, L = T + 20 * min; // connection tags (time Connect was pressed)
  const entries = [
    { t: T - 5000, level: 'info', msg: 'App ready', conn: null },
    { t: T, level: 'info', msg: 'Connected via ble (Freestyle)', conn: F },
    { t: T + 2 * min, level: 'info', msg: 'Freestyle recording stopped', conn: F },
    { t: T + 10 * min, level: 'info', msg: 'Connected via ble (Quanto)', conn: Q },
    { t: T + 11 * min, level: 'info', msg: 'Quanto recording started', conn: Q },
    { t: T + 12 * min + 2000, level: 'info', msg: 'Quanto recording stopped', conn: Q },
    { t: T + 20 * min, level: 'info', msg: 'Connected again later', conn: L },
  ];
  const base = { type: 'drive', discovery: null };
  const quanto = { ...base, id: 11, car: 'quanto', started_at: T + 11 * min, ended_at: T + 12 * min, connection: { connected_at: T + 10 * min } };
  const msgs = (s) => buildSummary({ session: s, samples: [], log: entries, appVersion: 'test' }).log.map((e) => e.msg);
  assert.deepEqual(msgs(quanto), ['Connected via ble (Quanto)', 'Quanto recording started', 'Quanto recording stopped']);
  // An older Freestyle recording shared later must not pick up the Quanto lines.
  const freestyle = { ...base, id: 9, car: 'freestyle', started_at: T + min, ended_at: T + 2 * min, connection: { connected_at: T } };
  assert.deepEqual(msgs(freestyle), ['Connected via ble (Freestyle)', 'Freestyle recording stopped']);
  // A recording still running keeps all of its own connection's lines, not the later connection's.
  assert.equal(msgs({ ...quanto, ended_at: null }).length, 3);
  // Fast switch: the next car connects 1 s after the first recording stopped (inside the 5 s margin).
  const fast = [
    { t: T, level: 'info', msg: 'A connected', conn: T },
    { t: T + min + 500, level: 'info', msg: 'A stopped', conn: T },
    { t: T + min + 1000, level: 'info', msg: 'B connected', conn: T + min + 1000 },
  ];
  const a = { ...base, id: 1, car: 'freestyle', started_at: T + 1000, ended_at: T + min, connection: { connected_at: T } };
  assert.deepEqual(buildSummary({ session: a, samples: [], log: fast, appVersion: 'test' }).log.map((e) => e.msg), ['A connected', 'A stopped']);
  // Recordings saved before v1.4.1 (no connected_at): from 60 s before start (connect was exactly 60 s before).
  assert.deepEqual(msgs({ ...quanto, connection: {} }), ['Connected via ble (Quanto)', 'Quanto recording started', 'Quanto recording stopped']);
  assert.deepEqual(msgs({ ...quanto, started_at: quanto.started_at + 1000, connection: {} }), ['Quanto recording started', 'Quanto recording stopped']);
});

test('Ford quirk: 0100 fails for "all modules" but discovery + recording still work', async () => {
  const { elm, info, log, t } = await demoElm({ fordQuirk: true });
  // Protocol search with 0100 fails (UNABLE TO CONNECT) → falls back to 0900, like the real car.
  assert.equal(info.carAnswered, true);
  assert.equal(info.protocol.number, 6);
  const d = await runDiscovery(elm, { log });
  assert.deepEqual(Object.keys(d.supported['01']).sort(), ['7E8', '7E9']);
  assert.ok(d.supported['01']['7E8'].includes(0xA6));
  assert.ok(d.direct_addressing.includes('0100'));
  assert.equal(d.vin, 'DEMOVIN0000000001');
  assert.ok(d.snapshot.filter((r) => r.mode === '01' && r.value !== '').length > 30, 'snapshot has decoded values');
  assert.deepEqual(d.dtcs.stored['7E8'], ['P2463']);
  // Recording after the fallback: normal PIDs still go to all modules (no extra ATSH per read).
  const rows = [];
  const { ecusByPid } = await import('../js/discovery.js');
  const rec = new Recorder({ elm, supportedPids: allSupportedPids(d), ecusByPid: ecusByPid(d), sink: { add: (r) => rows.push(...r) }, log });
  rec.start();
  await new Promise((r) => setTimeout(r, 800));
  await rec.stop();
  assert.ok(rows.some((r) => r.pid === '0C' && r.ecu === '7E8'));
  assert.ok(rows.some((r) => r.pid === '0D' && r.ecu === '7E9'));
  assert.equal(t.target, '7DF');
});

test('multi-PID: allowlist accepts 2–6 mode 01 PIDs, nothing else', () => {
  for (const ok of ['010C0D', '010C0D10', '010C0D100B055E']) assert.equal(checkCommand(ok).allowed, true, ok);
  for (const bad of ['010C0D100B055E70', '010C0', '0904020A', '04', '0304', '14FF00', '0104X4']) assert.equal(checkCommand(bad).allowed, false, bad);
});

test('multi-PID: combined replies split only when lengths add up exactly', async () => {
  const { PidLengths, splitMultiResponse } = await import('../js/multi-pid.js');
  const L = new PidLengths().learnFromRows([
    { ecu: '7E8', mode: '01', raw: '41 0C 1A F8' }, { ecu: '7E8', mode: '01', raw: '41 0D 32' },
    { ecu: '7E8', mode: '01', raw: '41 70 3F 05 A0 03 E8 00 00 00 00 00' }, { ecu: '-', mode: '01', raw: 'NO_DATA' },
  ]);
  assert.equal(L.get('7E8', 0x70), 10);
  const parts = splitMultiResponse({ ecu: '7E8', can: true, bytes: [0x41, 0x0C, 0x1A, 0xF8, 0x0D, 0x32] }, L, [0x0C, 0x0D]);
  assert.deepEqual(parts.map((p) => p.bytes), [[0x41, 0x0C, 0x1A, 0xF8], [0x41, 0x0D, 0x32]]);
  assert.equal(splitMultiResponse({ ecu: '7E8', bytes: [0x41, 0x0C, 0x1A, 0xF8, 0x0D] }, L, [0x0C, 0x0D]), null, 'truncated');
  assert.equal(splitMultiResponse({ ecu: '7E8', bytes: [0x41, 0x0C, 0x1A, 0xF8, 0x05, 0x50] }, L, [0x0C, 0x05]), null, 'unknown length');
  assert.equal(splitMultiResponse({ ecu: '7E8', bytes: [0x41, 0x0D, 0x32] }, L, [0x0C]), null, 'PID not requested');
});

async function recordFor(ms, { multiPid = true, carMulti = true } = {}) {
  const { PidLengths } = await import('../js/multi-pid.js');
  const { ecusByPid } = await import('../js/discovery.js');
  const { elm, log } = await demoElm({ latencyMs: [20, 30], multiPid: carMulti });
  const d = await runDiscovery(elm, { log });
  const rows = [];
  const sent = [];
  const origSend = elm.send.bind(elm);
  elm.send = (cmd, o) => { sent.push(cmd); return origSend(cmd, o); };
  const rec = new Recorder({ elm, supportedPids: allSupportedPids(d), ecusByPid: ecusByPid(d), sink: { add: (r) => rows.push(...r) }, log, multiPid,
    lengths: new PidLengths().learnFromRows(d.snapshot) });
  rec.start();
  await new Promise((r) => setTimeout(r, ms));
  await rec.stop();
  return { rec, rows, sent, pids: allSupportedPids(d), log };
}

test('multi-PID: demo car records every PID, ~3× more fast loops than one PID per request', async () => {
  const single = await recordFor(3000, { multiPid: false });
  const multi = await recordFor(3000);
  assert.equal(multi.rec.multiStatus, 'on');
  assert.equal(multi.rec.stats.multiFallbacks, 0);
  assert.ok(multi.sent.some((c) => /^01([0-9A-F]{2}){2,6}$/.test(c)), 'combined requests were sent');
  assert.ok(multi.sent.every((c) => c.length <= 14 || c.startsWith('AT')), 'never more than 6 PIDs');
  const seen = new Set(multi.rows.map((r) => `${r.ecu}|${r.pid}`));
  for (const p of multi.pids) assert.ok([...seen].some((k) => k.endsWith('|' + p.toString(16).toUpperCase().padStart(2, '0'))), `recorded PID ${p.toString(16)}`);
  assert.ok(seen.has('7E9|0D'), 'second ECU still answers inside combined requests');
  const ratio = multi.rec.stats.fastLoops / single.rec.stats.fastLoops;
  console.log(`      fast loops in 3 s: one-per-request ${single.rec.stats.fastLoops}, multi ${multi.rec.stats.fastLoops} (×${ratio.toFixed(1)})`);
  assert.ok(ratio >= 2, `speed-up ×${ratio.toFixed(1)}`);
  // Values decoded the same way: speed and DPF temperatures are numbers in range
  const v = multi.rows.filter((r) => r.name === 'Diesel particulate filter (DPF) temperature: Bank 1 inlet').map((r) => r.value);
  assert.ok(v.length > 5 && v.every((x) => x > 50 && x < 800));
});

test('multi-PID: a car that ignores combined requests falls back without losing data', async () => {
  const r = await recordFor(2500, { carMulti: false });
  assert.match(r.rec.multiStatus, /^off/);
  assert.ok(r.rec.stats.multiFallbacks >= 3);
  // Every fast PID was still recorded (the failed combined requests were re-read one by one).
  for (const p of r.rec.fast) assert.ok(r.rows.some((x) => x.pid === p.toString(16).toUpperCase().padStart(2, '0')), `recorded PID ${p.toString(16)}`);
  assert.ok(r.sent.slice(-20).every((c) => c.length === 4 || c.startsWith('AT')), 'back to one PID per request');
  assert.ok(r.log.toArray().some((e) => /switched off/.test(e.msg || e.message || JSON.stringify(e))));
});

test('requestIdFor maps response IDs to request IDs', async () => {
  const { requestIdFor } = await import('../js/elm327.js');
  assert.equal(requestIdFor('7E8'), '7E0');
  assert.equal(requestIdFor('7EF'), '7E7');
  assert.equal(requestIdFor('486B10'), null);
});

// Real replies captured from the 2020 Ford Freestyle 1.5 TDCi (discovery 2026-12-18 22:46).
const hexBytes = (s) => s.trim().split(/\s+/).map((h) => parseInt(h, 16));
const realDecode = (raw) => { const b = hexBytes(raw); return decodePid('01', b[1], b.slice(2)); };

test('real Ford replies: "sensor not fitted" placeholders are blank, real values kept', () => {
  assert.deepEqual(realDecode('41 5C FF').values, [], 'oil temp FF = not available (not 215 °C)');
  const egt = realDecode('41 78 0F 05 7C 05 7C 76 E4 76 E4');
  assert.deepEqual(egt.values.map((v) => [v.label, v.value]), [['Sensor 1', 100.4], ['Sensor 2', 100.4]]);
  assert.deepEqual(realDecode('41 98 0F 76 E4 76 E4 76 E4 76 E4').values, []);
  const dpfT = realDecode('41 7C 0F 05 7B 06 3B 7F FF 7F FF');
  assert.deepEqual(dpfT.values.map((v) => [v.label, v.value]), [['Bank 1 inlet', 100.3], ['Bank 1 outlet', 119.5]]);
  assert.deepEqual(realDecode('41 73 01 FF FF 00 00').values, []);
  assert.equal(realDecode('41 05 52').values[0].value, 42);
  assert.equal(realDecode('41 3C 05 7C').values[0].value, 100.4);
});

test('real Ford replies: cross-checks between related PIDs', () => {
  const lph = realDecode('41 5E 00 13').values[0].value;                 // L/h
  const gps = val(realDecode('41 9D 00 0B 00 0B'), 'Engine fuel rate');  // g/s
  assert.ok(Math.abs(lph * 0.835 / 3.6 - gps) < 0.02, `fuel rate ${lph} L/h vs ${gps} g/s`);
  const maf = realDecode('41 10 03 01').values[0].value;
  assert.ok(Math.abs(maf - val(realDecode('41 66 01 00 F7 00 00'), 'Sensor A')) < 0.1);
  const rail = val(realDecode('41 6D 07 0A 1C 0A 1B 49 00 00 00 00 00'), 'Rail pressure A');
  assert.ok(Math.abs(rail - realDecode('41 59 09 C4').values[0].value) < 1500);
});

test('real Ford replies: PID 8B diesel aftertreatment (DPF regen status)', () => {
  const d = realDecode('41 8B 7F 00 FF 04 B5 01 C8');
  assert.equal(val(d, 'DPF regeneration active (1 = yes)'), 0);
  assert.equal(val(d, 'NOx adsorber (LNT) regeneration active (1 = yes)'), 0);
  assert.equal(val(d, 'Normalized trigger for DPF regeneration'), undefined, 'FF = not available');
  assert.equal(val(d, 'Average time between DPF regenerations'), 1205);
  assert.equal(val(d, 'Average distance between DPF regenerations'), 456);
  assert.equal(val(realDecode('41 8B 7F 03 80 04 B5 01 C8'), 'DPF regeneration active (1 = yes)'), 1);
});

test('demo: PID 8B flags a regeneration while it happens', async () => {
  let clock = 5_000_000;
  const { elm } = await demoElm({ now: () => clock });
  const flag = async () => val(decodePid('01', 0x8B, (await elm.query('018B')).positive[0].bytes.slice(2)), 'DPF regeneration active (1 = yes)');
  clock += 20_000; assert.equal(await flag(), 0);
  clock += 70_000; assert.equal(await flag(), 1);
});

// ------------------------------------------------------------ DPF cleaning detector
// Rows shaped exactly like the recorder's (real Ford names), one loop every 1.2 s.
function fordRows(minutes, at) {
  const rows = [];
  for (let t = 0; t <= minutes * 60_000; t += 1200) {
    const { e1, e2, speed = 50, dpfIn = e1, flag = 0 } = at(t / 60_000);
    rows.push(
      { t, ecu: '7E8', mode: '01', pid: '0D', name: 'Vehicle speed', value: speed },
      { t, ecu: '7E8', mode: '01', pid: '7C', name: 'Diesel particulate filter (DPF) temperature: Bank 1 inlet', value: dpfIn },
      { t, ecu: '7E8', mode: '01', pid: '78', name: 'Exhaust gas temperature Bank 1: Sensor 1', value: e1 },
      { t, ecu: '7E8', mode: '01', pid: '78', name: 'Exhaust gas temperature Bank 1: Sensor 2', value: e2 },
      { t, ecu: '7E8', mode: '01', pid: '8B', name: 'Diesel aftertreatment status: DPF regeneration active (1 = yes)', value: flag },
    );
  }
  return rows;
}

test('DPF detector: Ford-style cleaning found from exhaust temperatures (regen flag stays 0)', async () => {
  const { detectRegenEvents } = await import('../js/dpf-detect.js');
  // Like the real 20 Dec drive: normal for 6 min, then sensor 2 ~600 °C while sensor 1 ~370 °C, until min 16, then normal.
  const rows = fordRows(20, (m) => (m >= 6 && m < 16 ? { e1: 370, e2: 600 } : { e1: 330, e2: 320 }));
  const ev = detectRegenEvents(rows);
  assert.equal(ev.length, 1);
  assert.ok(Math.abs(ev[0].start_t - 6 * 60_000) <= 1200, `start ${ev[0].start_t}`);
  assert.ok(Math.abs(ev[0].end_t - 16 * 60_000) <= 1200, `end ${ev[0].end_t}`);
  assert.deepEqual(ev[0].detected_by, ['exhaust_temperatures']);
  assert.equal(ev[0].still_active_at_end, false);
  assert.ok(Math.abs(ev[0].distance_km - 50 * 10 / 60) < 0.2, `distance ${ev[0].distance_km}`);
  assert.equal(ev[0].max_egt2_c, 600);
});

test('DPF detector: no false alarm from short spikes, hot normal driving or a cold catalyst', async () => {
  const { detectRegenEvents } = await import('../js/dpf-detect.js');
  const spikes = fordRows(10, (m) => ((m * 60) % 120 < 15 ? { e1: 380, e2: 600 } : { e1: 380, e2: 390 })); // 15 s spikes every 2 min
  assert.equal(detectRegenEvents(spikes).length, 0, 'spikes');
  const hot = fordRows(10, () => ({ e1: 430, e2: 470 })); // hard driving, both sensors hot
  assert.equal(detectRegenEvents(hot).length, 0, 'hot');
  const cold = fordRows(10, () => ({ e1: 300, e2: 200 })); // sensor 2 cooler (cold start)
  assert.equal(detectRegenEvents(cold).length, 0, 'cold');
  const coolish = fordRows(10, () => ({ e1: 250, e2: 420 })); // big gap but below 450 °C
  assert.equal(detectRegenEvents(coolish).length, 0, 'below 450');
});

test('DPF detector: brief dips do not split one cleaning; running at the end is flagged', async () => {
  const { detectRegenEvents } = await import('../js/dpf-detect.js');
  // 30 s dip every 4 min (shorter than the 60 s end hold), still running when the recording ends.
  const rows = fordRows(15, (m) => (m < 3 ? { e1: 300, e2: 300 } : (m * 60) % 240 < 30 ? { e1: 350, e2: 380 } : { e1: 360, e2: 590 }));
  const ev = detectRegenEvents(rows);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].still_active_at_end, true);
});

test('DPF detector: cars that set the PID 8B flag, or a very hot DPF inlet, are detected too', async () => {
  const { detectRegenEvents } = await import('../js/dpf-detect.js');
  const flagged = fordRows(5, (m) => ({ e1: 300, e2: 300, flag: m >= 1 && m < 3 ? 1 : 0 }));
  const a = detectRegenEvents(flagged);
  assert.equal(a.length, 1); assert.deepEqual(a[0].detected_by, ['car_regen_flag']);
  const hotDpf = fordRows(5, (m) => ({ e1: 300, e2: 300, dpfIn: m >= 1 && m < 3 ? 600 : 300 }));
  const b = detectRegenEvents(hotDpf);
  assert.equal(b.length, 1); assert.deepEqual(b[0].detected_by, ['dpf_inlet_temperature']);
});

test('DPF detector: demo car cleaning is detected end-to-end and appears in the summary JSON', async () => {
  const { DpfRegenDetector } = await import('../js/dpf-detect.js');
  const { rowsFromMessage } = await import('../js/samples.js');
  let clock = 1_000_000;
  const { elm } = await demoElm({ now: () => clock });
  const det = new DpfRegenDetector();
  const all = [];
  const changes = [];
  for (let s = 0; s < 260; s += 2) { // demo cleaning runs from 45 s to 165 s; the end is confirmed 60 s later
    clock = 1_000_000 + s * 1000;
    for (const cmd of ['010D', '0178']) {
      const r = await elm.query(cmd);
      for (const row of rowsFromMessage(clock, '01', r.positive[0])) { all.push(row); const c = det.push(row); if (c) changes.push([c, s]); }
    }
  }
  assert.equal(changes.length, 2, JSON.stringify(changes));
  assert.equal(changes[0][0], 'started'); assert.ok(changes[0][1] >= 60 && changes[0][1] <= 110, `started at ${changes[0][1]} s`);
  assert.equal(changes[1][0], 'ended');
  const { dpfCleaningSection } = await import('../js/export.js');
  const sec = dpfCleaningSection(all, all[0].t, all[all.length - 1].t);
  assert.equal(sec.events_detected, 1);
  assert.equal(sec.events[0].still_running_when_recording_stopped, false);
  assert.ok(sec.events[0].max_egt_sensor2_c > 550);
});

test('DPF detector: a pause and restart counts as ONE cleaning (like driver S, 20 Dec); a real gap makes two', async () => {
  const { detectRegenEvents, DpfRegenDetector } = await import('../js/dpf-detect.js');
  // cleaning 1-3 min, sensors equal 3-5.5 min, cleaning again 5.5-12 min
  const hot = { e1: 300, e2: 570 }, normal = { e1: 300, e2: 330 };
  const paused = fordRows(14, (m) => ((m >= 1 && m < 3) || (m >= 5.5 && m < 12) ? hot : normal));
  const det = new DpfRegenDetector();
  const changes = paused.map((r) => det.push(r)).filter(Boolean);
  assert.deepEqual(changes, ['started', 'ended', 'resumed', 'ended']);
  const ev = det.finish(paused[paused.length - 1].t);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].pauses, 1);
  assert.ok(Math.abs(ev[0].paused_s - 150) <= 3, `paused ${ev[0].paused_s} s`);
  assert.ok(Math.abs(ev[0].duration_s - 11 * 60) <= 3, `duration ${ev[0].duration_s} s`);
  assert.ok(Math.abs(ev[0].distance_km - 50 * 11 / 60) < 0.2, `distance ${ev[0].distance_km}`);
  // 8 minutes apart = two separate cleanings
  const two = detectRegenEvents(fordRows(25, (m) => ((m >= 1 && m < 5) || (m >= 13 && m < 20) ? hot : normal)));
  assert.equal(two.length, 2);
  assert.ok(!two[0].pauses && !two[1].pauses);
  const { dpfCleaningSection } = await import('../js/export.js');
  const sec = dpfCleaningSection(paused, 0, paused[paused.length - 1].t);
  assert.equal(sec.events_detected, 1);
  assert.equal(sec.events[0].pauses, 1);
  assert.equal(sec.events[0].paused_min, 2.5);
  assert.equal(sec.events[0].cleaning_min_without_pauses, 8.5);
});

test('CSV quoting and local ISO time', () => {
  const csv = buildCsv([{ t: 0, ecu: '7E8', mode: '01', pid: '03', name: 'Fuel system status: System 1', value: 'Open loop, "cold"', unit: '', raw: '41 03 01 00' }], 0);
  assert.ok(csv.includes('"Open loop, ""cold"""'));
  assert.match(isoLocal(Date.now()), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/);
});

// ------------------------------------------------------------ driving coach
// Feeds speed/rpm/load/coolant rows every 200 ms and ticks the coach every 250 ms, like the app.
// fn(tMs) returns { speed, rpm, load, coolant } for that moment. Returns the tips given.
function coachDrive(coach, fromMs, toMs, fn) {
  const tips = [];
  let nextTick = fromMs;
  for (let t = fromMs; t <= toMs; t += 50) {
    if ((t - fromMs) % 200 === 0) {
      const v = fn(t);
      for (const [pid, key] of [['0D', 'speed'], ['0C', 'rpm'], ['04', 'load'], ['05', 'coolant']]) {
        if (v[key] != null) coach.push({ t, pid, name: key, value: v[key] });
      }
    }
    if (t >= nextTick) {
      nextTick += 250;
      const s = coach.tick(t);
      if (s.tip) tips.push({ t, ...s.tip });
    }
  }
  return tips;
}
const inGear = (speed, gear) => speed * 1000 / FREESTYLE.gears[gear - 1].kmhPer1000;

test('coach: gear is worked out from speed and rpm using the Freestyle\'s measured ratios', () => {
  assert.equal(estimateGear(45, inGear(45, 2)), 2);
  assert.equal(estimateGear(60, inGear(60, 4)), 4);
  assert.equal(estimateGear(95, 2000), 5);
  assert.equal(estimateGear(0, 800), null, 'stopped');
  assert.equal(estimateGear(40, 1800), null, '22 km/h per 1000 rpm is between gears (clutch slipping or pressed)');
  assert.equal(rpmZone(1900, 'smooth', 85), 'ok');
  assert.equal(rpmZone(1200, 'smooth', 85), 'low');
  assert.equal(rpmZone(3700, 'fun', 85), 'shift');
  assert.equal(rpmZone(2600, 'fun', 50), 'shift', 'cold engine: shift light at 2500 rpm');
  assert.equal(rpmZone(2200, 'fun', 85), 'power');
});

test('coach smooth: labouring engine gets "shift down" after 2 s, then at most every 20 s', () => {
  const c = new DriveCoach({ mode: 'smooth' });
  // 45 km/h in 4th = 1197 rpm with the pedal down: the lugging pattern from the 20 Dec drive
  const tips = coachDrive(c, 0, 30000, () => ({ speed: 45, rpm: inGear(45, 4), load: 95, coolant: 85 }));
  assert.equal(tips.length, 2);
  assert.equal(tips[0].text, 'Engine is labouring. Shift down to 3.');
  assert.ok(tips[0].t >= 2000 && tips[0].t <= 2500, `first tip at ${tips[0].t} ms`);
  assert.ok(tips[1].t - tips[0].t >= 20000);
  assert.deepEqual(c.summary().tips_given, { lugging: 2 });
});

test('coach smooth: light-throttle cruising in the right gear gets no tips', () => {
  const c = new DriveCoach({ mode: 'smooth' });
  const tips = coachDrive(c, 0, 60000, () => ({ speed: 70, rpm: inGear(70, 5), load: 40, coolant: 88 }));
  assert.equal(tips.length, 0);
});

test('coach smooth: high rpm at light throttle suggests the next gear; DPF cleaning asks for 1500+ rpm', () => {
  const c = new DriveCoach({ mode: 'smooth' });
  const up = coachDrive(c, 0, 5000, () => ({ speed: 70, rpm: inGear(70, 3), load: 30, coolant: 88 }));
  assert.equal(up[0]?.text, 'Shift up to 4 — smoother and saves fuel.');
  const d = new DriveCoach({ mode: 'smooth' });
  d.dpfActive = true;
  const dpf = coachDrive(d, 0, 7000, () => ({ speed: 65, rpm: inGear(65, 5), load: 40, coolant: 88 }));
  assert.equal(dpf[0]?.text, 'DPF cleaning: keep 1500 to 2300 rpm. Try gear 4.');
});

test('coach: hard braking (≥ 0.35 g) is flagged in every mode except Off', () => {
  for (const mode of ['smooth', 'fun', 'off']) {
    const c = new DriveCoach({ mode });
    // 60 → 45 km/h in 1 s = 0.42 g
    const tips = coachDrive(c, 0, 3000, (t) => {
      const speed = t < 1000 ? 60 : Math.max(45, 60 - (t - 1000) * 0.015);
      return { speed, rpm: Math.max(800, inGear(speed, 4)), load: 0, coolant: 85 };
    });
    const hard = tips.filter((x) => x.id === 'hard_brake');
    assert.equal(hard.length, mode === 'off' ? 0 : 1, mode);
  }
});

test('coach fun: waits for a warm engine, then calls the shift at 3600 rpm', () => {
  const cold = new DriveCoach({ mode: 'fun' });
  const coldTips = coachDrive(cold, 0, 10000, () => ({ speed: 63, rpm: 3700, load: 95, coolant: 60 }));
  assert.deepEqual(coldTips.map((x) => x.id), ['fun_cold'], 'only the warm-up note while cold');
  const warm = new DriveCoach({ mode: 'fun' });
  const tips = coachDrive(warm, 0, 2000, () => ({ speed: 63, rpm: inGear(63, 2), load: 95, coolant: 85 }));
  assert.equal(tips[0]?.text, 'Shift now!');
  assert.equal(tips[0]?.level, 'urgent');
});

test('coach fun: "drop a gear" only when accelerating below the boost, not when cruising', () => {
  const c = new DriveCoach({ mode: 'fun' });
  // 5th gear, 60 → 64 km/h over 2 s (≈ 0.057 g), pedal down
  const tips = coachDrive(c, 0, 2500, (t) => { const s = 60 + t / 500; return { speed: s, rpm: inGear(s, 5), load: 100, coolant: 85 }; });
  assert.equal(tips[0]?.text, 'Drop to 4 — into the boost.');
  const cruise = new DriveCoach({ mode: 'fun' });
  // this diesel shows ~100% load even at a steady 60 km/h; that alone must not trigger it
  assert.equal(coachDrive(cruise, 0, 20000, () => ({ speed: 60, rpm: inGear(60, 5), load: 100, coolant: 85 })).length, 0);
});

test('coach: Off mode is silent; old readings are ignored; mode changes are recorded', () => {
  const c = new DriveCoach({ mode: 'off' });
  assert.equal(coachDrive(c, 0, 10000, () => ({ speed: 45, rpm: inGear(45, 4), load: 95, coolant: 85 })).length, 0);
  c.setMode('fun');
  c.setMode('nonsense');
  assert.deepEqual(c.summary().modes_used, ['off', 'fun']);
  const s = c.tick(20000); // last reading was 10 s ago
  assert.equal(s.gear, null);
  assert.equal(s.speed, null);
});

test('coach: never suggests 1st gear while moving (fix for "Drop to 1" on 20 Dec)', () => {
  // 2nd gear, slow and labouring / pushing below the boost: the only lower gear is 1st
  const s = new DriveCoach({ mode: 'smooth' });
  assert.equal(coachDrive(s, 0, 30000, () => ({ speed: 18, rpm: inGear(18, 2), load: 95, coolant: 85 })).length, 0, 'smooth');
  const f = new DriveCoach({ mode: 'fun' });
  const tips = coachDrive(f, 0, 3000, (t) => { const v = 14 + t / 500; return { speed: v, rpm: inGear(v, 2), load: 100, coolant: 85 }; });
  assert.equal(tips.filter((x) => /\b1\b/.test(x.text)).length, 0, JSON.stringify(tips));
  // 3rd gear still gets "drop to 2"
  const g = new DriveCoach({ mode: 'fun' });
  const ok = coachDrive(g, 0, 3000, (t) => { const v = 30 + t / 500; return { speed: v, rpm: inGear(v, 3), load: 100, coolant: 85 }; });
  assert.equal(ok[0]?.text, 'Drop to 2 — into the boost.');
});

test('coach: DPF tip repeats at most every 90 s (was 9 times in 6 min on 20 Dec)', () => {
  const d = new DriveCoach({ mode: 'smooth' });
  d.dpfActive = true;
  const tips = coachDrive(d, 0, 360000, () => ({ speed: 65, rpm: inGear(65, 5), load: 40, coolant: 88 }));
  const dpf = tips.filter((x) => x.id === 'dpf_low_rpm');
  assert.ok(dpf.length >= 3 && dpf.length <= 4, `${dpf.length} DPF tips in 6 min`);
  for (let i = 1; i < dpf.length; i++) assert.ok(dpf[i].t - dpf[i - 1].t >= 90000);
});

test('app: coach mode is locked while recording; offline copy version matches the app', () => {
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /\$\('coach-mode'\)\.disabled = recording/);
  const sw = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const appV = app.match(/APP_VERSION = '([^']+)'/)[1];
  assert.equal(sw.match(/VERSION = '([^']+)'/)[1], appV, 'sw.js VERSION must equal APP_VERSION');
  // every app file is in the offline list, and every listed file exists
  const listed = [...sw.matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]).filter(Boolean);
  for (const f of listed) assert.ok(fs.existsSync(new URL(`../${f}`, import.meta.url)), `missing ${f}`);
  for (const f of fs.readdirSync(new URL('../js/', import.meta.url))) assert.ok(listed.includes(`js/${f}`), `not cached: js/${f}`);
  // the offline copy only serves the app's own files: no other web address in it
  assert.ok(!/https?:\/\//.test(sw));
});

test('coach never talks to the car: no imports, so it cannot send any command', () => {
  const src = fs.readFileSync(new URL('../js/coach.js', import.meta.url), 'utf8');
  assert.ok(!/^\s*import\s/m.test(src));
  assert.ok(!/\b(send|write|elm|transport)\s*\(/i.test(src));
});

// ------------------------------------------------------------ phone motion sensors
// Simulates a drive: sensors at 50 Hz (phone mounted at an odd angle, with offsets and noise),
// OBD speed every 200 ms, tracker ticks every 250 ms. plan(t) gives the car's true motion.
function motionDrive(plan, { ms = 30000, mount = { yawDeg: 37, pitchDeg: 65, rollDeg: -12 }, extra, seed = 1 } = {}) {
  let r = seed;
  const random = () => { r = (r * 16807) % 2147483647; return r / 2147483647; };
  const M = mountMatrix(mount);
  const tr = new MotionTracker();
  tr.start(0);
  let v = 0;
  const ticks = [];
  for (let t = 0; t <= ms; t += 20) {
    const p = plan(t);
    v = Math.max(0, v + (p.fwd || 0) * 0.02 * 3.6);
    const car = { ...p, lat: (v / 3.6) * ((p.yawDps || 0) * Math.PI / 180) };
    let smp = fakeSample(t, car, M, { accBias: [0.08, -0.05, 0.03], gyroBias: [0.5, -0.3, 0.2], noise: 0.2, random });
    if (extra) smp = extra(t, smp, M) || smp;
    tr.pushSample(smp);
    if (t % 200 === 0) tr.pushObd({ t, pid: '0D', value: Math.round(v) });
    if (t % 250 === 0) ticks.push({ t, v, ...tr.tick(t) });
  }
  return { tr, ticks, at: (t) => ticks.find((x) => x.t === t) };
}
const commute = (t) => {
  if (t < 4000) return {};                       // parked: zeroing
  if (t < 12000) return { fwd: 1.5 };            // 0.15 g pull-away
  if (t < 20000) return { yawDps: 15 };          // left bend ≈ 0.32 g
  if (t < 24000) return { gradePct: 8 };         // hill
  if (t < 26500) return { fwd: -4 };             // 0.41 g braking
  return {};
};

test('motion: zeroes while stopped, then learns forward from OBD speed (phone at any angle)', () => {
  const { tr, at } = motionDrive(commute);
  assert.equal(at(3000).status, 'learning', 'zeroed after 2 s stopped, forward not known yet');
  const a = at(11000);
  assert.equal(a.status, 'ready');
  assert.ok(Math.abs(a.fwdG - 0.153) < 0.02, `forward ${a.fwdG}`);
  assert.ok(Math.abs(a.latG) < 0.02, `no sideways while going straight: ${a.latG}`);
  assert.ok(Math.abs(a.gradePct) < 1, `flat road reads ~0 %: ${a.gradePct}`);
  assert.ok(Math.abs(a.yawDps) < 1, 'gyro drift removed');
  const brake = at(26000);
  assert.ok(Math.abs(brake.fwdG + 0.41) < 0.03, `braking ${brake.fwdG}`);
  assert.ok(tr.summary().phone_vs_obd_forward_mean_diff_g < 0.03);
});

test('motion: works for other phone mounts too (upright, flat, sideways)', () => {
  for (const mount of [{ yawDeg: 0, pitchDeg: 90, rollDeg: 0 }, { yawDeg: 180, pitchDeg: 0, rollDeg: 0 }, { yawDeg: -70, pitchDeg: 80, rollDeg: 90 }]) {
    const { at } = motionDrive(commute, { mount });
    assert.ok(Math.abs(at(11000).fwdG - 0.153) < 0.02, JSON.stringify(mount));
    assert.ok(Math.abs(at(18000).latG - 0.32) < 0.03, `left bend ${at(18000).latG} ${JSON.stringify(mount)}`);
  }
});

test('motion: bend is reported with the right side and matches speed × turn rate', () => {
  const { ticks, at, tr } = motionDrive(commute);
  const s = at(18000);
  assert.ok(s.latG > 0.29 && s.yawDps > 14, `left: lat ${s.latG}, yaw ${s.yawDps}`);
  assert.ok(Math.abs(s.latG - s.expectedLatG) < 0.03);
  assert.ok(at(23500).gradePct > 6, `hill ${at(23500).gradePct}`);
  const corners = ticks.flatMap((x) => x.events).filter((e) => e.kind === 'hard_corner');
  assert.equal(corners.length, 1, 'one alert per bend');
  assert.equal(corners[0].side, 'left');
  assert.equal(tr.summary().obd_hard_brakes_confirmed_by_phone, 1);
});

test('motion: bumps and potholes alone never raise an alert (phone and OBD must agree)', () => {
  const smooth = (t) => (t < 4000 ? {} : t < 14000 ? { fwd: 1.5 } : {});
  // 0.8 g jolts for 0.1 s every second, forward and sideways, with no matching speed change or turning
  const bumps = (t, smp, M) => {
    if (t < 15000 || t % 1000 >= 100) return null;
    const j = fakeSample(t, { fwd: 8, lat: -8 }, M);
    const z = fakeSample(t, {}, M);
    return { ...smp, acc: smp.acc.map((x, i) => x + j.acc[i] - z.acc[i]), accG: smp.accG.map((x, i) => x + j.accG[i] - z.accG[i]) };
  };
  const { ticks } = motionDrive(smooth, { ms: 30000, extra: bumps });
  assert.deepEqual(ticks.flatMap((x) => x.events), []);
});

test('motion: hard acceleration needs both phone and OBD; coach speaks it once, never doubles braking', () => {
  const launch = (t) => (t < 4000 ? {} : t < 6000 ? { fwd: 1.5 } : t < 6500 ? {} : t < 9500 ? { fwd: 3.9 } : {});
  const { ticks } = motionDrive(launch, { ms: 12000 });
  const evs = ticks.flatMap((x) => x.events);
  assert.deepEqual(evs.map((e) => e.kind), ['hard_accel']);
  const c = new DriveCoach({ mode: 'smooth' });
  assert.equal(c.motionTip(evs[0], 100000)?.text, 'Hard acceleration. Press the pedal more gently.');
  assert.equal(c.motionTip(evs[0], 101000), null, 'rate-limited');
  assert.equal(c.motionTip({ kind: 'hard_brake' }, 200000), null, 'braking stays with the OBD rule');
  assert.equal(new DriveCoach({ mode: 'fun' }).motionTip(evs[0], 1), null, 'no pedal nagging in Fun mode');
  assert.equal(new DriveCoach({ mode: 'fun' }).motionTip({ kind: 'hard_corner', side: 'left' }, 1)?.text, 'Hard cornering to the left. Slow down before the bend.');
  assert.equal(new DriveCoach({ mode: 'off' }).motionTip({ kind: 'hard_corner', side: 'left' }, 1), null);
});

test('motion: rows for the CSV and a smoothness score in the summary', () => {
  const calm = (t) => (t < 4000 ? {} : t < 12000 ? { fwd: 1.0 } : t < 20000 ? { yawDps: 3 } : {}); // 0.1 g pull-away
  const { at, tr } = motionDrive(calm, { ms: 25000 });
  const rows = at(15000).rows;
  assert.deepEqual(rows.map((x) => x.pid), ['GX', 'GY', 'YAW', 'GRADE', 'ROLL']);
  assert.ok(rows.every((x) => x.ecu === 'PHONE' && typeof x.value === 'number'));
  const sum = tr.summary();
  assert.equal(sum.status, 'ready');
  assert.ok(sum.smoothness_score_0_100 >= 85, `calm drive scores high: ${sum.smoothness_score_0_100}`);
  assert.ok(sum.sensor_rate_hz >= 45);
  const hard = motionDrive(commute).tr.summary().smoothness_score_0_100;
  assert.ok(hard < sum.smoothness_score_0_100);
});

test('motion: raw sensor log — 10 rows/s per sensor from the start, exact averages, calibration rows', () => {
  const { tr, ticks } = motionDrive(commute);
  const raw = ticks.flatMap((x) => x.raw);
  const by = (pid) => raw.filter((r) => r.pid === pid);
  // saved before the G-meter is ready (status 'waiting'/'learning' at the start)
  assert.ok(by('RAW_A').some((r) => r.t < 3000), 'raw rows before zeroing');
  // 30 s at 10 Hz ≈ 300 rows per sensor (the last unfinished 100 ms is still open)
  for (const pid of ['RAW_A', 'RAW_G', 'RAW_R']) assert.ok(Math.abs(by(pid).length - 300) <= 1, `${pid}: ${by(pid).length}`);
  assert.ok(raw.every((r) => r.ecu === 'PHONE' && r.mode === 'sensor' && typeof r.value === 'string'));
  assert.ok(by('RAW_A').every((r) => /^-?\d+(\.\d+)?\|-?\d+(\.\d+)?\|-?\d+(\.\d+)?$/.test(r.value)));
  // parked: acceleration including gravity averages to about 9.81 m/s²
  const g0 = by('RAW_G').find((r) => r.t >= 1000).value.split('|').map(Number);
  assert.ok(Math.abs(Math.hypot(...g0) - 9.81) < 0.2, `gravity ${Math.hypot(...g0)}`);
  // calibration rows: zeroed while parked, forward learned on the pull-away
  assert.ok(by('CAL_UP').length >= 1 && by('CAL_UP')[0].value.split('|').length === 9);
  const fwd = by('CAL_FWD');
  assert.equal(fwd.length, 1); assert.equal(fwd[0].value.split('|').length, 6);
  const s = tr.summary();
  assert.equal(s.raw_log.rows_per_sensor, by('RAW_A').length); assert.equal(s.forward_learned_times, 1);
  // switched off: nothing extra is saved
  const off = new MotionTracker({ rawEveryMs: 0 });
  off.start(0); off.pushSample(fakeSample(0, {}, mountMatrix({ yawDeg: 0, pitchDeg: 0, rollDeg: 0 })));
  assert.deepEqual(off.tick(500).raw, []); assert.equal(off.summary().raw_log, 'off');
});

test('motion: summary says "was ready" when forward is forgotten only at the last stop', () => {
  // drive, then stop and tilt the phone 30° (someone picks it up): forward is forgotten
  const tilt = (t, smp) => {
    if (t < 30000) return smp;
    const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6);
    const rot = (v) => [v[0], c * v[1] - s * v[2], s * v[1] + c * v[2]];
    return { ...smp, acc: rot(smp.acc), accG: rot(smp.accG), rot: rot(smp.rot) };
  };
  const plan = (t) => (t < 26500 ? commute(t) : t < 28500 ? { fwd: -4 } : {}); // brake to a full stop
  const { tr, ticks } = motionDrive(plan, { ms: 36000, extra: tilt });
  assert.match(tr.summary().status, /^was ready during the drive/);
  assert.ok(ticks.flatMap((x) => x.raw).some((r) => r.pid === 'CAL_FWD' && r.value === 'forgotten'));
});

test('motion: missing sensors switch only the motion feature off; nothing throws', () => {
  const tr = new MotionTracker();
  tr.start(0);
  tr.pushObd({ t: 1000, pid: '0D', value: 40 });
  assert.equal(tr.tick(1000).status, 'waiting');
  const s = tr.tick(4000);
  assert.equal(s.status, 'no-sensor');
  assert.deepEqual(s.rows, []);
  assert.equal(tr.summary().status, 'no sensor data');
  assert.equal(startPhoneSensors(() => {}, { win: undefined }).ok, false, 'Node / laptop without the API');
  assert.equal(startPhoneSensors(() => {}, { win: { addEventListener() {} } }).ok, false, 'browser without DeviceMotionEvent');
  // never stopped long enough to zero: values stay empty, no rows
  const moving = new MotionTracker(); moving.start(0);
  for (let t = 0; t < 5000; t += 20) moving.pushSample(fakeSample(t, { fwd: 1 }, mountMatrix()));
  moving.pushObd({ t: 4800, pid: '0D', value: 50 });
  const m = moving.tick(5000);
  assert.equal(m.status, 'calibrating');
  assert.deepEqual(m.rows, []);
});

test('motion: phone moved in the holder → zeroes again and relearns the forward direction', () => {
  // 0–43 km/h, brake to a full stop (~19.6 s), phone re-mounted at 20 s while stopped, then drive again
  const plan = (t) => (t < 4000 ? {} : t < 12000 ? { fwd: 1.5 } : t < 20000 ? { fwd: -1.6 } : t < 25000 ? {} : t < 33000 ? { fwd: 1.5 } : {});
  const M2 = mountMatrix({ yawDeg: 120, pitchDeg: 20, rollDeg: 30 });
  const { at } = motionDrive(plan, { ms: 34000, extra: (t) => (t >= 20000 ? fakeSample(t, { fwd: plan(t).fwd || 0 }, M2, { noise: 0.2 }) : null) });
  assert.equal(at(19000).status, 'ready');
  assert.equal(at(24000).status, 'learning', 'forgot the old direction after re-zeroing');
  assert.ok(Math.abs(at(32500).fwdG - 0.153) < 0.025, `relearned: ${at(32500).fwdG}`);
});

test('motion: demo fake sensors are consistent with the demo speed', () => {
  let kmh = 0;
  const src = new FakeMotionSource({ getSpeedKmh: () => kmh });
  const tr = new MotionTracker(); tr.start(0);
  for (let t = 0; t <= 20000; t += 33) {
    kmh = t < 3000 ? 0 : Math.min(60, (t - 3000) * 0.006);
    tr.pushSample(src.sampleAt(t));
    if (t % 198 === 0) tr.pushObd({ t, pid: '0D', value: Math.round(kmh) });
    if (t % 264 === 0) tr.tick(t);
  }
  assert.equal(tr.summary().status, 'ready');
});

// ------------------------------------------------------------ runner
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`  ✓ ${t.name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${t.name}\n      ${e.message.split('\n').join('\n      ')}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
process.exit(failed ? 1 : 0);
