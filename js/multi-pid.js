// multi-pid.js — asking for several mode 01 PIDs in one request (CAN only, max 6).
//
// A request like "010C0D10" gets ONE reply per ECU containing all values back to back:
//   41 0C 1A F8 0D 32 10 03 01
// To cut it into pieces we must know how many data bytes each PID has. Instead of trusting
// a table, we LEARN the lengths from this car's own single-PID replies, and we only accept
// a combined reply if it splits exactly (every PID byte known, no bytes left over).

import { hex2 } from './pids.js';

export const MAX_PIDS_PER_REQUEST = 6;

const key = (ecu, pid) => `${ecu}|${pid}`;

/** Remembers how many data bytes each (ECU, PID) answers with. */
export class PidLengths {
  constructor(entries = []) { this.map = new Map(entries); }
  get(ecu, pid) { return this.map.get(key(ecu, pid)); }
  has(ecu, pid) { return this.map.has(key(ecu, pid)); }
  /** Learn from a single-PID reply message: bytes = [0x41, pid, ...data]. */
  learn(msg) {
    if (msg.partial || msg.bytes[0] !== 0x41 || msg.bytes.length < 3) return;
    this.map.set(key(msg.ecu, msg.bytes[1]), msg.bytes.length - 2);
  }
  /** Seed from saved sample rows (e.g. the discovery snapshot), using their raw hex. */
  learnFromRows(rows = []) {
    for (const r of rows) {
      if (r.mode !== '01' || !/^41( [0-9A-F]{2})+$/.test(r.raw || '')) continue;
      const bytes = r.raw.split(' ').map((h) => parseInt(h, 16));
      this.learn({ ecu: r.ecu, bytes });
    }
    return this;
  }
  get size() { return this.map.size; }
}

/** e.g. [0x0C, 0x0D] → "010C0D" */
export const multiCommand = (pids) => '01' + pids.map(hex2).join('');

/** Split pids into requests of at most `max`. */
export function chunk(pids, max = MAX_PIDS_PER_REQUEST) {
  const out = [];
  for (let i = 0; i < pids.length; i += max) out.push(pids.slice(i, i + max));
  return out;
}

/**
 * Split one combined reply message into single-PID messages.
 * Returns null if anything doesn't add up exactly (then the caller falls back to single requests).
 */
export function splitMultiResponse(msg, lengths, requested) {
  const b = msg.bytes;
  if (msg.partial || b[0] !== 0x41) return null;
  const out = [];
  let i = 1;
  while (i < b.length) {
    const pid = b[i];
    const len = lengths.get(msg.ecu, pid);
    if (len === undefined || (requested && !requested.includes(pid)) || i + 1 + len > b.length) return null;
    out.push({ ecu: msg.ecu, can: msg.can, bytes: [0x41, pid, ...b.slice(i + 1, i + 1 + len)] });
    i += 1 + len;
  }
  return out.length ? out : null;
}
