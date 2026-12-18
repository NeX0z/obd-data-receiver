// samples.js — converts a parsed OBD message into "sample rows" (one row per value).
// A sample row is the unit that gets stored in IndexedDB and exported to CSV:
// { t, ecu, mode, pid, name, value, unit, raw }

import { decodePid, hex2 } from './pids.js';
import { bytesToHex } from './obd-parse.js';

export function rowsFromMessage(t, mode, msg) {
  const pid = msg.bytes[1];
  const data = msg.bytes.slice(2);
  const raw = bytesToHex(msg.bytes);
  const dec = decodePid(mode, pid, data);
  const base = { t, ecu: msg.ecu, mode, pid: hex2(pid), raw };
  if (!dec.values.length) return [{ ...base, name: dec.name, value: '', unit: '' }];
  return dec.values.map((v) => ({
    ...base,
    name: v.label ? `${dec.name}: ${v.label}` : dec.name,
    value: v.value,
    unit: v.unit,
  }));
}

export function voltageRow(t, value, raw) {
  return { t, ecu: 'ADAPTER', mode: 'AT', pid: 'RV', name: 'Battery voltage (at OBD port)', value: value ?? '', unit: 'V', raw: raw ?? '' };
}
