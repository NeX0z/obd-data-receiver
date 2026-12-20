// recorder.js — the recording loop used during a drive.
// Each loop: read the fast group (speed, RPM, MAF, ...) then a few requests from the
// "full sweep" queue. A new full sweep (all supported PIDs + ATRV) starts every
// ~10 s, so fast values stay fast while everything else is still captured.
//
// Speed-up on CAN cars: up to 6 PIDs are asked for in ONE request (see multi-pid.js).
// PIDs are only grouped once their reply length is known from this car's own single
// replies. If a combined reply doesn't split cleanly, those PIDs are re-read one by one,
// and after repeated failures multi-PID is switched off for the rest of the recording.

import { FAST_PIDS, hex2 } from './pids.js';
import { rowsFromMessage, voltageRow } from './samples.js';
import { PidLengths, splitMultiResponse, multiCommand, chunk, MAX_PIDS_PER_REQUEST } from './multi-pid.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MULTI_FAILURES_BEFORE_OFF = 3;

export class Recorder {
  /**
   * @param {object} o
   * @param {Elm327} o.elm
   * @param {number[]} o.supportedPids   mode 01 PIDs the car supports (no bitmap PIDs)
   * @param {object} o.ecusByPid         pid → ECUs that support it
   * @param {PidLengths} [o.lengths]     known reply lengths (e.g. from the discovery snapshot)
   * @param {boolean} [o.multiPid=true]  allow grouping several PIDs per request (CAN only)
   * @param {{add(rows:object[]):void}} o.sink  where sample rows go (IndexedDB writer, or an array in tests)
   */
  constructor({ elm, supportedPids, ecusByPid = {}, lengths = new PidLengths(), multiPid = true, sink, log, onRows = () => {}, onStatus = () => {}, sweepIntervalMs = 10000, sweepPerLoop = 3, now = () => Date.now() }) {
    Object.assign(this, { elm, sink, log, onRows, onStatus, sweepIntervalMs, sweepPerLoop, now, ecusByPid, lengths });
    const supported = new Set(supportedPids);
    this.fast = FAST_PIDS.filter((p) => supported.has(p));
    this.slow = [...supported].filter((p) => !this.fast.includes(p));
    this.multiAllowed = multiPid;
    this.multiFailures = 0;
    this.running = false;
    this.stats = { rows: 0, fastLoops: 0, sweeps: 0, errors: 0, startedAt: null, loopHz: 0, sweepSeconds: null, multiRequests: 0, multiFallbacks: 0 };
    this.latest = new Map(); // key -> row
  }

  /** 'on', 'learning' (waiting for lengths), 'off (reason)' — shown in the summary. */
  get multiStatus() {
    if (!this.multiAllowed) return this.multiOffReason ? `off (${this.multiOffReason})` : 'off';
    if (!this.elm.protocol?.isCan) return 'off (not a CAN car)';
    return this.stats.multiRequests ? 'on' : 'learning';
  }

  start() {
    if (this.running) return this.loopPromise;
    this.running = true;
    this.stats.startedAt = this.now();
    this.log?.info(`Recording: fast group [${this.fast.map(hex2).join(' ')}], sweep of ${this.slow.length} other PIDs + ATRV every ${this.sweepIntervalMs / 1000} s. Multi-PID: ${this.multiAllowed ? `up to ${MAX_PIDS_PER_REQUEST} per request (${this.lengths.size} lengths known)` : 'off'}`);
    this.loopPromise = this._loop();
    return this.loopPromise;
  }

  async stop() {
    this.running = false;
    await this.loopPromise;
  }

  async _loop() {
    let queue = [];
    let sweepStart = -Infinity;
    let rateWindow = { t: this.now(), loops: 0 };
    while (this.running) {
      if (!this.elm.connected || !this.elm.ready) {
        this.onStatus('Waiting for the adapter to reconnect…');
        await sleep(500);
        continue;
      }
      if (!queue.length && this.now() - sweepStart >= this.sweepIntervalMs) {
        if (Number.isFinite(sweepStart)) this.stats.sweepSeconds = Math.round((this.now() - sweepStart) / 100) / 10;
        queue = [...this.slow, 'ATRV'];
        sweepStart = this.now();
        this.stats.sweeps++;
      }
      for (const group of this._groups(this.fast)) {
        if (!this.running) break;
        await this._readGroup(group);
      }
      for (let i = 0; i < this.sweepPerLoop && queue.length && this.running; i++) {
        await this._readGroup(this._takeFromQueue(queue));
      }
      if (!this.fast.length && !queue.length) await sleep(200);

      this.stats.fastLoops++;
      rateWindow.loops++;
      const dt = this.now() - rateWindow.t;
      if (dt >= 5000) { this.stats.loopHz = Math.round((rateWindow.loops / dt) * 10000) / 10; rateWindow = { t: this.now(), loops: 0 }; }
      this.onStatus('Recording');
    }
  }

  // ---------- grouping ----------
  _ecus(pid) { return this.ecusByPid[pid] || []; }

  /** Can this PID go into a combined request? Needs CAN and a known length for every ECU that answers it. */
  _groupable(pid) {
    if (!this.multiAllowed || !this.elm.protocol?.isCan) return false;
    const ecus = this._ecus(pid);
    return ecus.length > 0 && ecus.every((e) => this.lengths.has(e, pid));
  }

  /** Split a list of PIDs into requests: groupable PIDs in chunks of 6, the rest one by one. */
  _groups(pids) {
    const ok = pids.filter((p) => this._groupable(p));
    const single = pids.filter((p) => !this._groupable(p));
    return [...chunk(ok), ...single.map((p) => [p])];
  }

  /** Next request from the sweep queue: 'ATRV', or up to 6 groupable PIDs, or one PID. */
  _takeFromQueue(queue) {
    if (queue[0] === 'ATRV') return [queue.shift()];
    if (!this._groupable(queue[0])) return [queue.shift()];
    const group = [];
    for (let i = 0; i < queue.length && group.length < MAX_PIDS_PER_REQUEST;) {
      if (queue[i] !== 'ATRV' && this._groupable(queue[i])) group.push(queue.splice(i, 1)[0]);
      else i++;
    }
    return group;
  }

  // ---------- reading ----------
  async _readGroup(group) {
    if (group.length === 1) return this._readSingle(group[0]);
    const cmd = multiCommand(group);
    const ecus = [...new Set(group.flatMap((p) => this._ecus(p)))];
    let rows = [];
    let missing = group;
    try {
      const r = await this.elm.queryAll(cmd, { ecus, timeout: 3000 });
      const t = this.now();
      const got = new Set();
      let bad = false;
      for (const m of r.positive) {
        const parts = splitMultiResponse(m, this.lengths, group);
        if (!parts) { bad = true; continue; }
        for (const part of parts) {
          got.add(`${part.ecu}|${part.bytes[1]}`);
          rows.push(...rowsFromMessage(t, '01', part));
        }
      }
      missing = group.filter((p) => !this._ecus(p).every((e) => got.has(`${e}|${p}`)));
      this.stats.multiRequests++;
      if (bad || missing.length) this._multiFailed(`${cmd}: ${bad ? 'reply did not split cleanly' : `no value for ${missing.map(hex2).join(' ')}`}`);
      else this.multiFailures = 0;
    } catch (e) {
      if (e.name === 'BlockedCommandError') throw e;
      this._multiFailed(`${cmd}: ${e.message}`);
      missing = group;
      rows = [];
    }
    this._emit(rows);
    // Anything not delivered by the combined request is read one by one, so no data is lost.
    for (const p of missing) { if (this.running) await this._readSingle(p); }
  }

  _multiFailed(why) {
    this.stats.multiFallbacks++;
    this.multiFailures++;
    this.log?.debug(`Multi-PID fallback: ${why}`);
    if (this.multiFailures >= MULTI_FAILURES_BEFORE_OFF && this.multiAllowed) {
      this.multiAllowed = false;
      this.multiOffReason = 'car did not answer combined requests reliably';
      this.log?.warn('Multi-PID requests switched off for this recording (the car did not answer them reliably). Using one PID per request.');
    }
  }

  async _readSingle(pid) {
    try {
      let rows;
      if (pid === 'ATRV') {
        const v = await this.elm.readVoltage();
        rows = [voltageRow(this.now(), v.value, v.raw)];
      } else {
        const r = await this.elm.queryAll('01' + hex2(pid), { ecus: this._ecus(pid), timeout: 3000 });
        const t = this.now();
        for (const m of r.positive) this.lengths.learn(m);
        rows = r.positive.flatMap((m) => rowsFromMessage(t, '01', m));
        if (!rows.length) { this.stats.errors++; return; }
      }
      this._emit(rows);
    } catch (e) {
      this.stats.errors++;
      if (e.name === 'BlockedCommandError') throw e; // should never happen — fail loudly
      this.log?.debug(`Read ${typeof pid === 'number' ? hex2(pid) : pid} failed: ${e.message}`);
    }
  }

  _emit(rows) {
    if (!rows.length) return;
    this.sink.add(rows);
    this.stats.rows += rows.length;
    for (const row of rows) this.latest.set(`${row.ecu}|${row.pid}|${row.name}`, row);
    this.onRows(rows);
  }
}
