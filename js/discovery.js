// discovery.js — the "Discovery scan": find out everything the car supports. Read-only.

import { decodeBitmap, isBitmapPid, hex2, pidName } from './pids.js';
import { decodeDtcMessage, decodeMode09Ascii, decodeReadiness } from './obd-parse.js';
import { rowsFromMessage, voltageRow } from './samples.js';

const sortNum = (a, b) => a - b;

/**
 * Run the discovery scan.
 * @returns result object (also stored and exported in the summary JSON)
 */
export async function runDiscovery(elm, { log, onProgress = () => {}, now = () => Date.now(), shouldStop = () => false } = {}) {
  const result = {
    started_at: now(),
    finished_at: null,
    protocol: elm.protocol,
    ecus: [],
    supported: { '01': {}, '09': {} }, // ecu -> [pid numbers]
    vin: null,
    vin_by_ecu: {},
    ecu_names: {},
    calibration_ids: {},
    readiness: {},
    dtcs: { stored: {}, pending: {}, permanent: {} },
    dtc_read_status: {},
    snapshot: [],
    problems: [],
  };
  const note = (msg) => { result.problems.push(msg); log?.warn(msg); };
  const q = async (cmd, timeout = 5000) => {
    try { return await elm.query(cmd, { timeout }); } catch (e) { note(`${cmd}: ${e.message}`); return null; }
  };
  const addSupported = (mode, ecu, pids) => {
    const set = new Set(result.supported[mode][ecu] || []);
    pids.forEach((p) => set.add(p));
    result.supported[mode][ecu] = [...set].sort(sortNum);
  };

  // 1) Mode 01 support maps: 0100, 0120, ... while the "next range" bit is set.
  for (let base = 0x00; base <= 0xE0; base += 0x20) {
    if (shouldStop()) return result;
    onProgress(`Checking supported PIDs ${hex2(base + 1)}-${hex2(base + 0x20)}…`);
    const r = await q('01' + hex2(base), base === 0 ? 20000 : 5000);
    if (!r) break;
    let next = false;
    for (const m of r.positive) {
      if (m.bytes.length < 6) continue;
      const pids = decodeBitmap(m.bytes.slice(2, 6), base);
      addSupported('01', m.ecu, pids);
      if (pids.includes(base + 0x20)) next = true;
    }
    if (!r.positive.length && base === 0) note(`Car did not answer 0100 (${r.status}). Is the ignition ON / engine running?`);
    if (!next) break;
  }

  // 2) Mode 09: vehicle information.
  onProgress('Reading vehicle information (mode 09)…');
  const r900 = await q('0900');
  for (const m of r900?.positive || []) if (m.bytes.length >= 6) addSupported('09', m.ecu, decodeBitmap(m.bytes.slice(2, 6), 0));
  const has09 = (pid) => Object.values(result.supported['09']).some((l) => l.includes(pid));
  const no09map = !r900?.positive.length;
  if (has09(0x02) || no09map) {
    const r = await q('0902', 8000);
    if (r?.positive.length) {
      result.vin_by_ecu = decodeMode09Ascii(r.positive);
      result.vin = Object.values(result.vin_by_ecu)[0] || null;
    }
  }
  if (has09(0x04)) {
    const r = await q('0904', 8000);
    if (r?.positive.length) result.calibration_ids = decodeMode09Ascii(r.positive);
  }
  if (has09(0x0A)) {
    const r = await q('090A', 8000);
    if (r?.positive.length) result.ecu_names = decodeMode09Ascii(r.positive);
  }

  // 3) Readiness (0101), decoded into plain English, per ECU.
  if (Object.values(result.supported['01']).some((l) => l.includes(0x01))) {
    onProgress('Reading readiness monitors (0101)…');
    const r = await q('0101');
    for (const m of r?.positive || []) result.readiness[m.ecu] = decodeReadiness(m.bytes.slice(2, 6));
  }

  // 4) Fault codes — READ ONLY (03 stored, 07 pending, 0A permanent). Never 04.
  for (const [cmd, key] of [['03', 'stored'], ['07', 'pending'], ['0A', 'permanent']]) {
    onProgress(`Reading ${key} fault codes (${cmd})…`);
    const r = await q(cmd, 6000);
    if (!r) continue;
    result.dtc_read_status[key] = r.positive.length ? 'OK' : r.status;
    for (const m of r.positive) {
      result.dtcs[key][m.ecu] = [...(result.dtcs[key][m.ecu] || []), ...decodeDtcMessage(m)];
    }
  }

  // 5) Read every supported PID once (raw + decoded).
  const all = new Set();
  for (const list of Object.values(result.supported['01'])) list.forEach((p) => { if (!isBitmapPid(p)) all.add(p); });
  const pids = [...all].sort(sortNum);
  let i = 0;
  for (const pid of pids) {
    if (shouldStop()) break;
    i++;
    onProgress(`Reading PID ${hex2(pid)} (${i}/${pids.length}) – ${pidName('01', pid)}`);
    const r = await q('01' + hex2(pid), 4000);
    if (!r) continue;
    if (!r.positive.length) {
      result.snapshot.push({ t: now(), ecu: '-', mode: '01', pid: hex2(pid), name: pidName('01', pid), value: '', unit: '', raw: r.status });
    }
    for (const m of r.positive) result.snapshot.push(...rowsFromMessage(now(), '01', m));
  }
  try {
    const v = await elm.readVoltage();
    result.snapshot.push(voltageRow(now(), v.value, v.raw));
  } catch (e) { note(`ATRV: ${e.message}`); }

  result.ecus = [...new Set([...Object.keys(result.supported['01']), ...Object.keys(result.supported['09'])])];
  result.protocol = elm.protocol;
  result.finished_at = now();
  onProgress(`Done: ${pids.length} PIDs across ${result.ecus.length} ECU(s).`);
  return result;
}

/** Union of supported mode 01 PIDs across all ECUs (excluding the bitmap PIDs). */
export function allSupportedPids(discovery) {
  const s = new Set();
  for (const list of Object.values(discovery?.supported?.['01'] || {})) list.forEach((p) => { if (!isBitmapPid(p)) s.add(p); });
  return [...s].sort(sortNum);
}

/** Quick support-only scan used when recording starts before a full discovery. */
export async function quickSupportScan(elm, opts) {
  const result = { supported: { '01': {}, '09': {} } };
  for (let base = 0; base <= 0xE0; base += 0x20) {
    let r;
    try { r = await elm.query('01' + hex2(base), { timeout: base === 0 ? 20000 : 5000 }); } catch (e) { opts?.log?.warn(e.message); break; }
    let next = false;
    for (const m of r.positive) {
      if (m.bytes.length < 6) continue;
      const pids = decodeBitmap(m.bytes.slice(2, 6), base);
      result.supported['01'][m.ecu] = [...new Set([...(result.supported['01'][m.ecu] || []), ...pids])].sort(sortNum);
      if (pids.includes(base + 0x20)) next = true;
    }
    if (!next) break;
  }
  return result;
}
