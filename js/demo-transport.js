// demo-transport.js — a fake ELM327 + diesel car, for testing without a real vehicle.
// It behaves like the BLE transport (write / onData / connected) and answers in the
// same text format a real adapter uses: CAN 11-bit, headers on, spaces on, ISO-TP
// multi-frame replies, two ECUs (engine 7E8 + transmission 7E9), SEARCHING..., NO DATA,
// "?" for unknown commands, and a DPF regeneration where DPF temperature passes 500 °C.

import { assertAllowed } from './safety.js';
import { hex2 } from './pids.js';

const ENGINE_PIDS = [0x01, 0x04, 0x05, 0x0B, 0x0C, 0x0D, 0x0F, 0x10, 0x11, 0x1C, 0x1F, 0x21, 0x23, 0x2C, 0x30,
  0x31, 0x33, 0x42, 0x46, 0x49, 0x4D, 0x4E, 0x5C, 0x5E, 0x61, 0x62, 0x63, 0x70, 0x78, 0x7A, 0x7C, 0x7F, 0x83, 0x8B, 0xA6];
const TCM_PIDS = [0x01, 0x0D, 0x0F];
const ENGINE_09 = [0x02, 0x04, 0x0A];

// Drive profile: [seconds, km/h], repeats every 300 s.
const PROFILE = [[0, 0], [15, 0], [35, 60], [100, 75], [120, 30], [170, 45], [200, 90], [260, 85], [285, 0], [300, 0]];
const REGEN_START = 45;  // s after connect
const REGEN_LEN = 120;   // s
const REGEN_EVERY = 600; // s

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const b16 = (v) => { const x = clamp(Math.round(v), 0, 0xFFFF); return [x >> 8, x & 0xFF]; };
const b32 = (v) => { const x = clamp(Math.round(v), 0, 0xFFFFFFFF); return [(x >>> 24) & 0xFF, (x >> 16) & 0xFF, (x >> 8) & 0xFF, x & 0xFF]; };
const ascii = (s, len) => { const a = [...s].map((c) => c.charCodeAt(0)); while (a.length < len) a.push(0); return a.slice(0, len); };

function bitmap(pids, base) {
  const out = [0, 0, 0, 0];
  for (const p of pids) {
    if (p > base && p <= base + 0x20) { const i = p - base - 1; out[i >> 3] |= 0x80 >> (i & 7); }
  }
  if (pids.some((p) => p > base + 0x20)) out[3] |= 0x01; // "next range supported"
  return out;
}

export class DemoTransport {
  /**
   * fordQuirk: like the real 2020 Ford Freestyle with the engine running — asking ALL modules
   * "0100" fails (UNABLE TO CONNECT during the protocol search, CAN ERROR afterwards), while
   * asking each module directly (ATSH7E0 / ATSH7E1) works.
   */
  /**
   * multiPid: answer requests for several mode 01 PIDs at once (e.g. "010C0D10") in one reply,
   * like real CAN cars. false = an older car that only answers the FIRST PID of such a request.
   */
  constructor({ log, now = () => Date.now(), latencyMs = [25, 70], random = Math.random, noDataRate = 0.01, fordQuirk = false, multiPid = true } = {}) {
    this.fordQuirk = fordQuirk;
    this.multiPid = multiPid;
    this.kind = 'demo';
    this.log = log;
    this.now = now;
    this.latencyMs = latencyMs;
    this.random = random;
    this.noDataRate = noDataRate;
    this.connected = false;
    this._dataCb = () => {};
    this._disconnectCb = () => {};
    this.info = { device_name: 'Demo car (simulated diesel)', service: 'demo', notify_characteristic: 'demo', write_characteristic: 'demo', write_mode: 'demo', all_services: [] };
    this._reset();
  }

  _reset() { this.echo = true; this.headers = false; this.spaces = true; this.searched = false; this.inbuf = ''; this.target = '7DF'; }

  onData(cb) { this._dataCb = cb; }
  onDisconnect(cb) { this._disconnectCb = cb; }
  async connect() { this.connected = true; this.t0 = this.now(); this.log?.info('Demo car connected'); }
  async reconnect() { this.connected = true; }
  async disconnect() { this.connected = false; this._disconnectCb({ manual: true }); }

  async write(text) {
    assertAllowed(text);
    if (!this.connected) throw new Error('Not connected');
    this.inbuf += text;
    let i;
    while ((i = this.inbuf.indexOf('\r')) >= 0) {
      const cmd = this.inbuf.slice(0, i).trim().toUpperCase().replace(/\s/g, '');
      this.inbuf = this.inbuf.slice(i + 1);
      const reply = (this.echo ? cmd + '\r' : '') + this._handle(cmd) + '\r>';
      this._deliver(reply);
    }
  }

  // Send the reply in 20-byte pieces, like BLE notifications do.
  _deliver(text) {
    const [lo, hi] = this.latencyMs;
    const delay = lo + this.random() * (hi - lo);
    const pieces = text.match(/[\s\S]{1,20}/g) || [];
    setTimeout(() => { for (const p of pieces) this._dataCb(p); }, delay);
  }

  _handle(cmd) {
    if (cmd.startsWith('AT')) return this._at(cmd);
    if (this.fordQuirk && cmd === '0100' && this.target === '7DF') {
      return this.searched ? 'CAN ERROR' : 'SEARCHING...\rUNABLE TO CONNECT';
    }
    let out = this._obd(cmd);
    if (!this.searched) { this.searched = true; out = 'SEARCHING...\r' + out; }
    return out;
  }

  _at(cmd) {
    switch (cmd) {
      case 'ATZ': this._reset(); return '\rELM327 v1.5\r';
      case 'ATE0': this.echo = false; return 'OK';
      case 'ATE1': this.echo = true; return 'OK';
      case 'ATH1': this.headers = true; return 'OK';
      case 'ATH0': this.headers = false; return 'OK';
      case 'ATS1': this.spaces = true; return 'OK';
      case 'ATS0': this.spaces = false; return 'OK';
      case 'ATL0': case 'ATSP0': case 'ATAT1': case 'ATAT2': return 'OK';
      case 'ATDPN': return this.searched ? 'A6' : 'A0';
      case 'ATDP': return this.searched ? 'AUTO, ISO 15765-4 (CAN 11/500)' : 'AUTO';
      case 'ATRV': return `${this._state().battery.toFixed(1)}V`;
      case 'ATI': return 'ELM327 v1.5';
      case 'AT@1': return 'DEMO OBDII to RS232 Interpreter';
      default:
        if (/^ATSH7(DF|E[0-7])$/.test(cmd)) { this.target = cmd.slice(4); return 'OK'; }
        return /^ATST[0-9A-F]{2}$/.test(cmd) ? 'OK' : '?';
    }
  }

  _obd(cmd) {
    if (!/^[0-9A-F]+$/.test(cmd) || cmd.length % 2) return '?';
    if (this.random() < this.noDataRate) return 'NO DATA';
    const mode = cmd.slice(0, 2);
    const pid = cmd.length >= 4 ? parseInt(cmd.slice(2, 4), 16) : null;
    const lines = [];
    // Directly addressed (ATSH7E0 → only 7E8 answers, 7E1 → only 7E9); 7DF → everyone.
    const listening = (ecu) => this.target === '7DF' || ecu === '7E' + (parseInt(this.target[2], 16) + 8).toString(16).toUpperCase();
    const add = (ecu, payload) => { if (listening(ecu)) lines.push(...this._frames(ecu, payload)); };
    if (mode === '01' && cmd.length > 4) {
      // Several PIDs in one request: each ECU answers once with every PID it has, back to back.
      let pids = cmd.slice(2).match(/../g).map((h) => parseInt(h, 16));
      if (pids.length > 6) return '?';
      if (!this.multiPid) pids = pids.slice(0, 1);
      for (const [ecu, set] of [['7E8', ENGINE_PIDS], ['7E9', TCM_PIDS]]) {
        const payload = [0x41];
        for (const p of pids) {
          if (p % 0x20 !== 0 && set.includes(p)) payload.push(p, ...this._pidData(p, ecu));
        }
        if (payload.length > 1) add(ecu, payload);
      }
    } else if (mode === '01') {
      for (const [ecu, set] of [['7E8', ENGINE_PIDS], ['7E9', TCM_PIDS]]) {
        const data = pid % 0x20 === 0 ? this._supportBitmap(set, pid) : (set.includes(pid) ? this._pidData(pid, ecu) : null);
        if (data) add(ecu, [0x41, pid, ...data]);
      }
    } else if (mode === '09') {
      if (pid === 0x00) add('7E8', [0x49, 0x00, ...bitmap(ENGINE_09, 0)]);
      if (pid === 0x02) add('7E8', [0x49, 0x02, 0x01, ...ascii('DEMOVIN0000000001', 17)]);
      if (pid === 0x04) add('7E8', [0x49, 0x04, 0x01, ...ascii('DEMOCAL-15TDCI-01', 16)]);
      if (pid === 0x0A) add('7E8', [0x49, 0x0A, 0x01, ...ascii('ECM-EngineControl', 20)]);
    } else if (mode === '03') {
      add('7E8', [0x43, 0x01, 0x24, 0x63]);   // P2463 DPF soot accumulation
      add('7E9', [0x43, 0x00]);
    } else if (mode === '07') {
      add('7E8', [0x47, 0x01, 0x04, 0x01]);   // P0401 EGR flow insufficient
      add('7E9', [0x47, 0x00]);
    } else if (mode === '0A') {
      add('7E8', [0x4A, 0x01, 0x24, 0x63]);
    }
    return lines.length ? lines.join('\r') : 'NO DATA';
  }

  _supportBitmap(set, base) {
    if (base !== 0 && !set.some((p) => p > base)) return null; // ECU doesn't support this range
    return bitmap(set, base);
  }

  // ISO-TP framing: single frame, or first frame + consecutive frames. Pads to 8 bytes.
  _frames(ecu, payload) {
    const frames = [];
    if (payload.length <= 7) {
      frames.push([payload.length, ...payload]);
    } else {
      frames.push([0x10 | (payload.length >> 8), payload.length & 0xFF, ...payload.slice(0, 6)]);
      let seq = 1;
      for (let i = 6; i < payload.length; i += 7) { frames.push([0x20 | (seq & 0x0F), ...payload.slice(i, i + 7)]); seq++; }
    }
    const sep = this.spaces ? ' ' : '';
    return frames.map((f) => {
      while (f.length < 8) f.push(0x55);
      const body = (this.headers ? f : f.slice(1)).map(hex2).join(sep);
      return this.headers ? `${ecu}${sep}${body}` : body;
    });
  }

  // ---------- the simulated car ----------
  _state() {
    const s = (this.now() - (this.t0 ?? this.now())) / 1000;
    const c = s % 300;
    let speed = 0;
    for (let i = 1; i < PROFILE.length; i++) {
      const [t1, v1] = PROFILE[i - 1]; const [t2, v2] = PROFILE[i];
      if (c >= t1 && c <= t2) { speed = v1 + (v2 - v1) * (c - t1) / (t2 - t1); break; }
    }
    const speedAhead = (() => {
      const c2 = (c + 2) % 300; let v = 0;
      for (let i = 1; i < PROFILE.length; i++) {
        const [t1, v1] = PROFILE[i - 1]; const [t2, v2] = PROFILE[i];
        if (c2 >= t1 && c2 <= t2) { v = v1 + (v2 - v1) * (c2 - t1) / (t2 - t1); break; }
      }
      return v;
    })();
    const accel = (speedAhead - speed) / 2; // km/h per s
    const noise = (n) => (this.random() - 0.5) * n;
    speed = Math.max(0, speed + (speed > 1 ? noise(1.5) : 0));
    const ratios = [[15, 7], [30, 13], [45, 20], [65, 28], [85, 36], [999, 44]];
    const ratio = ratios.find(([max]) => speed < max)[1];
    const rpm = Math.max(820 + noise(20), speed * 1000 / ratio + noise(40));
    const load = clamp(18 + accel * 12 + speed * 0.2 + noise(3), 8, 98);
    const sr = s % REGEN_EVERY;
    const regen = sr >= REGEN_START && sr < REGEN_START + REGEN_LEN;
    const regenProgress = regen ? (sr - REGEN_START) / REGEN_LEN : 0;
    const ramp = regen ? Math.min(1, (sr - REGEN_START) / 30, (REGEN_START + REGEN_LEN - sr) / 15) : 0;
    const coolant = Math.min(90, 45 + s * 0.4) + noise(0.6);
    const boostKpa = clamp((load - 15) * 1.4, 0, 120);
    // Like the real Freestyle: during a cleaning, sensor 1 (before the catalyst) warms a little
    // while sensor 2 (after it) runs ~250 °C hotter, near 600 °C.
    const egt1 = 180 + load * 3 + rpm * 0.03 + ramp * 60 + noise(8);
    const egt2 = egt1 - 10 + ramp * 250 + noise(8);
    const dpfIn = 170 + load * 2.5 + ramp * 440 + noise(6);
    const dpfOut = dpfIn - 15 + ramp * 40 + noise(6);
    const soot = regen ? 2.6 - regenProgress * 1.9 : 0.7 + ((s % REGEN_EVERY) / REGEN_EVERY) * 1.9;
    const dpfDelta = soot * (0.4 + rpm / 3000) + noise(0.05);
    const fuel = 0.7 + load * rpm / 9000 + (regen ? 1.0 : 0) + noise(0.1);
    return {
      s, speed, rpm, load, regen, soot, coolant, boostKpa, egt1, egt2, dpfIn, dpfOut, dpfDelta, fuel,
      maf: rpm / 1000 * (7 + load * 0.3) + noise(0.5),
      map: 99 + boostKpa + noise(1),
      rail: 30000 + load * 1200 + rpm * 10,
      egr: regen ? 0 : clamp(45 - load * 0.6, 0, 45),
      pedal: clamp((load - 8) * 1.1, 0, 100),
      nox: 60 + load * 3 + noise(10),
      battery: 14.1 + noise(0.1),
    };
  }

  _pidData(pid, ecu) {
    const st = this._state();
    switch (pid) {
      case 0x01: return ecu === '7E8' ? [0x81, 0x0F, 0xEB, 0x42] : [0x00, 0x0F, 0x00, 0x00];
      case 0x04: return [Math.round(st.load * 2.55)];
      case 0x05: return [Math.round(st.coolant + 40)];
      case 0x0B: return [clamp(Math.round(st.map), 0, 255)];
      case 0x0C: return b16(st.rpm * 4);
      case 0x0D: return [Math.round(st.speed)];
      case 0x0F: return [35 + 40];
      case 0x10: return b16(st.maf * 100);
      case 0x11: return [Math.round(st.pedal * 2.55)];
      case 0x1C: return [32]; // IOBD II (Bharat Stage VI)
      case 0x1F: return b16(st.s + 120);
      case 0x21: return b16(0);
      case 0x23: return b16(st.rail / 10);
      case 0x2C: return [Math.round(st.egr * 2.55)];
      case 0x30: return [25];
      case 0x31: return b16(812 + st.s / 100);
      case 0x33: return [98];
      case 0x42: return b16(st.battery * 1000 - 50);
      case 0x46: return [30 + 40];
      case 0x49: return [Math.round(st.pedal * 2.55)];
      case 0x4D: return b16(st.s / 60);
      case 0x4E: return b16(1234 + st.s / 60);
      case 0x5C: return [Math.round(st.coolant + 3 + 40)];
      case 0x5E: return b16(st.fuel * 20);
      case 0x61: return [Math.round(st.load + 125)];
      case 0x62: return [Math.round(st.load * 0.95 + 125)];
      case 0x63: return b16(215);
      case 0x70: return [0x03, ...b16((st.map + 5) / 0.03125), ...b16(st.map / 0.03125), 0, 0, 0, 0, 0x00];
      case 0x78: return [0x03, ...b16((st.egt1 + 40) * 10), ...b16((st.egt2 + 40) * 10), 0, 0, 0, 0];
      case 0x7A: return [0x07, ...b16(st.dpfDelta * 100), ...b16((101 + st.dpfDelta) * 100), ...b16(101 * 100)];
      case 0x7C: return [0x03, ...b16((st.dpfIn + 40) * 10), ...b16((st.dpfOut + 40) * 10), 0, 0, 0, 0];
      case 0x7F: return [0x03, ...b32(523400 + st.s), ...b32(98000 + (st.speed < 1 ? st.s : 0)), ...b32(0)];
      case 0x83: return [0x01, ...b16(st.nox), 0, 0];
      case 0x8B: return [0x7F, st.regen ? 0x03 : 0x00, Math.round(clamp(st.soot / 2.6, 0, 1) * 255), ...b16(1205), ...b16(456)];
      case 0xA6: return b32((45678.9 + st.s * 0.02) * 10);
      default: return null;
    }
  }
}
