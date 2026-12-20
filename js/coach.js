// coach.js — live gear and pedal tips for the Ford Freestyle 1.5 TDCi, from data the app
// already records (speed 0D, rpm 0C, load 04, coolant 05). Pure logic, no screen code,
// so it can be tested in Node. Tips are advice only: the app never controls the car.
//
// Where the numbers come from:
//  - Gear ratios (km/h per 1000 rpm) were measured from this car's own 20 Dec 2026 drive:
//    2nd 17.0, 3rd 27.7, 4th 37.6, 5th 47.7. 1st (9.5) is an estimate: it is used too briefly.
//  - Engine: 100 PS at 3750 rpm, 215 Nm from 1750 to 3000 rpm (published spec).
//  - Smooth band 1500–2300 rpm: Ford India's advice for this car's DPF cleaning.
//  - Lugging rule (load >= 85% below 1300 rpm) and hard braking (>= 0.35 g) match the
//    limits used to score the 20 Dec drive.

export const FREESTYLE = {
  gears: [
    { gear: 1, kmhPer1000: 9.5, estimated: true },
    { gear: 2, kmhPer1000: 17.0 },
    { gear: 3, kmhPer1000: 27.7 },
    { gear: 4, kmhPer1000: 37.6 },
    { gear: 5, kmhPer1000: 47.7 },
  ],
  torqueBand: [1750, 3000],
  peakPowerRpm: 3750,
  smoothBand: [1500, 2300],
  funShiftRpm: 3600,  // shift just before peak power, so the next gear lands in the torque band
  warmCoolantC: 75,   // Fun tips wait for a warm engine (oil warms later than coolant)
};

export const MODES = ['off', 'smooth', 'fun'];

/** Gear from speed and rpm, or null when it can't be told (stopped, clutch down, coasting in neutral). */
export function estimateGear(speedKmh, rpm, profile = FREESTYLE) {
  if (!(speedKmh >= 8) || !(rpm >= 700)) return null;
  const ratio = speedKmh * 1000 / rpm;
  let best = null;
  for (const g of profile.gears) {
    const err = Math.abs(ratio - g.kmhPer1000) / g.kmhPer1000;
    if (!best || err < best.err) best = { gear: g.gear, err };
  }
  return best.err <= 0.08 ? best.gear : null;
}

/** Engine rpm the car would have at this speed in another gear (null if no such gear). */
export function rpmInGear(speedKmh, gear, profile = FREESTYLE) {
  const g = profile.gears.find((x) => x.gear === gear);
  return g ? speedKmh * 1000 / g.kmhPer1000 : null;
}

/** Colour zone for the rpm bar. */
export function rpmZone(rpm, mode, coolant, profile = FREESTYLE) {
  if (!(rpm > 0)) return 'none';
  if (mode === 'fun') {
    const cold = !(coolant >= profile.warmCoolantC); // not read yet counts as cold
    const top = cold ? 2500 : profile.funShiftRpm;
    if (rpm >= top) return 'shift';
    if (rpm >= profile.torqueBand[0]) return cold ? 'ok' : 'power';
    return 'low';
  }
  if (rpm > 3000) return 'high';
  if (rpm >= profile.smoothBand[0] && rpm <= profile.smoothBand[1]) return 'ok';
  return rpm < profile.smoothBand[0] ? 'low' : 'high';
}

const TIP_TEXT = {
  lugging: (g) => `Engine is labouring. Shift down to ${g}.`,
  upshift: (g) => `Shift up to ${g} — smoother and saves fuel.`,
  hard_brake: () => 'Hard stop. Leave more gap and brake earlier.',
  dpf_low_rpm: (g) => `DPF cleaning: keep 1500 to 2300 rpm. Try gear ${g}.`,
  fun_cold: () => 'Engine still warming up. Fun tips start at 75 degrees coolant.',
  fun_shift_now: () => 'Shift now!',
  fun_drop: (g) => `Drop to ${g} — into the boost.`,
  hard_corner: (side) => `Hard cornering to the ${side}. Slow down before the bend.`,
  hard_accel: () => 'Hard acceleration. Press the pedal more gently.',
};

// How long a condition must hold before a tip, and the minimum gap before the same tip again.
const HOLD_MS = { lugging: 2000, upshift: 3000, dpf_low_rpm: 5000, fun_drop: 1500, fun_shift_now: 300 };
const REPEAT_MS = 20000;
const REPEAT_OVERRIDE_MS = {
  fun_shift_now: 4000, // one call per gear change in a hard run
  dpf_low_rpm: 90000,  // was 20 s: driver S heard it 9 times in 6 min on 20 Dec
};
const ANY_TIP_GAP_MS = 6000;
const STALE_MS = 3000;

export class DriveCoach {
  constructor({ mode = 'smooth', profile = FREESTYLE } = {}) {
    this.mode = MODES.includes(mode) ? mode : 'smooth';
    this.profile = profile;
    this.v = {};            // latest { value, t } for speed, rpm, load, coolant
    this.speedHist = [];    // recent [t, speed] for braking
    this.since = {};        // condition id -> time it started holding
    this.lastTipAt = {};    // tip id -> time last given
    this.lastAnyTip = -Infinity;
    this.counts = {};       // tip id -> number given (for the summary)
    this.dpfActive = false;
    this.coldTipGiven = false;
    this.modesUsed = new Set([this.mode]);
  }

  setMode(mode) { if (MODES.includes(mode)) { this.mode = mode; this.since = {}; this.modesUsed.add(mode); } }

  /** Feed recorded rows ({ t, pid, name, value }). */
  push(row) {
    const key = { '0D': 'speed', '0C': 'rpm', '04': 'load', '05': 'coolant' }[row.pid];
    if (!key || typeof row.value !== 'number' || !Number.isFinite(row.value)) return;
    this.v[key] = { value: row.value, t: row.t };
    if (key === 'speed') {
      this.speedHist.push([row.t, row.value]);
      while (this.speedHist.length && row.t - this.speedHist[0][0] > 3000) this.speedHist.shift();
    }
  }

  _val(key, now) { const x = this.v[key]; return x && now - x.t <= STALE_MS ? x.value : null; }

  /** Deceleration in g over the last ~1 s of speed readings (positive = slowing down). */
  _decelG(now) {
    const h = this.speedHist;
    if (h.length < 2) return 0;
    const [tEnd, vEnd] = h[h.length - 1];
    if (now - tEnd > STALE_MS) return 0;
    let start = null;
    for (const p of h) if (tEnd - p[0] >= 900) start = p;
    if (!start) return 0;
    const dt = (tEnd - start[0]) / 1000;
    return ((start[1] - vEnd) / 3.6) / dt / 9.81;
  }

  _held(id, cond, now) {
    if (!cond) { delete this.since[id]; return false; }
    this.since[id] ??= now;
    return now - this.since[id] >= (HOLD_MS[id] ?? 0);
  }

  _tip(id, now, arg, level = 'info') {
    if (now - (this.lastTipAt[id] ?? -Infinity) < (REPEAT_OVERRIDE_MS[id] ?? REPEAT_MS)) return null;
    if (level !== 'urgent' && now - this.lastAnyTip < ANY_TIP_GAP_MS) return null;
    this.lastTipAt[id] = now;
    this.lastAnyTip = now;
    this.counts[id] = (this.counts[id] ?? 0) + 1;
    return { id, text: TIP_TEXT[id](arg), level };
  }

  /** Current state for the screen, plus at most one new tip. */
  tick(now) {
    const speed = this._val('speed', now), rpm = this._val('rpm', now), load = this._val('load', now);
    const coolant = this.v.coolant?.value ?? null;
    const gear = speed != null && rpm != null ? estimateGear(speed, rpm, this.profile) : null;
    const out = { mode: this.mode, gear, speed, rpm, load, coolant, zone: rpmZone(rpm, this.mode, coolant, this.profile), tip: null };
    if (this.mode === 'off' || speed == null || rpm == null) return out;

    const p = this.profile;
    const moving = speed > 15;
    const top = p.gears.length;
    const tips = [];

    // Safety tip in both modes.
    if (this._decelG(now) >= 0.35) tips.push(['hard_brake', null, 'warn']);

    // A lower gear is only suggested if it lands below this rpm, and never 1st gear while
    // moving (it once said "Drop to 1" on 20 Dec; 1st is for pulling away only).
    const downOk = (limit) => gear >= 3 && rpmInGear(speed, gear - 1, p) <= limit;

    if (this.mode === 'smooth') {
      if (this._held('lugging', moving && downOk(3000) && rpm < 1300 && load >= 85, now)) tips.push(['lugging', gear - 1]);
      if (this._held('upshift', gear && gear < top && rpm > 2400 && load != null && load < 50 && (coolant ?? 99) >= 60, now)) tips.push(['upshift', gear + 1]);
      if (this._held('dpf_low_rpm', this.dpfActive && speed > 30 && gear >= 3 && downOk(p.smoothBand[1] + 200) && rpm < p.smoothBand[0], now)) tips.push(['dpf_low_rpm', gear - 1]);
    } else {
      const warm = coolant != null && coolant >= p.warmCoolantC;
      if (!warm) {
        if (!this.coldTipGiven && moving) { const t = this._tip('fun_cold', now); if (t) { this.coldTipGiven = true; out.tip = t; return out; } }
      } else {
        // On this diesel "calculated load" sits near 100% even when cruising, so "pushing" also
        // needs the car to be gaining speed (from the 0.2 s speed readings).
        const pushing = load != null && load >= 80 && -this._decelG(now) >= 0.05;
        if (this._held('fun_shift_now', load >= 80 && gear && gear < top && rpm >= p.funShiftRpm, now)) tips.push(['fun_shift_now', null, 'urgent']);
        if (this._held('fun_drop', pushing && moving && downOk(p.funShiftRpm - 400) && rpm < 1700, now)) tips.push(['fun_drop', gear - 1]);
      }
    }
    for (const [id, arg, level] of tips) { const t = this._tip(id, now, arg, level); if (t) { out.tip = t; break; } }
    return out;
  }

  /** A cross-checked event from the phone motion sensors (motion.js). Same rate limits as other tips.
   * Hard braking is NOT taken from here: the coach's own OBD rule already covers it (no double alerts). */
  motionTip(ev, now) {
    if (this.mode === 'off') return null;
    if (ev.kind === 'hard_corner') return this._tip('hard_corner', now, ev.side, 'warn');
    if (ev.kind === 'hard_accel' && this.mode === 'smooth') return this._tip('hard_accel', now, null, 'warn');
    return null;
  }

  /** For the summary file. */
  summary() { return { modes_used: [...this.modesUsed], tips_given: { ...this.counts } }; }
}
