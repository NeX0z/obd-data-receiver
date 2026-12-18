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

  /** Send an OBD request and parse the reply into messages per ECU. */
  async query(cmd, opts) {
    const r = await this.send(cmd, opts);
    const messages = r.status === 'OK' ? parseObdLines(r.lines, { protocol: this.protocol, headers: this.headersOn }) : [];
    const { positive, negative } = matchResponses(messages, cmd);
    return { ...r, messages, positive, negative };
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

    // Trigger the automatic protocol search with a first real request (may take ~10 s).
    onStep('Searching for the car\'s protocol (0100)… this can take 10+ seconds');
    let carAnswered = false;
    try {
      const r = await this.query('0100', { timeout: 25000 });
      carAnswered = r.positive.length > 0;
      if (!carAnswered) this.log.warn(`0100 answer: ${r.status} ${r.errors.join(',')}`);
    } catch (e) { this.log.warn(`0100: ${e.message}`); }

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

export function parseVoltage(text) {
  const m = /([0-9]+(?:\.[0-9]+)?)\s*V/i.exec(text || '');
  return m ? parseFloat(m[1]) : null;
}
