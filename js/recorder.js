// recorder.js — the recording loop used during a drive.
// Each loop: read the fast group (speed, RPM, MAF, ...) then a few PIDs from the
// "full sweep" queue. A new full sweep (all supported PIDs + ATRV) starts every
// ~10 s, so fast values stay fast while everything else is still captured.

import { FAST_PIDS, hex2 } from './pids.js';
import { rowsFromMessage, voltageRow } from './samples.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Recorder {
  /**
   * @param {object} o
   * @param {Elm327} o.elm
   * @param {number[]} o.supportedPids   mode 01 PIDs the car supports (no bitmap PIDs)
   * @param {{add(rows:object[]):void}} o.sink  where sample rows go (IndexedDB writer, or an array in tests)
   */
  constructor({ elm, supportedPids, ecusByPid = {}, sink, log, onRows = () => {}, onStatus = () => {}, sweepIntervalMs = 10000, sweepPerLoop = 3, now = () => Date.now() }) {
    Object.assign(this, { elm, sink, log, onRows, onStatus, sweepIntervalMs, sweepPerLoop, now, ecusByPid });
    const supported = new Set(supportedPids);
    this.fast = FAST_PIDS.filter((p) => supported.has(p));
    this.slow = [...supported].filter((p) => !this.fast.includes(p));
    this.running = false;
    this.stats = { rows: 0, fastLoops: 0, sweeps: 0, errors: 0, startedAt: null, loopHz: 0 };
    this.latest = new Map(); // key -> row
  }

  start() {
    if (this.running) return this.loopPromise;
    this.running = true;
    this.stats.startedAt = this.now();
    this.log?.info(`Recording: fast group [${this.fast.map(hex2).join(' ')}], sweep of ${this.slow.length} other PIDs + ATRV every ${this.sweepIntervalMs / 1000} s`);
    this.loopPromise = this._loop();
    return this.loopPromise;
  }

  async stop() {
    this.running = false;
    await this.loopPromise;
  }

  async _loop() {
    let queue = [];
    let lastSweepStart = -Infinity;
    let rateWindow = { t: this.now(), loops: 0 };
    while (this.running) {
      if (!this.elm.connected || !this.elm.ready) {
        this.onStatus('Waiting for the adapter to reconnect…');
        await sleep(500);
        continue;
      }
      if (!queue.length && this.now() - lastSweepStart >= this.sweepIntervalMs) {
        queue = [...this.slow, 'ATRV'];
        lastSweepStart = this.now();
        this.stats.sweeps++;
      }
      for (const pid of this.fast) {
        if (!this.running) break;
        await this._read(pid);
      }
      for (let i = 0; i < this.sweepPerLoop && queue.length && this.running; i++) await this._read(queue.shift());
      if (!this.fast.length && !queue.length) await sleep(200);

      this.stats.fastLoops++;
      rateWindow.loops++;
      const dt = this.now() - rateWindow.t;
      if (dt >= 5000) { this.stats.loopHz = Math.round((rateWindow.loops / dt) * 10000) / 10; rateWindow = { t: this.now(), loops: 0 }; }
      this.onStatus('Recording');
    }
  }

  async _read(pid) {
    try {
      let rows;
      if (pid === 'ATRV') {
        const v = await this.elm.readVoltage();
        rows = [voltageRow(this.now(), v.value, v.raw)];
      } else {
        const r = await this.elm.queryAll('01' + hex2(pid), { ecus: this.ecusByPid[pid] || [], timeout: 3000 });
        const t = this.now();
        rows = r.positive.flatMap((m) => rowsFromMessage(t, '01', m));
        if (!rows.length) { this.stats.errors++; return; }
      }
      this.sink.add(rows);
      this.stats.rows += rows.length;
      for (const row of rows) this.latest.set(`${row.ecu}|${row.pid}|${row.name}`, row);
      this.onRows(rows);
    } catch (e) {
      this.stats.errors++;
      if (e.name === 'BlockedCommandError') throw e; // should never happen — fail loudly
      this.log?.debug(`Read ${typeof pid === 'number' ? hex2(pid) : pid} failed: ${e.message}`);
    }
  }
}
