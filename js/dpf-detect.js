// dpf-detect.js — detects an active DPF cleaning (regeneration) from the recorded values.
//
// Why: the 2020 Ford Freestyle never sets the standard "regeneration active" flag (PID 8B
// stays 00 even while the cluster says "DPF cleaning"). Its exhaust temperatures show it
// clearly though: during a cleaning the engine burns extra fuel in the catalyst, so exhaust
// temperature SENSOR 2 (after the catalyst) runs 100–300 °C hotter than SENSOR 1, at about
// 570–630 °C even at light throttle (real drive, 20 Dec 2026). In normal driving the two
// sensors read about the same.
//
// A cleaning is reported when ANY of these holds for START_HOLD_MS:
//   1. EGT sensor 2 ≥ 450 °C and at least 100 °C hotter than EGT sensor 1   (Ford signature)
//   2. the car's own PID 8B "DPF regeneration active" flag = 1               (cars that report it)
//   3. DPF inlet temperature (PID 7C) ≥ 550 °C                               (generic sign)
// It ends when NONE of the looser "still on" conditions has held for END_HOLD_MS:
//   1. EGT2 ≥ 400 °C and ≥ 60 °C hotter than EGT1,  2. flag = 1,  3. DPF inlet ≥ 500 °C.
// This is an estimate made by the app, not a value reported by the car.
//
// Pure logic: no DOM, no Bluetooth. The live screen and the summary JSON use the same class.

export const START_HOLD_MS = 20_000;
export const END_HOLD_MS = 60_000;
// The Freestyle's ECU pauses a cleaning and restarts it (real drive 20 Dec 2026, driver S: cleaned
// ~1 min, paused ~2 min at 60–74 km/h, restarted). A restart within this gap counts as the SAME
// cleaning with a pause ('resumed'), not a new one.
export const MERGE_GAP_MS = 5 * 60_000;
// A Ford cleaning usually needs 10–20 min; one that stops sooner is reported as "probably paused".
export const SHORT_CLEANING_S = 5 * 60;
const STALE_MS = 15_000; // ignore a value older than this

const SIGNALS = {
  egt1: (r) => r.pid === '78' && /: Sensor 1$/.test(r.name),
  egt2: (r) => r.pid === '78' && /: Sensor 2$/.test(r.name),
  flag: (r) => r.pid === '8B' && /DPF regeneration active/.test(r.name),
  dpfIn: (r) => r.pid === '7C' && /Bank 1 inlet$/.test(r.name),
  speed: (r) => r.pid === '0D' && r.mode === '01',
};

export class DpfRegenDetector {
  constructor() {
    this.latest = {};        // signal → { v, t }
    this.active = false;
    this.events = [];        // finished and current events
    this._since = null;      // when the start (or end) condition began holding, and the odometer then
    this._lastSpeed = null;
    this.odoKm = 0;          // distance driven since recording start (from vehicle speed)
  }

  /** The event in progress, or null. */
  get current() { return this.active ? this.events[this.events.length - 1] : null; }

  /**
   * Feed one sample row ({ t, ecu, mode, pid, name, value }).
   * Returns 'started', 'resumed' (restarted within MERGE_GAP_MS of the last one) or 'ended'
   * when the state changes, otherwise null.
   */
  push(row) {
    if (row.mode !== '01' || typeof row.value !== 'number' || !Number.isFinite(row.value)) return null;
    const sig = Object.keys(SIGNALS).find((k) => SIGNALS[k](row));
    if (!sig) return null;
    if (sig === 'speed') { this._trackDistance(row); return null; }
    this.latest[sig] = { v: row.value, t: row.t };
    if (sig === 'egt1') return null; // EGT1 arrives just before EGT2 in the same reply; evaluate on EGT2
    return this._evaluate(row.t);
  }

  /** Call when the recording ends; marks an unfinished event. */
  finish(t) {
    const ev = this.current;
    if (ev) { ev.end_t = t; ev.still_active_at_end = true; this._closeEvent(ev, this.odoKm); }
    return this.events;
  }

  /** Distance covered by the cleaning in progress so far (km). */
  get currentDistanceKm() { const ev = this.current; return ev ? Math.max(0, this.odoKm - ev._startOdo) : 0; }

  // ---------- internals ----------
  _val(sig, t) {
    const x = this.latest[sig];
    return x && t - x.t <= STALE_MS ? x.v : null;
  }

  /** Which conditions hold right now. strict = start thresholds, loose = "still on" thresholds. */
  _reasons(t, strict) {
    const e1 = this._val('egt1', t), e2 = this._val('egt2', t), flag = this._val('flag', t), dpf = this._val('dpfIn', t);
    const out = [];
    if (e1 !== null && e2 !== null && e2 >= (strict ? 450 : 400) && e2 - e1 >= (strict ? 100 : 60)) out.push('exhaust_temperatures');
    if (flag === 1) out.push('car_regen_flag');
    if (dpf !== null && dpf >= (strict ? 550 : 500)) out.push('dpf_inlet_temperature');
    return out;
  }

  _evaluate(t) {
    if (!this.active) {
      const why = this._reasons(t, true);
      if (!why.length) { this._since = null; return null; }
      this._since ??= { t, odo: this.odoKm, why: new Set() };
      why.forEach((w) => this._since.why.add(w));
      if (t - this._since.t < START_HOLD_MS) return null;
      const prev = this.events[this.events.length - 1];
      if (prev && this._since.t - prev.end_t <= MERGE_GAP_MS) {
        // same cleaning, after a pause
        prev.pauses = (prev.pauses || 0) + 1;
        prev.paused_s = (prev.paused_s || 0) + Math.round((this._since.t - prev.end_t) / 1000);
        prev.end_t = null;
        prev.duration_s = undefined;
        prev._startOdo = prev._odo0;
        this._since.why.forEach((w) => { if (!prev.detected_by.includes(w)) prev.detected_by.push(w); });
        this.active = true;
        this._since = null;
        this._update(prev, t);
        return 'resumed';
      }
      this.active = true;
      this.events.push({ start_t: this._since.t, end_t: null, detected_by: [...this._since.why], max_egt2_c: null, max_dpf_inlet_c: null, distance_km: 0, still_active_at_end: false, _startOdo: this._since.odo });
      this._since = null;
      this._update(this.current, t);
      return 'started';
    }
    const ev = this.current;
    const why = this._reasons(t, false);
    if (why.length) {
      this._since = null;
      why.forEach((w) => { if (!ev.detected_by.includes(w)) ev.detected_by.push(w); });
      this._update(ev, t);
      return null;
    }
    this._since ??= { t, odo: this.odoKm };
    if (t - this._since.t < END_HOLD_MS) return null;
    ev.end_t = this._since.t; // it ended when the conditions first stopped holding
    const endOdo = this._since.odo;
    this._since = null;
    this._closeEvent(ev, endOdo);
    return 'ended';
  }

  _update(ev, t) {
    const e2 = this._val('egt2', t), dpf = this._val('dpfIn', t);
    if (e2 !== null) ev.max_egt2_c = Math.max(ev.max_egt2_c ?? e2, e2);
    if (dpf !== null) ev.max_dpf_inlet_c = Math.max(ev.max_dpf_inlet_c ?? dpf, dpf);
  }

  _closeEvent(ev, endOdo) {
    this.active = false;
    ev.duration_s = Math.round((ev.end_t - ev.start_t) / 1000);
    ev.distance_km = Math.round(Math.max(0, endOdo - ev._startOdo) * 100) / 100;
    Object.defineProperty(ev, '_odo0', { value: ev._startOdo, writable: true, configurable: true, enumerable: false }); // kept for a resume
    delete ev._startOdo;
    ev.avg_speed_kmh = ev.duration_s > 0 ? Math.round((ev.distance_km / (ev.duration_s / 3600)) * 10) / 10 : null;
  }

  _trackDistance(row) {
    const prev = this._lastSpeed;
    this._lastSpeed = { v: row.value, t: row.t };
    if (!prev) return;
    const dt = (row.t - prev.t) / 1000;
    if (dt > 0 && dt < 10) this.odoKm += ((row.value + prev.v) / 2) * dt / 3600; // skip gaps (e.g. reconnects)
  }
}

/** Run the detector over saved samples (any order) and return the events for the summary JSON. */
export function detectRegenEvents(samples, endT) {
  const d = new DpfRegenDetector();
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  for (const s of sorted) d.push(s);
  return d.finish(endT ?? sorted[sorted.length - 1]?.t ?? 0);
}
