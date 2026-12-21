// motion.js — phone motion sensors (G-meter, turn rate, road grade, body roll) checked against
// the car's own OBD speed. Opt-in. Pure logic plus a small browser hook, testable in Node.
// It never talks to the car: it only reads the phone's sensors and OBD rows the app already has.
//
// How it works:
//  1. Zeroing: whenever OBD speed is 0 for more than 2 s, the average sensor readings give
//     "down" (gravity), the accelerometer offset and the gyroscope drift.
//  2. Forward axis: while speeding up or braking, the phone's horizontal acceleration is
//     compared with the change in OBD speed (dv/dt). The direction that matches is "forward",
//     so the phone can sit at any angle in its holder.
//  3. Cross-checks: OBD dv/dt is the trusted forward value. Hard acceleration counts only when
//     phone and OBD agree; hard cornering counts only when sideways g matches speed × turn rate
//     (gyroscope). A pothole or bump alone never triggers an alert.
//
// Phone axes (W3C DeviceMotionEvent): x right, y up the screen, z out of the screen.
// rotationRate: alpha about z, beta about x, gamma about y, in degrees per second.

const G = 9.81;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const len = (a) => Math.sqrt(dot(a, a));
const unit = (a) => { const l = len(a); return l > 1e-9 ? mul(a, 1 / l) : null; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const r3 = (x) => Math.round(x * 1000) / 1000;
const DEG = 180 / Math.PI;

export const MOTION = {
  restMs: 2000,          // car stopped this long before zeroing
  restMinSamples: 20,
  lpTauS: 0.3,           // smoothing for the live G-meter
  tiltTauS: 1.0,         // smoothing for grade / roll
  learnMinG: 0.05,       // OBD dv/dt needed to learn the forward direction
  learnReady: 12,        // (m/s²)² of matched acceleration needed before "ready" (≈ 12 s of a 0.1 g pull-away)
  learnMinKmh: 3,        // learning works from walking pace (city pull-aways)
  moveAgainDeg: 10,      // phone moved in the holder: learn the forward direction again
  hardAccelG: 0.35,
  hardCornerG: 0.30,
  noSensorMs: 3000,      // no sensor events this long after start: no sensors on this device
  rawEveryMs: 100,       // raw sensor log: one averaged row per sensor every 100 ms (10 Hz); 0 = off
};

// Raw log rows (saved from the first sample, ready or not), so a drive can be re-analysed offline.
// Values are "x|y|z" in PHONE axes, averaged over each 100 ms.
const RAW_ROWS = [
  ['RAW_A', 'Phone raw: acceleration without gravity x|y|z (phone axes)', 'm/s²', 'acc'],
  ['RAW_G', 'Phone raw: acceleration including gravity x|y|z (phone axes)', 'm/s²', 'accG'],
  ['RAW_R', 'Phone raw: rotation rate about x|y|z (phone axes)', 'deg/s', 'rot'],
];
const vec = (a) => a.map((x) => Math.round(x * 1000) / 1000).join('|');

export class MotionTracker {
  constructor(opts = {}) {
    this.o = { ...MOTION, ...opts };
    this.startedAt = null;
    this.buf = [];               // sensor samples waiting for the next tick
    this.hist = [];              // recent { t, ah } horizontal accel (phone frame, m/s²)
    this.speeds = [];            // recent [t, km/h] from OBD
    this.stoppedSince = null;
    this.lastT = null;
    this.rest = null;            // accumulators while stopped
    this.cal = null;             // { up, accBias, gyroBias }
    this.calibrations = 0;
    this.S = [0, 0, 0]; this.W = 0;
    this.fwd = null; this.left = null;
    this.lpA = [0, 0, 0]; this.lpU = null; this.lpYaw = 0;
    this.samples = 0; this.firstSampleT = null; this.lastSampleT = null;
    this.held = {}; this.active = {};
    this.rawBin = null;          // { bin, n, t, acc, accG, rot } being averaged
    this.rawOut = [];            // raw + calibration rows waiting for the next tick
    this.rawRows = 0;
    this.stats = {
      sumSq: 0, n: 0, maxAccel: 0, maxBrake: 0, maxLeft: 0, maxRight: 0, maxYaw: 0,
      hardAccel: 0, hardCorner: 0, obdBrakes: 0, obdBrakesConfirmed: 0, diffSum: 0, diffN: 0,
    };
  }

  start(now) { this.startedAt = now; }

  /** Called for every sensor event: only buffers (no work here, so the OBD loop is never slowed). */
  pushSample(s) {
    this.buf.push(s);
    if (this.buf.length > 3000) this.buf.shift();
  }

  /** Feed the OBD rows the recorder produces; only vehicle speed (01 0D) is used. */
  pushObd(row) {
    if (row.pid !== '0D' || typeof row.value !== 'number' || !Number.isFinite(row.value)) return;
    this.speeds.push([row.t, row.value]);
    while (this.speeds.length && row.t - this.speeds[0][0] > 4000) this.speeds.shift();
    if (row.value === 0) this.stoppedSince ??= row.t;
    else this.stoppedSince = null;
  }

  _speed(now) {
    const s = this.speeds[this.speeds.length - 1];
    return s && now - s[0] <= 3000 ? s[1] : null;
  }

  /** OBD acceleration in g over the last ~1 s, with the time window it covers. */
  _obd(now) {
    const h = this.speeds;
    if (h.length < 2) return null;
    const [t1, v1] = h[h.length - 1];
    if (now - t1 > 3000) return null;
    let start = null;
    for (const p of h) if (t1 - p[0] >= 900) start = p;
    if (!start) return null;
    const dt = (t1 - start[0]) / 1000;
    return { g: ((v1 - start[1]) / 3.6) / dt / G, t0: start[0], t1 };
  }

  _status(now) {
    if (!this.samples) return this.startedAt != null && now - this.startedAt > this.o.noSensorMs ? 'no-sensor' : 'waiting';
    if (!this.cal) return 'calibrating';
    if (!this.fwd) return 'learning';
    return 'ready';
  }

  /** Process buffered samples. Returns the live state, alert events and rows to save. */
  tick(now) {
    const o = this.o;
    const speed = this._speed(now);
    const stopped = speed === 0 && this.stoppedSince != null && now - this.stoppedSince >= o.restMs;
    const moving = speed != null && speed > 10;
    if (!stopped) this.rest = null;

    for (const s of this.buf) {
      this.samples++;
      this.firstSampleT ??= s.t;
      this.lastSampleT = s.t;
      const dt = this.lastT == null ? 0.02 : clamp((s.t - this.lastT) / 1000, 0, 0.2);
      this.lastT = s.t;
      this._rawAdd(s);
      if (stopped) {
        this.rest ??= { n: 0, g: [0, 0, 0], a: [0, 0, 0], w: [0, 0, 0] };
        this.rest.n++;
        this.rest.g = add(this.rest.g, sub(s.accG, s.acc)); // gravity alone, same source as the live tilt
        this.rest.a = add(this.rest.a, s.acc);
        this.rest.w = add(this.rest.w, s.rot);
      }
      if (!this.cal) continue;
      const { up, accBias, gyroBias } = this.cal;
      const a = sub(s.acc, accBias);
      const ah = sub(a, mul(up, dot(a, up)));
      const k = dt / (o.lpTauS + dt);
      this.lpA = add(this.lpA, mul(sub(ah, this.lpA), k));
      const u = unit(sub(s.accG, s.acc));
      if (u) { const kt = dt / (o.tiltTauS + dt); this.lpU = this.lpU ? unit(add(this.lpU, mul(sub(u, this.lpU), kt))) : u; }
      const yaw = dot(sub(s.rot, gyroBias), up);
      this.lpYaw += (yaw - this.lpYaw) * k;
      this.hist.push({ t: s.t, ah });
      if (this.fwd && moving) {
        const f = dot(this.lpA, this.fwd) / G, l = dot(this.lpA, this.left) / G;
        const st = this.stats;
        st.sumSq += f * f + l * l; st.n++;
        st.maxAccel = Math.max(st.maxAccel, f); st.maxBrake = Math.max(st.maxBrake, -f);
        st.maxLeft = Math.max(st.maxLeft, l); st.maxRight = Math.max(st.maxRight, -l);
        st.maxYaw = Math.max(st.maxYaw, Math.abs(this.lpYaw));
      }
    }
    this.buf = [];
    while (this.hist.length && now - this.hist[0].t > 3000) this.hist.shift();

    // 1. Zeroing while stopped
    if (this.rest && this.rest.n >= o.restMinSamples) {
      const n = this.rest.n;
      const up = unit(mul(this.rest.g, 1 / n));
      if (up) {
        if (this.cal && Math.acos(clamp(dot(up, this.cal.up), -1, 1)) * DEG > o.moveAgainDeg) this._forgetForward();
        this.cal = { up, accBias: mul(this.rest.a, 1 / n), gyroBias: mul(this.rest.w, 1 / n) };
        this._calRow(now, 'CAL_UP', 'Motion: zeroed while stopped; up|accel offset|gyro offset (phone axes)',
          `${vec(up)}|${vec(this.cal.accBias)}|${vec(this.cal.gyroBias)}`, 'vectors');
        if (this.fwd) this._setForward(this.S);
        this.calibrations++;
        this.lpA = [0, 0, 0]; this.lpYaw = 0;
      }
      this.rest = null;
    }

    const out = { status: this._status(now), speed, events: [], rows: [], raw: this.rawOut };
    this.rawOut = [];
    if (!this.cal) return out;

    // 2. Learn the forward direction from OBD dv/dt
    const obd = this._obd(now);
    let avgAh = null;
    if (obd) {
      const win = this.hist.filter((h) => h.t >= obd.t0 && h.t <= obd.t1);
      if (win.length >= 5) avgAh = mul(win.reduce((acc, h) => add(acc, h.ah), [0, 0, 0]), 1 / win.length);
    }
    if (avgAh && speed != null && speed >= o.learnMinKmh && Math.abs(obd.g) >= o.learnMinG) {
      const aObd = obd.g * G;
      this.S = add(this.S, mul(avgAh, aObd));
      this.W += aObd * aObd;
      if (this.W >= o.learnReady) this._setForward(this.S);
    }
    out.status = this._status(now);
    if (!this.fwd) return out;

    // 3. Live values
    const fwdG = dot(this.lpA, this.fwd) / G;
    const latG = dot(this.lpA, this.left) / G;
    const yawDps = this.lpYaw;
    const u = this.lpU || this.cal.up;
    const pitch = Math.asin(clamp(dot(u, this.fwd), -1, 1));
    const gradePct = Math.tan(pitch) * 100;
    const rollDeg = Math.asin(clamp(dot(u, this.left), -1, 1)) * DEG; // + = left side higher (leaning right)
    const expectedLatG = speed != null ? (speed / 3.6) * (yawDps / DEG) / G : null;
    Object.assign(out, {
      fwdG: r3(fwdG), latG: r3(latG), yawDps: Math.round(yawDps * 10) / 10,
      gradePct: Math.round(gradePct * 10) / 10, rollDeg: Math.round(rollDeg * 10) / 10,
      expectedLatG: expectedLatG == null ? null : r3(expectedLatG),
      obdG: obd ? r3(obd.g) : null,
      peaks: {
        accel: r3(this.stats.maxAccel), brake: r3(this.stats.maxBrake),
        left: r3(this.stats.maxLeft), right: r3(this.stats.maxRight),
      },
    });

    // 4. Cross-checked events (edge-triggered: one per manoeuvre)
    const phoneFwd1s = avgAh ? dot(avgAh, this.fwd) / G : null;
    if (moving && obd && phoneFwd1s != null) {
      this.stats.diffSum += Math.abs(phoneFwd1s - obd.g); this.stats.diffN++;
    }
    const accelOk = moving && obd && phoneFwd1s != null
      && phoneFwd1s >= o.hardAccelG && obd.g >= o.hardAccelG - 0.05 && Math.abs(phoneFwd1s - obd.g) <= 0.15;
    const cornerOk = moving && expectedLatG != null && Math.abs(latG) >= o.hardCornerG
      && Math.abs(expectedLatG) >= o.hardCornerG - 0.05 && Math.sign(latG) === Math.sign(expectedLatG);
    const brakeObd = moving && obd && obd.g <= -0.35;
    if (this._edge('accel', accelOk)) { this.stats.hardAccel++; out.events.push({ kind: 'hard_accel', g: r3(phoneFwd1s) }); }
    if (this._edge('corner', cornerOk)) {
      this.stats.hardCorner++;
      out.events.push({ kind: 'hard_corner', side: latG > 0 ? 'left' : 'right', g: r3(Math.abs(latG)) });
    }
    if (this._edge('brake', brakeObd)) {
      this.stats.obdBrakes++;
      if (phoneFwd1s != null && phoneFwd1s <= -0.25) this.stats.obdBrakesConfirmed++;
    }

    const row = (pid, name, value, unit) => ({ t: now, ecu: 'PHONE', mode: 'sensor', pid, name, value, unit, raw: '' });
    out.rows = [
      row('GX', 'Phone: forward g (+ speeding up, - braking)', r3(fwdG), 'g'),
      row('GY', 'Phone: sideways g (+ left, - right)', r3(latG), 'g'),
      row('YAW', 'Phone: turn rate (+ left)', out.yawDps, 'deg/s'),
      row('GRADE', 'Phone: road grade vs last stop (+ uphill)', out.gradePct, '%'),
      row('ROLL', 'Phone: body roll (+ leaning right)', out.rollDeg, 'deg'),
    ];
    return out;
  }

  /** Condition must hold for 2 ticks (0.5 s); fires once, then waits until it clears. */
  _edge(id, cond) {
    if (!cond) { this.held[id] = 0; this.active[id] = false; return false; }
    this.held[id] = (this.held[id] || 0) + 1;
    if (this.held[id] >= 2 && !this.active[id]) { this.active[id] = true; return true; }
    return false;
  }

  _setForward(S) {
    const up = this.cal.up;
    const f = unit(sub(S, mul(up, dot(S, up))));
    if (!f) return;
    const first = !this.fwd;
    this.fwd = f;
    this.fwdLearns = (this.fwdLearns || 0) + (first ? 1 : 0);
    this.left = unit(cross(up, f));
    if (first) this._calRow(this.lastT ?? 0, 'CAL_FWD', 'Motion: forward direction learned; forward|left (phone axes)', `${vec(f)}|${vec(this.left)}`, 'vectors');
  }

  _forgetForward() {
    if (this.fwd) this._calRow(this.lastT ?? 0, 'CAL_FWD', 'Motion: forward direction forgotten (phone moved in holder)', 'forgotten', '');
    this.S = [0, 0, 0]; this.W = 0; this.fwd = null; this.left = null;
  }

  // ---------- raw log ----------
  _rawAdd(s) {
    const every = this.o.rawEveryMs;
    if (!every) return;
    const bin = Math.floor(s.t / every);
    if (this.rawBin && this.rawBin.bin !== bin) this._rawFlush();
    const b = (this.rawBin ??= { bin, n: 0, t: 0, acc: [0, 0, 0], accG: [0, 0, 0], rot: [0, 0, 0] });
    b.n++; b.t += s.t;
    b.acc = add(b.acc, s.acc); b.accG = add(b.accG, s.accG); b.rot = add(b.rot, s.rot);
  }

  _rawFlush() {
    const b = this.rawBin;
    this.rawBin = null;
    if (!b || !b.n) return;
    const t = Math.round(b.t / b.n);
    for (const [pid, name, unitTxt, key] of RAW_ROWS) {
      this.rawOut.push({ t, ecu: 'PHONE', mode: 'sensor', pid, name, value: vec(mul(b[key], 1 / b.n)), unit: unitTxt, raw: '' });
    }
    this.rawRows++;
  }

  _calRow(t, pid, name, value, unitTxt) {
    if (!this.o.rawEveryMs) return;
    this.rawOut.push({ t, ecu: 'PHONE', mode: 'sensor', pid, name, value, unit: unitTxt, raw: '' });
  }

  summary() {
    const st = this.stats;
    const rms = st.n ? Math.sqrt(st.sumSq / st.n) : null;
    const span = this.lastSampleT != null ? (this.lastSampleT - this.firstSampleT) / 1000 : 0;
    return {
      status: !this.samples ? 'no sensor data' : this.fwd ? 'ready'
        : this.fwdLearns ? 'was ready during the drive; forward direction forgotten at the end (phone moved at a stop)'
          : this.cal ? 'forward direction not learned (needs speeding up / braking)' : 'never stopped long enough to zero',
      forward_learned_times: this.fwdLearns || 0,
      raw_log: this.o.rawEveryMs ? {
        rows_per_sensor: this.rawRows,
        every_ms: this.o.rawEveryMs,
        pids: 'RAW_A = acceleration without gravity, RAW_G = with gravity (m/s²), RAW_R = rotation rate about x|y|z (deg/s); value "x|y|z" in phone axes (x right, y up the screen, z out of the screen), averaged over each interval. CAL_UP = zeroing (up|accel offset|gyro offset), CAL_FWD = forward|left learned, or "forgotten".',
      } : 'off',
      sensor_samples: this.samples,
      sensor_rate_hz: span > 0 ? Math.round(this.samples / span) : null,
      zeroings: this.calibrations,
      smoothness_score_0_100: rms == null ? null : clamp(Math.round(100 - ((rms - 0.05) / 0.15) * 100), 0, 100),
      smoothness_method: 'App scale (not a standard): RMS of phone horizontal g while moving above 10 km/h. 0.05 g RMS = 100, 0.20 g RMS = 0.',
      rms_g: rms == null ? null : r3(rms),
      peaks_g: { accel: r3(st.maxAccel), brake: r3(st.maxBrake), left: r3(st.maxLeft), right: r3(st.maxRight) },
      max_turn_rate_dps: Math.round(st.maxYaw * 10) / 10,
      hard_accel_events: st.hardAccel,
      hard_corner_events: st.hardCorner,
      obd_hard_brakes: st.obdBrakes,
      obd_hard_brakes_confirmed_by_phone: st.obdBrakesConfirmed,
      phone_vs_obd_forward_mean_diff_g: st.diffN ? r3(st.diffSum / st.diffN) : null,
    };
  }
}

/** Browser hook: real phone sensors through DeviceMotionEvent (~60 Hz in Chrome on Android). */
export function startPhoneSensors(onSample, { win = globalThis.window } = {}) {
  if (!win || typeof win.addEventListener !== 'function' || !('DeviceMotionEvent' in win)) {
    return { ok: false, reason: 'This browser has no motion sensor support', stop() {} };
  }
  const h = (e) => {
    const a = e.acceleration, g = e.accelerationIncludingGravity, r = e.rotationRate;
    if (!a || !g || a.x == null || g.x == null) return;
    onSample({ t: Date.now(), acc: [a.x, a.y, a.z], accG: [g.x, g.y, g.z], rot: r && r.alpha != null ? [r.beta, r.gamma, r.alpha] : [0, 0, 0] });
  };
  win.addEventListener('devicemotion', h);
  return { ok: true, stop: () => win.removeEventListener('devicemotion', h) };
}

// ---------- fake sensors (Demo car and tests) ----------

/** Rotation from car axes (x forward, y left, z up) to phone axes, from three mount angles. */
export function mountMatrix({ yawDeg = 0, pitchDeg = 0, rollDeg = 0 } = {}) {
  const [a, b, c] = [yawDeg, pitchDeg, rollDeg].map((d) => d / DEG);
  const Rz = [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
  const Rx = [[1, 0, 0], [0, Math.cos(b), -Math.sin(b)], [0, Math.sin(b), Math.cos(b)]];
  const Ry = [[Math.cos(c), 0, Math.sin(c)], [0, 1, 0], [-Math.sin(c), 0, Math.cos(c)]];
  const m = (A, B) => A.map((row) => [0, 1, 2].map((j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
  return m(m(Rz, Rx), Ry);
}
const apply = (M, v) => [dot(M[0], v), dot(M[1], v), dot(M[2], v)];

/** One phone sensor sample for a known car motion. car: { fwd, lat (m/s², + left), yawDps (+ left), gradePct, rollDeg }. */
export function fakeSample(t, car, M, { accBias = [0, 0, 0], gyroBias = [0, 0, 0], noise = 0, random = Math.random } = {}) {
  const th = Math.atan((car.gradePct || 0) / 100), ph = (car.rollDeg || 0) / DEG;
  const upCar = unit([Math.sin(th), Math.sin(ph), Math.cos(th) * Math.cos(ph)]);
  const aCar = [car.fwd || 0, car.lat || 0, 0];
  const n = () => [0, 0, 0].map(() => (random() - 0.5) * noise);
  const acc = add(add(apply(M, aCar), accBias), n());
  const accG = add(apply(M, add(aCar, mul(upCar, G))), add(accBias, n()));
  const rot = add(apply(M, [0, 0, car.yawDps || 0]), gyroBias);
  return { t, acc, accG, rot };
}

/** Demo car: invents phone sensor data from the demo's OBD speed, with gentle bends. */
export class FakeMotionSource {
  constructor({ getSpeedKmh, rateHz = 30, mount = { yawDeg: 25, pitchDeg: 70, rollDeg: 8 }, now = () => Date.now() }) {
    Object.assign(this, { getSpeedKmh, rateHz, now });
    this.M = mountMatrix(mount);
    this.v = null; this.a = 0; this.lastT = null; this.timer = null;
  }

  sampleAt(t) {
    const kmh = this.getSpeedKmh() ?? 0;
    const v = kmh / 3.6;
    if (this.lastT != null) {
      const dt = Math.max(0.001, (t - this.lastT) / 1000);
      const vPrev = this.v ?? v;
      this.v = vPrev + (v - vPrev) * Math.min(1, dt / 0.5);
      this.a += ((this.v - vPrev) / dt - this.a) * Math.min(1, dt / 0.5);
    } else this.v = v;
    this.lastT = t;
    const yawDps = kmh > 20 ? 12 * Math.sin((2 * Math.PI * t) / 20000) : 0;
    const lat = this.v * (yawDps / DEG);
    return fakeSample(t, { fwd: this.a, lat, yawDps, gradePct: 3 * Math.sin((2 * Math.PI * t) / 60000), rollDeg: 0 }, this.M,
      { accBias: [0.05, -0.03, 0.02], gyroBias: [0.4, -0.2, 0.3], noise: 0.15 });
  }

  start(onSample) {
    this.timer = setInterval(() => onSample(this.sampleAt(this.now())), 1000 / this.rateHz);
    return { ok: true, stop: () => clearInterval(this.timer) };
  }
}
