// discovery.js — the "Discovery scan": find out everything the car supports. Read-only.
//
// Questions go to all modules at once (7DF). If a question fails with a bus error, it is
// asked to each module directly instead (see Elm327.queryAll) — needed on cars where one
// module disturbs the reply to "0100" (seen on the Ford Freestyle with the engine running).

import { decodeBitmap, isBitmapPid, hex2, pidName } from './pids.js';
import { decodeDtcMessage, decodeMode09Ascii, decodeReadiness } from './obd-parse.js';
import { rowsFromMessage, voltageRow } from './samples.js';
import { ALL_OBD_ECUS } from './elm327.js';

const sortNum = (a, b) => a - b;

/**
 * Read the mode 01 "supported PIDs" maps: 0100, 0120, ... while the "next range" bit is set.
 * Returns { supported: { ecu: [pids] }, problems: [] }.
 */
export async function readSupportMaps(elm, { log, onProgress = () => {}, shouldStop = () => false } = {}) {
  const supported = {};
  const problems = [];
  for (let base = 0x00; base <= 0xE0; base += 0x20) {
    if (shouldStop()) break;
    onProgress(`Checking supported PIDs ${hex2(base + 1)}-${hex2(base + 0x20)}…`);
    // Who to ask directly if asking everyone fails: for 0100 every possible module,
    // afterwards only the modules that said they support this range.
    const ecus = base === 0 ? ALL_OBD_ECUS : Object.keys(supported).filter((e) => supported[e].includes(base));
    let r;
    try {
      r = await elm.queryAll('01' + hex2(base), { ecus, timeout: base === 0 ? 20000 : 5000 });
    } catch (e) {
      if (e.name === 'BlockedCommandError') throw e;
      problems.push(`01${hex2(base)}: ${e.message}`); log?.warn(e.message); break;
    }
    let next = false;
    for (const m of r.positive) {
      if (m.bytes.length < 6) continue;
      const pids = decodeBitmap(m.bytes.slice(2, 6), base);
      supported[m.ecu] = [...new Set([...(supported[m.ecu] || []), ...pids])].sort(sortNum);
      if (pids.includes(base + 0x20)) next = true;
    }
    if (base === 0 && !r.positive.length) {
      const msg = `Car did not answer 0100 (${r.status}). Is the ignition ON / engine running?`;
      problems.push(msg); log?.warn(msg);
    }
    if (base === 0 && r.direct && r.positive.length) {
      const msg = `0100 only worked when asking each module directly (${Object.keys(supported).join(', ')}).`;
      problems.push(msg); log?.info(msg);
    }
    if (!next) break;
  }
  return { supported, problems };
}

/** pid → list of ECUs that support it, e.g. { 12: ['7E8'], 13: ['7E8','7E9'] } */
export function ecusByPid(discovery) {
  const map = {};
  for (const [ecu, pids] of Object.entries(discovery?.supported?.['01'] || {})) {
    for (const p of pids) (map[p] ||= []).push(ecu);
  }
  return map;
}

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
    direct_addressing: [],             // questions that had to be asked to each module directly
    snapshot: [],
    problems: [],
  };
  const note = (msg) => { result.problems.push(msg); log?.warn(msg); };
  const knownEcus = () => {
    const list = Object.keys(result.supported['01']);
    return list.length ? list : ALL_OBD_ECUS;
  };
  const q = async (cmd, timeout = 5000, ecus = knownEcus()) => {
    try { return await elm.queryAll(cmd, { ecus, timeout }); } catch (e) {
      if (e.name === 'BlockedCommandError') throw e;
      note(`${cmd}: ${e.message}`); return null;
    }
  };
  const addSupported = (mode, ecu, pids) => {
    const set = new Set(result.supported[mode][ecu] || []);
    pids.forEach((p) => set.add(p));
    result.supported[mode][ecu] = [...set].sort(sortNum);
  };

  // 1) Mode 01 support maps.
  const maps = await readSupportMaps(elm, { log, onProgress, shouldStop });
  result.supported['01'] = maps.supported;
  result.problems.push(...maps.problems);
  if (shouldStop()) return result;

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
  const byPid = ecusByPid(result);
  if (byPid[0x01]) {
    onProgress('Reading readiness monitors (0101)…');
    const r = await q('0101', 5000, byPid[0x01]);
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
  const pids = allSupportedPids(result);
  let i = 0;
  for (const pid of pids) {
    if (shouldStop()) break;
    i++;
    onProgress(`Reading PID ${hex2(pid)} (${i}/${pids.length}) – ${pidName('01', pid)}`);
    const r = await q('01' + hex2(pid), 4000, byPid[pid]);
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
  result.direct_addressing = [...elm.directOnly];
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
  const { supported } = await readSupportMaps(elm, opts);
  return { supported: { '01': supported, '09': {} } };
}
