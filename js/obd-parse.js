// obd-parse.js — turning raw ELM327 text into structured messages.
// Pure functions (no Bluetooth, no DOM) so they can be unit-tested in Node.

import { decodeDtcBytes, hex2, hasEngineMonitors } from './pids.js';
import { normalizeCommand } from './safety.js';

const ERROR_PATTERNS = [
  ['NO DATA', 'NO_DATA'],
  ['UNABLE TO CONNECT', 'UNABLE_TO_CONNECT'],
  ['STOPPED', 'STOPPED'],
  ['CAN ERROR', 'CAN_ERROR'],
  ['BUS BUSY', 'BUS_BUSY'],
  ['BUS ERROR', 'BUS_ERROR'],
  ['DATA ERROR', 'DATA_ERROR'],
  ['BUFFER FULL', 'BUFFER_FULL'],
  ['FB ERROR', 'FB_ERROR'],
  ['RX ERROR', 'RX_ERROR'],
  ['LV RESET', 'LV_RESET'],
  ['ACT ALERT', 'ACT_ALERT'],
];
const INTERNAL_ERROR = /^ERR\d+/; // e.g. "ERR94"

export const PROTOCOL_NAMES = {
  0: 'Automatic', 1: 'SAE J1850 PWM (41.6 kbaud)', 2: 'SAE J1850 VPW (10.4 kbaud)', 3: 'ISO 9141-2 (5 baud init)',
  4: 'ISO 14230-4 KWP (5 baud init)', 5: 'ISO 14230-4 KWP (fast init)', 6: 'ISO 15765-4 CAN (11 bit ID, 500 kbaud)',
  7: 'ISO 15765-4 CAN (29 bit ID, 500 kbaud)', 8: 'ISO 15765-4 CAN (11 bit ID, 250 kbaud)',
  9: 'ISO 15765-4 CAN (29 bit ID, 250 kbaud)', 10: 'SAE J1939 CAN', 11: 'USER1 CAN', 12: 'USER2 CAN',
};

/** "A6" → { auto: true, number: 6, name, isCan, is29bit } */
export function parseProtocol(text) {
  const s = String(text || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  if (!s) return null;
  const auto = s.length === 2 && s[0] === 'A';
  const number = parseInt(auto ? s[1] : s, 16);
  if (!Number.isFinite(number)) return null;
  return {
    auto, number, name: PROTOCOL_NAMES[number] ?? `Protocol ${number}`,
    isCan: number >= 6, is29bit: number === 7 || number === 9 || number === 10,
  };
}

/**
 * Clean a raw response (text before the ">" prompt).
 * Returns { lines, status, errors, notes }. `lines` contains only useful data lines.
 * status: 'OK' if there is data, otherwise the first error code (or 'EMPTY').
 */
export function cleanResponse(raw, sentCmd = '') {
  const sent = normalizeCommand(sentCmd);
  const notes = [];
  const errors = [];
  const lines = [];
  const rawLines = String(raw).replace(/\0/g, '').replace(/>/g, '').split(/[\r\n]+/);
  for (let line of rawLines) {
    line = line.trim().toUpperCase();
    if (!line) continue;
    if (sent && line.replace(/\s/g, '') === sent) { notes.push('echo'); continue; }
    if (line.startsWith('SEARCHING')) {
      notes.push('SEARCHING');
      line = line.replace(/^SEARCHING\.*\s*/, '');
      if (!line) continue;
    }
    if (line.startsWith('BUS INIT')) {
      notes.push(line);
      if (line.includes('ERROR')) { errors.push('BUS_INIT_ERROR'); continue; }
      line = line.replace(/^BUS INIT:?\s*\.*\s*(OK)?\s*/, '');
      if (!line) continue;
    }
    if (line === '?') { errors.push('UNKNOWN_COMMAND'); continue; }
    const err = ERROR_PATTERNS.find(([p]) => line.includes(p));
    if (err && !/^[0-9A-F ]+$/.test(line)) { errors.push(err[1]); continue; }
    if (INTERNAL_ERROR.test(line)) { errors.push('ELM_INTERNAL_ERROR'); continue; }
    lines.push(line);
  }
  const status = lines.length ? 'OK' : (errors[0] || 'EMPTY');
  return { lines, status, errors, notes };
}

const isHexToken = (t) => /^[0-9A-F]+$/.test(t);

/**
 * Parse cleaned OBD lines (headers ON, spaces ON) into messages.
 * Handles CAN 11-bit (7E8 ...), CAN 29-bit (18 DA F1 10 ...), ISO-TP multi-frame,
 * and legacy K-line / J1850 (3 header bytes + checksum).
 * Returns [{ ecu: '7E8', bytes: [0x41, 0x0C, ...], can: true, partial?: true }]
 */
export function parseObdLines(lines, { protocol = null, headers = true } = {}) {
  const frames = [];
  for (const line of lines) {
    const tokens = line.split(/\s+/).filter(Boolean);
    if (!tokens.length || !tokens.every(isHexToken)) continue;
    if (!headers) {
      frames.push({ kind: 'plain', ecu: 'ECU', data: tokens.map((t) => parseInt(t, 16)) });
      continue;
    }
    if (tokens[0].length === 3) {
      // CAN 11-bit: header is 3 hex digits
      frames.push({ kind: 'can', ecu: tokens[0], data: tokens.slice(1).map((t) => parseInt(t, 16)) });
      continue;
    }
    if (tokens.some((t) => t.length !== 2)) continue;
    const looks29 = protocol ? protocol.is29bit : (tokens[0] === '18' && (tokens[1] === 'DA' || tokens[1] === 'DB'));
    if (looks29 && tokens.length >= 5) {
      frames.push({ kind: 'can', ecu: tokens.slice(0, 4).join(''), data: tokens.slice(4).map((t) => parseInt(t, 16)) });
      continue;
    }
    if (tokens.length >= 5) {
      // Legacy: 3 header bytes, data, 1 checksum byte. ECU = full header (source address is the 3rd byte).
      frames.push({ kind: 'legacy', ecu: tokens.slice(0, 3).join(''), data: tokens.slice(3, -1).map((t) => parseInt(t, 16)) });
    }
  }

  const messages = [];
  const pending = new Map(); // ecu -> { len, bytes }
  for (const f of frames) {
    if (f.kind !== 'can') {
      messages.push({ ecu: f.ecu, bytes: f.data, can: false });
      continue;
    }
    const d = f.data;
    if (!d.length) continue;
    const type = d[0] >> 4;
    if (type === 0) {
      const len = d[0] & 0x0F;
      messages.push({ ecu: f.ecu, bytes: d.slice(1, 1 + len), can: true });
    } else if (type === 1) {
      const len = ((d[0] & 0x0F) << 8) | d[1];
      pending.set(f.ecu, { len, bytes: d.slice(2) });
    } else if (type === 2) {
      const p = pending.get(f.ecu);
      if (!p) continue;
      p.bytes.push(...d.slice(1));
      if (p.bytes.length >= p.len) {
        messages.push({ ecu: f.ecu, bytes: p.bytes.slice(0, p.len), can: true });
        pending.delete(f.ecu);
      }
    }
    // type 3 = flow control, ignored
  }
  for (const [ecu, p] of pending) messages.push({ ecu, bytes: p.bytes, can: true, partial: true });
  return messages;
}

/** Keep only positive responses to the request `cmd` (e.g. "010C" → 0x41 0x0C). Also reports negative responses. */
export function matchResponses(messages, cmd) {
  const c = normalizeCommand(cmd);
  const service = parseInt(c.slice(0, 2), 16);
  // Only a single-PID request can be matched on its PID byte; multi-PID replies are split later.
  const pid = c.length === 4 ? parseInt(c.slice(2, 4), 16) : null;
  const positive = [];
  const negative = [];
  for (const m of messages) {
    if (m.bytes[0] === 0x7F && m.bytes[1] === service) { negative.push({ ecu: m.ecu, nrc: m.bytes[2] }); continue; }
    if (m.bytes[0] !== service + 0x40) continue;
    if (pid !== null && m.bytes[1] !== pid) continue;
    positive.push(m);
  }
  return { positive, negative };
}

/** Decode DTCs from a mode 03 / 07 / 0A response message. CAN has a count byte, legacy does not. */
export function decodeDtcMessage(msg) {
  const payload = msg.can ? msg.bytes.slice(2) : msg.bytes.slice(1);
  const codes = [];
  for (let i = 0; i + 1 < payload.length; i += 2) {
    if (payload[i] === 0 && payload[i + 1] === 0) continue;
    codes.push(decodeDtcBytes(payload[i], payload[i + 1]));
  }
  return codes;
}

/** Decode ASCII mode 09 responses (VIN 0902, calibration ID 0904, ECU name 090A) per ECU. */
export function decodeMode09Ascii(messages) {
  const byEcu = {};
  for (const m of messages) (byEcu[m.ecu] ||= []).push(m);
  const out = {};
  for (const [ecu, msgs] of Object.entries(byEcu)) {
    let bytes;
    if (msgs[0].can) {
      bytes = msgs[0].bytes.slice(3); // 49 PID count ...
    } else {
      // legacy: one line per message, 3rd byte is the sequence number
      bytes = msgs.slice().sort((a, b) => a.bytes[2] - b.bytes[2]).flatMap((m) => m.bytes.slice(3));
    }
    const text = bytes.filter((b) => b >= 0x20 && b <= 0x7E).map((b) => String.fromCharCode(b)).join('').trim();
    if (text) out[ecu] = text;
  }
  return out;
}

const SPARK_MONITORS = ['Catalyst', 'Heated catalyst', 'Evaporative system', 'Secondary air system',
  'A/C refrigerant', 'Oxygen sensor', 'Oxygen sensor heater', 'EGR system'];
const DIESEL_MONITORS = ['NMHC catalyst', 'NOx/SCR aftertreatment', null, 'Boost pressure', null,
  'Exhaust gas sensor', 'PM filter (DPF)', 'EGR and/or VVT system'];

/** Decode PID 0101 bytes A B C D into plain English. */
export function decodeReadiness(d) {
  if (!d || d.length < 4) return null;
  const [A, B, C, D] = d;
  const diesel = !!(B & 0x08);
  const monitors = [];
  const add = (name, available, incomplete) => {
    if (!available) return;
    monitors.push({ name, status: incomplete ? 'NOT READY (incomplete)' : 'READY (complete)' });
  };
  add('Misfire', B & 0x01, B & 0x10);
  add('Fuel system', B & 0x02, B & 0x20);
  add('Comprehensive components', B & 0x04, B & 0x40);
  const names = diesel ? DIESEL_MONITORS : SPARK_MONITORS;
  names.forEach((name, i) => { if (name) add(name, C & (1 << i), D & (1 << i)); });
  const mil = !!(A & 0x80);
  const dtcCount = A & 0x7F;
  const notReady = monitors.filter((m) => m.status.startsWith('NOT')).map((m) => m.name);
  return {
    mil_on: mil,
    dtc_count: dtcCount,
    engine_type: !hasEngineMonitors(B, C) ? 'Not an engine module (no engine monitors)'
      : diesel ? 'Compression ignition (diesel)' : 'Spark ignition (petrol)',
    monitors,
    plain_english: `Check-engine light is ${mil ? 'ON' : 'OFF'}. ${dtcCount} confirmed fault code(s) reported. `
      + (notReady.length ? `Monitors not yet complete: ${notReady.join(', ')}.` : 'All supported monitors are complete.'),
    raw: [A, B, C, D].map(hex2).join(' '),
  };
}

export const bytesToHex = (bytes) => bytes.map(hex2).join(' ');
