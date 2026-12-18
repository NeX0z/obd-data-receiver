// elm327.js — talks to an ELM327 adapter over any "transport" (real Bluetooth or the demo car).
// A transport must provide: write(text) → Promise, onData(cb), connected (boolean).
//
// Rules followed here:
//  * one command at a time (a queue), each ending with "\r"
//  * wait for the ">" prompt, with a timeout
//  * every command is checked against the safety allowlist first

import { assertAllowed } from './safety.js';
import { cleanResponse, parseObdLines, matchResponses, parseProtocol } from './obd-parse.js';

export class TimeoutError extends Error {
  constructor(cmd, ms) { super(`Timeout after ${ms} ms waiting for reply to ${cmd}`); this.name = 'TimeoutError'; }
}
export class NotConnectedError extends Error {
  constructor() { super('Adapter is not connected'); this.name = 'NotConnectedError'; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Elm327 {
  constructor(transport, log) {
    this.transport = transport;
    this.log = log;
    this.buffer = '';
    this.waiter = null;
    this.queue = Promise.resolve();
    this.needsResync = false;
    this.ready = false;           // true once init() finished
    this.headersOn = false;
    this.protocol = null;         // from parseProtocol()
    this.header = '7DF';          // current request address (ATSH)
    this.directOnly = new Set();  // commands that must be sent to each module directly
    this.adapter = { ati: null, at1: null, atz: null };
    this.stats = { commands: 0, timeouts: 0, errors: 0, totalMs: 0 };
    transport.onData((text) => this._onData(text));
  }

  get connected() { return !!this.transport.connected; }

  _onData(text) {
    this.buffer += text;
    if (this.waiter && this.buffer.includes('>')) {
      const i = this.buffer.indexOf('>');
      const resp = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      this.waiter(resp);
    }
  }

  /** Queue a command. Resolves with { cmd, raw, lines, status, errors, notes, ms }. */
  send(cmd, { timeout = 4000 } = {}) {
    const p = this.queue.then(() => this._send(cmd, timeout));
    this.queue = p.catch(() => {});
    return p;
  }

  async _send(cmd, timeout) {
    const clean = assertAllowed(cmd); // throws BlockedCommandError for anything not read-only
    if (!this.connected) throw new NotConnectedError();
    if (this.needsResync) await this._resync();
    if (this.buffer.trim()) this.log.debug(`Discarded stray data: ${JSON.stringify(this.buffer)}`);
    this.buffer = '';

    const started = Date.now();
    this.stats.commands++;
    const raw = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.stats.timeouts++;
        this.needsResync = true;
        reject(new TimeoutError(clean, timeout));
      }, timeout);
      this.waiter = (resp) => { clearTimeout(timer); this.waiter = null; resolve(resp); };
      this.transport.write(clean + '\r').catch((err) => {
        clearTimeout(timer); this.waiter = null; reject(err);
      });
    });
    const ms = Date.now() - started;
    this.stats.totalMs += ms;
    const result = { cmd: clean, raw, ms, ...cleanResponse(raw, clean) };
    if (result.status !== 'OK') this.stats.errors++;
    this.log.debug(`${clean} → ${JSON.stringify(raw.trim())} [${result.status}, ${ms} ms]`);
    return result;
  }

  /** After a timeout the adapter may still answer late; wait for its ">" and throw that away. */
  async _resync() {
    this.needsResync = false;
    const until = Date.now() + 1500;
    while (Date.now() < until && !this.buffer.includes('>')) await sleep(50);
    if (this.buffer) this.log.debug(`Resync discarded: ${JSON.stringify(this.buffer)}`);
    this.buffer = '';
  }

  /** True once the adapter has found the car's protocol. */
  get protocolKnown() { return !!this.protocol && this.protocol.number !== 0; }

  /** Direct addressing (ATSH7E0 etc.) is only possible on 11-bit CAN. */
  get canAddressModules() { return this.protocolKnown && this.protocol.isCan && !this.protocol.is29bit; }

  /** Send an OBD request and parse the reply into messages per ECU. */
  async query(cmd, { timeout = 4000 } = {}) {
    // While the adapter is still searching for the protocol, a reply can take 10+ seconds.
    const searching = !this.protocolKnown;
    const r = await this.send(cmd, { timeout: searching ? Math.max(timeout, 25000) : timeout });
    const messages = r.status === 'OK' ? parseObdLines(r.lines, { protocol: this.protocol, headers: this.headersOn }) : [];
    const { positive, negative } = matchResponses(messages, cmd);
    if (searching && (r.status === 'OK' || r.status === 'NO_DATA')) await this.detectProtocol();
    return { ...r, messages, positive, negative };
  }

  async detectProtocol() {
    try {
      const dpn = await this.send('ATDPN', { timeout: 2000 });
      const p = parseProtocol(dpn.lines[0]);
      if (p && p.number !== 0) {
        this.protocol = p;
        this.log.info(`Protocol: ${p.name}`);
      }
    } catch (e) { this.log.warn(`ATDPN: ${e.message}`); }
    return this.protocol;
  }

  /** Which module receives the next request: '7DF' = all, '7E0'..'7E7' = one. */
  async setHeader(h) {
    if (this.header === h) return;
    const r = await this.send('ATSH' + h, { timeout: 2000 });
    if (r.status !== 'OK') throw new Error(`ATSH${h} failed: ${r.status}`);
    this.header = h;
  }

  /**
   * Ask a question to all modules (7DF). If that fails with a bus error (some cars, e.g.
   * the Ford Freestyle with the engine running, return CAN ERROR for 0100), ask each module
   * directly instead (7E0 → answers as 7E8, ...). Commands that needed this are remembered
   * and go straight to the modules next time.
   * @param {string[]} ecus  responding IDs to try, e.g. ['7E8','7E9']
   */
  async queryAll(cmd, { ecus = [], timeout = 4000 } = {}) {
    const targets = ecus.map(requestIdFor).filter(Boolean);
    if (!this.directOnly.has(cmd) || !targets.length || !this.canAddressModules) {
      let r;
      try {
        await this.setHeader('7DF');
        r = await this.query(cmd, { timeout });
      } catch (e) {
        if (e.name === 'BlockedCommandError' || e.name === 'NotConnectedError') throw e;
        r = { cmd, status: 'TIMEOUT', errors: [e.message], lines: [], messages: [], positive: [], negative: [] };
      }
      const failed = !r.positive.length && !['NO_DATA', 'OK'].includes(r.status);
      if (!failed || !targets.length || !this.canAddressModules) return r;
      this.log.warn(`${cmd} to all modules failed (${r.status}) — asking each module directly`);
      this.directOnly.add(cmd);
    }
    const positive = [];
    const negative = [];
    let last = null;
    for (const target of targets) {
      try {
        await this.setHeader(target);
        last = await this.query(cmd, { timeout });
        positive.push(...last.positive);
        negative.push(...last.negative);
      } catch (e) {
        if (e.name === 'BlockedCommandError' || e.name === 'NotConnectedError') throw e;
        this.log.debug(`${cmd} → ${target}: ${e.message}`);
      }
    }
    return { cmd, status: positive.length ? 'OK' : (last?.status ?? 'TIMEOUT'), errors: last?.errors ?? [], lines: [], messages: [], positive, negative, direct: true };
  }

  /** The init sequence. Returns adapter/protocol info. `onStep` is called with progress text. */
  async init({ onStep = () => {} } = {}) {
    this.ready = false;
    this.buffer = '';
    const step = async (cmd, timeout = 2000) => {
      onStep(`Sending ${cmd}…`);
      try { return await this.send(cmd, { timeout }); } catch (e) { this.log.warn(`${cmd}: ${e.message}`); return null; }
    };
    const atz = await step('ATZ', 4000);
    this.adapter.atz = atz?.lines.join(' ') || null;
    await sleep(300); // adapter restarts after ATZ
    for (const c of ['ATE0', 'ATL0', 'ATS1']) await step(c);
    const h = await step('ATH1');
    this.headersOn = !!h?.lines.some((l) => l.includes('OK'));
    if (!this.headersOn) this.log.warn('ATH1 not confirmed — ECU headers may be missing');
    await step('ATSP0');
    this.header = '7DF'; // ATZ resets the address to "all modules"
    this.protocol = null;

    // Trigger the automatic protocol search with a real request (may take ~10 s).
    // Some cars fail the search with 0100 (engine running), so other questions are tried too.
    let carAnswered = false;
    for (const cmd of ['0100', '0900', '0120', '010C']) {
      onStep(`Searching for the car's protocol (${cmd})… this can take 10+ seconds`);
      try {
        const r = await this.query(cmd, { timeout: 25000 });
        if (r.positive.length) carAnswered = true;
        else this.log.warn(`${cmd} during protocol search: ${r.status} ${r.errors.join(',')}`);
      } catch (e) { this.log.warn(`${cmd}: ${e.message}`); }
      if (this.protocolKnown) break;
    }

    const dpn = await step('ATDPN');
    this.protocol = parseProtocol(dpn?.lines[0]);
    const rv = await step('ATRV');
    const ati = await step('ATI');
    const at1 = await step('AT@1');
    this.adapter.ati = ati?.lines.join(' ') || null;
    this.adapter.at1 = at1?.lines.join(' ') || null;
    this.adapter.voltage = parseVoltage(rv?.lines[0]);
    this.ready = true;
    return { carAnswered, protocol: this.protocol, adapter: { ...this.adapter } };
  }

  async readVoltage() {
    const r = await this.send('ATRV', { timeout: 2000 });
    return { value: parseVoltage(r.lines[0]), raw: r.lines[0] || r.status };
  }

  get avgMs() { return this.stats.commands ? Math.round(this.stats.totalMs / this.stats.commands) : 0; }
}

/** Response ID → request ID on 11-bit CAN: 7E8 → 7E0, 7E9 → 7E1, ... (null if not an OBD module ID). */
export function requestIdFor(ecu) {
  const m = /^7E([89A-F])$/.exec(String(ecu).toUpperCase());
  return m ? '7E' + (parseInt(m[1], 16) - 8).toString(16).toUpperCase() : null;
}

/** All possible OBD module response IDs on 11-bit CAN. */
export const ALL_OBD_ECUS = ['7E8', '7E9', '7EA', '7EB', '7EC', '7ED', '7EE', '7EF'];

export function parseVoltage(text) {
  const m = /([0-9]+(?:\.[0-9]+)?)\s*V/i.exec(text || '');
  return m ? parseFloat(m[1]) : null;
}
