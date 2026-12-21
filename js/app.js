// app.js — wires the screen (buttons, tables) to the modules. No OBD logic lives here.

import { Logger } from './logger.js';
import { Elm327 } from './elm327.js';
import { BleTransport } from './ble-transport.js';
import { DemoTransport } from './demo-transport.js';
import { runDiscovery, quickSupportScan, allSupportedPids, ecusByPid } from './discovery.js';
import { Recorder } from './recorder.js';
import { PidLengths } from './multi-pid.js';
import { DpfRegenDetector, SHORT_CLEANING_S } from './dpf-detect.js';
import { Store, SampleWriter } from './storage.js';
import { buildCsv, buildSummary, fileNames } from './export.js';
import { shareFiles, downloadFiles } from './share.js';
import { CARS, DEFAULT_CAR } from './cars.js';
import { pidName, hex2 } from './pids.js';
import { DriveCoach, MODES as COACH_MODES } from './coach.js';
import { MotionTracker, startPhoneSensors, FakeMotionSource } from './motion.js';

export const APP_VERSION = '1.6.1';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const log = new Logger();
const state = {
  store: null,
  transport: null,
  elm: null,
  connection: null,
  discovery: null,
  recorder: null,
  writer: null,
  sessionId: null,
  wakeLock: null,
  uiTimer: null,
  busy: false,
  prepared: null, // { sessionId, files } ready-to-share export
  dpf: null,      // DpfRegenDetector while recording
  coach: null,    // DriveCoach while recording the Freestyle
  coachTimer: null, // runs coach + motion every 250 ms while recording
  coachTipAt: 0,
  motion: null,       // MotionTracker while recording with the motion switch on
  motionSource: null, // phone sensors (or fake ones for the Demo car)
};

// ---------- Phone motion sensors (opt-in; any failure turns only this feature off) ----------
const STATUS_TEXT = {
  waiting: 'Waiting for sensor data…',
  calibrating: 'Zeroing: needs the car stopped for 2 seconds.',
  learning: 'Learning which way the car points: speed up or brake gently once.',
  ready: 'Ready. Forward value is cross-checked with the car\'s own speed.',
};
const fmtG = (g) => (g == null ? '–' : `${g >= 0 ? '+' : ''}${g.toFixed(2)} g`);

function stopMotion(reason) {
  try { state.motionSource?.stop(); } catch { /* ignore */ }
  state.motionSource = null;
  if (reason) {
    log.warn(`Phone motion sensors off: ${reason}. OBD recording continues normally.`);
    $('motion').hidden = true;
  }
}

function motionTick() {
  const m = state.motion;
  if (!m || !state.motionSource) return;
  try {
    const now = Date.now();
    const s = m.tick(now);
    if (s.raw?.length) state.writer?.add(s.raw); // raw sensor log: saved even before the G-meter is ready
    if (s.status === 'no-sensor') { stopMotion('no motion sensor data on this device'); return; }
    $('m-status').textContent = STATUS_TEXT[s.status] ?? '';
    if (s.status !== 'ready') return;
    $('m-fwd').textContent = fmtG(s.fwdG);
    $('m-lat').textContent = s.latG == null ? '–' : `${Math.abs(s.latG).toFixed(2)} g ${s.latG >= 0 ? 'L' : 'R'}`;
    $('m-yaw').textContent = `${Math.abs(s.yawDps).toFixed(0)}°/s`;
    $('m-grade').textContent = `${s.gradePct >= 0 ? '+' : ''}${s.gradePct.toFixed(1)} %`;
    $('m-peaks').textContent = `accel ${s.peaks.accel.toFixed(2)} · brake ${s.peaks.brake.toFixed(2)} · L ${s.peaks.left.toFixed(2)} · R ${s.peaks.right.toFixed(2)} g`;
    // dot: braking moves it up, left turn moves it right (like the force you feel); outer ring = 0.5 g
    const px = (g) => Math.max(-70, Math.min(70, g * 140));
    const dot = $('gmeter-dot');
    dot.style.transform = `translate(${px(s.latG)}px, ${px(s.fwdG)}px)`;
    dot.classList.toggle('hot', Math.hypot(s.fwdG, s.latG) >= 0.3);
    if (s.rows.length) state.writer?.add(s.rows);
    for (const ev of s.events) {
      log.info(`Motion: ${ev.kind.replace('_', ' ')}${ev.side ? ` (${ev.side})` : ''} ${ev.g} g, confirmed by OBD speed${ev.kind === 'hard_corner' ? ' and turn rate' : ''}`);
      const tip = state.coach?.motionTip(ev, now);
      if (tip) showTip(tip);
    }
  } catch (e) {
    stopMotion(`error (${e.message})`);
    state.motion = null;
  }
}

function liveTick() {
  motionTick();
  coachTick();
}

// ---------- Driving coach (Freestyle only: gear ratios were measured on that car) ----------
const COACH_NOTES = {
  off: 'Coach is off. Choose Smooth or Fun before pressing Start (the mode is locked while recording).',
  smooth: 'Smooth: tips for fuel, DPF health and less engine strain. Tips are spoken so your eyes stay on the road.',
  fun: 'Fun: shift points for the strongest pull (torque 1750–3000 rpm, shift near 3600). Only on empty, safe roads and within speed limits. Waits until the coolant reaches 75 °C.',
};
const ZONE_TEXT = {
  smooth: { low: 'Below 1500 rpm', ok: 'Smooth band 1500–2300 rpm', high: 'Higher than needed', none: '' },
  fun: { low: 'Below the boost', ok: 'Warming up — keep under 2500 rpm', power: 'Power band', shift: 'SHIFT', none: '' },
};
const coachMode = () => $('coach-mode').value;

function refreshCoachPanel() {
  const show = car() === 'freestyle';
  $('coach').hidden = !show;
  $('coach-note').textContent = COACH_NOTES[coachMode()];
  if (!show || !state.coach) {
    $('coach-gear').textContent = '–';
    $('coach-rpm').textContent = '– rpm';
    $('coach-speed').textContent = '– km/h';
    $('coach-bar-fill').style.width = '0';
    $('coach-zone').textContent = '';
  }
}

function speak(text) {
  if (!$('coach-voice').checked || !('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-IN';
    u.rate = 1.05;
    speechSynthesis.speak(u);
  } catch { /* speech not available */ }
}

function coachTick() {
  const c = state.coach;
  if (!c) return;
  c.dpfActive = !!state.dpf?.active;
  const s = c.tick(Date.now());
  $('coach-gear').textContent = s.gear ?? '–'; // unknown: stopped, clutch pressed or between gears
  $('coach-rpm').textContent = s.rpm != null ? `${Math.round(s.rpm)} rpm` : '– rpm';
  $('coach-speed').textContent = s.speed != null ? `${s.speed} km/h` : '– km/h';
  const fill = $('coach-bar-fill');
  fill.style.width = s.rpm != null ? `${Math.min(100, (s.rpm / 4500) * 100)}%` : '0';
  fill.className = `coach-bar-fill z-${s.zone}`;
  $('coach-zone').textContent = s.mode === 'off' ? '' : (ZONE_TEXT[s.mode][s.zone] ?? '');
  const el = $('coach-tip');
  if (!el.hidden && Date.now() - state.coachTipAt > 10000) el.hidden = true; // old tips fade
  if (s.tip) showTip(s.tip);
}

function showTip(tip) {
  const el = $('coach-tip');
  state.coachTipAt = Date.now();
  el.hidden = false;
  el.className = `coach-tip ${tip.level}`;
  el.textContent = tip.text;
  speak(tip.text);
  log.info(`Coach: ${tip.text}`);
}

// ---------- DPF cleaning banner ----------
const minSince = (t) => Math.max(0, Math.round((Date.now() - t) / 60000));

function onDpfChange(change) {
  const ev = state.dpf.events[state.dpf.events.length - 1];
  if (change === 'started') {
    log.warn('DPF cleaning detected (app estimate from exhaust temperatures). Keep driving so it can finish.');
    try { navigator.vibrate?.([300, 150, 300]); } catch { /* not supported */ }
  } else if (change === 'resumed') {
    log.warn(`DPF cleaning restarted after a pause (pause ${pauseMin(ev)} min). Keep driving so it can finish.`);
  } else if (change === 'ended') {
    if (cleaningSeconds(ev) < SHORT_CLEANING_S) {
      log.warn(`DPF cleaning stopped after only ${Math.round(cleaningSeconds(ev) / 60)} min: probably paused, a full one usually takes 10–20 min. Keep driving if you can.`);
    } else {
      log.info(`DPF cleaning looks finished after ${Math.round(cleaningSeconds(ev) / 60)} min (${ev.distance_km} km).`);
    }
  }
  updateDpfBanner();
}

function updateDpfBanner() {
  const el = $('dpf-banner');
  const d = state.dpf;
  const ev = d?.events[d.events.length - 1];
  if (!ev) { el.hidden = true; return; }
  el.hidden = false;
  if (d.active) {
    el.className = 'dpf-banner';
    el.innerHTML = `<strong>DPF cleaning in progress · ${minSince(ev.start_t)} min · ${d.currentDistanceKm.toFixed(1)} km</strong>`
      + 'Keep driving steadily. Ford advises more than 60 km/h in 4th/5th gear (1500–2300 rpm). '
      + 'Switching the engine off now interrupts the cleaning.';
  } else if (cleaningSeconds(ev) < SHORT_CLEANING_S) {
    el.className = 'dpf-banner';
    el.innerHTML = `<strong>DPF cleaning paused?</strong>It stopped after only ${Math.round(cleaningSeconds(ev) / 60)} min; a full one usually takes 10–20 min. `
      + 'The car often restarts it: keep driving steadily if you can.';
  } else {
    el.className = 'dpf-banner done';
    el.innerHTML = `<strong>DPF cleaning finished</strong>Lasted about ${Math.round(cleaningSeconds(ev) / 60)} min over ${ev.distance_km} km${ev.pauses ? ` (with ${ev.pauses} pause${ev.pauses > 1 ? 's' : ''})` : ''}.`;
  }
}
const cleaningSeconds = (ev) => (ev.duration_s ?? 0) - (ev.paused_s ?? 0);
const pauseMin = (ev) => Math.max(1, Math.round((ev.paused_s ?? 0) / 60));

// ---------------------------------------------------------------- UI helpers
function setPill(kind, text) {
  const p = $('status-pill');
  p.className = `pill pill-${kind}`;
  p.textContent = text;
}

function refreshButtons() {
  const connected = !!state.elm?.ready && state.transport?.connected;
  const recording = !!state.recorder?.running;
  $('btn-connect').disabled = state.busy || recording;
  $('btn-demo').disabled = state.busy || recording;
  $('btn-disconnect').disabled = !state.transport || state.busy || recording;
  $('btn-discover').disabled = !connected || state.busy || recording;
  $('btn-start').disabled = !connected || state.busy || recording;
  $('btn-stop').disabled = !recording;
  $('btn-delete').disabled = recording;
  $('car-select').disabled = recording || state.busy;
  $('motion-on').disabled = recording;
  $('coach-mode').disabled = recording; // no fiddling with the phone while driving: choose before Start
}

function setBusy(b) { state.busy = b; refreshButtons(); }
const car = () => $('car-select').value;

// ---------------------------------------------------------------- log view
const logEl = $('log');
let logQueue = [];
log.onEntry((e) => {
  logQueue.push(e);
  if (logQueue.length === 1) requestAnimationFrame(flushLogView);
});
function flushLogView() {
  const frag = document.createDocumentFragment();
  for (const e of logQueue) {
    const div = document.createElement('div');
    div.className = `l-${e.level}`;
    div.textContent = `${new Date(e.t).toLocaleTimeString()} ${e.level.toUpperCase()} ${e.msg}`;
    frag.appendChild(div);
  }
  logQueue = [];
  logEl.appendChild(frag);
  while (logEl.childNodes.length > 400) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}

// ---------------------------------------------------------------- connect
async function connect(kind) {
  if (state.transport) await disconnect();
  const connectedAt = Date.now(); // tags every log line from here on, so other cars' lines stay out of the summary
  log.connection = connectedAt;
  setBusy(true);
  setPill('busy', 'Connecting…');
  $('connect-info').textContent = kind === 'demo' ? 'Starting demo car…' : 'Choose your scanner in the list (e.g. IOS-Vlink / Android-Vlink / OBDII)…';
  // The demo car copies the Ford Freestyle's 0100 quirk so the fallback is exercised too.
  const transport = kind === 'demo' ? new DemoTransport({ log, fordQuirk: true }) : new BleTransport(log);
  transport.onDisconnect(onTransportDisconnect);
  try {
    await transport.connect();
  } catch (e) {
    setBusy(false);
    setPill('off', 'Not connected');
    $('connect-info').textContent = e.name === 'NotFoundError' ? 'No device chosen.' : `Could not connect: ${e.message}`;
    log.warn(`Connect failed: ${e.name}: ${e.message}`);
    return;
  }
  state.transport = transport;
  state.elm = new Elm327(transport, log);
  state.discovery = null;
  $('discover-result').innerHTML = '';
  try {
    const info = await state.elm.init({ onStep: (t) => { $('connect-info').textContent = t; } });
    state.connection = {
      source: kind,
      connected_at: connectedAt,
      protocol: info.protocol,
      adapter: info.adapter,
      ble: kind === 'ble' ? { ...transport.info } : null,
    };
    renderConnectInfo(info);
    setPill('on', info.carAnswered ? 'Connected' : 'Adapter only');
    log.info(`Connected via ${kind}. Protocol: ${info.protocol?.name ?? 'unknown'}. Car answered: ${info.carAnswered}`);
  } catch (e) {
    log.error(`Init failed: ${e.message}`);
    $('connect-info').textContent = `Adapter did not respond properly: ${e.message}`;
    setPill('busy', 'Adapter error');
  }
  setBusy(false);
}

function renderConnectInfo(info) {
  const t = state.transport;
  const parts = [];
  parts.push(`Device: ${t.info.device_name}`);
  parts.push(`Adapter: ${info.adapter.ati ?? '?'}${info.adapter.at1 ? ` (${info.adapter.at1})` : ''}`);
  if (info.adapter.voltage != null) parts.push(`Battery: ${info.adapter.voltage} V`);
  parts.push(`Protocol: ${info.protocol ? `${info.protocol.name}${info.protocol.auto ? ' (auto)' : ''}` : 'not detected'}`);
  if (t.kind === 'ble') parts.push(`BLE: service ${t.info.service}, RX ${t.info.notify_characteristic}, TX ${t.info.write_characteristic}`);
  if (!info.carAnswered) parts.push('⚠ The car did not answer. Turn the ignition ON (or start the engine) and press Connect again.');
  $('connect-info').innerHTML = parts.map(esc).join('<br>');
}

async function disconnect() {
  const t = state.transport;
  state.transport = null;
  if (state.elm) state.elm.ready = false;
  state.elm = null;
  try { await t?.disconnect(); } catch { /* ignore */ }
  log.connection = null;
  setPill('off', 'Not connected');
  refreshButtons();
}

function onTransportDisconnect({ manual }) {
  if (state.elm) state.elm.ready = false;
  if (manual) return;
  if (state.recorder?.running) {
    autoReconnect();
  } else {
    setPill('off', 'Disconnected');
    $('connect-info').textContent = 'Bluetooth connection lost. Press "Connect scanner" again.';
    state.transport = null;
    state.elm = null;
    refreshButtons();
  }
}

async function autoReconnect() {
  for (let i = 1; i <= 15 && state.recorder?.running; i++) {
    setPill('busy', `Reconnecting ${i}/15…`);
    await sleep(2000);
    try {
      await state.transport.reconnect();
      await state.elm.init();
      log.info('Reconnected — recording continues in the same file');
      setPill('rec', 'Recording');
      return;
    } catch (e) {
      log.warn(`Reconnect ${i} failed: ${e.message}`);
    }
  }
  if (state.recorder?.running) {
    log.error('Could not reconnect. Stopping the recording (data so far is saved).');
    await stopRecording();
    setPill('off', 'Disconnected');
  }
}

// ---------------------------------------------------------------- discovery
async function doDiscovery() {
  setBusy(true);
  setPill('busy', 'Scanning…');
  $('discover-result').innerHTML = '';
  try {
    const result = await runDiscovery(state.elm, { log, onProgress: (t) => { $('discover-progress').textContent = t; } });
    state.discovery = result;
    const { snapshot, ...discoveryNoSnapshot } = result;
    const session = {
      type: 'discovery', car: car(), started_at: result.started_at, ended_at: result.finished_at,
      connection: state.connection, discovery: discoveryNoSnapshot, row_count: snapshot.length,
    };
    const id = await state.store.createSession(session);
    await state.store.addSamples(id, snapshot);
    renderDiscovery(result);
    await refreshSessions(id);
    log.info(`Discovery saved (session ${id}, ${snapshot.length} rows)`);
  } catch (e) {
    log.error(`Discovery failed: ${e.message}`);
    $('discover-progress').textContent = `Discovery failed: ${e.message}`;
  }
  setPill('on', 'Connected');
  setBusy(false);
}

function renderDiscovery(r) {
  const h = [];
  h.push('<dl class="kv">');
  h.push(`<dt>Protocol</dt><dd>${esc(r.protocol?.name ?? 'unknown')}</dd>`);
  h.push(`<dt>VIN</dt><dd class="code">${esc(r.vin ?? 'not reported')}</dd>`);
  for (const [ecu, name] of Object.entries(r.ecu_names)) h.push(`<dt>ECU ${esc(ecu)}</dt><dd>${esc(name)}</dd>`);
  h.push('</dl>');

  h.push('<h3>Supported PIDs</h3>');
  for (const [ecu, pids] of Object.entries(r.supported['01'])) {
    const list = pids.filter((p) => p % 0x20 !== 0);
    h.push(`<details><summary>ECU ${esc(ecu)}: ${list.length} PIDs</summary><ul>${list.map((p) => `<li><span class="code">${hex2(p)}</span> ${esc(pidName('01', p))}</li>`).join('')}</ul></details>`);
  }

  h.push('<h3>Readiness</h3>');
  const rd = Object.entries(r.readiness);
  if (!rd.length) h.push('<p class="muted">Not reported.</p>');
  for (const [ecu, x] of rd) {
    if (!x) continue;
    h.push(`<p><b>${esc(ecu)}:</b> ${esc(x.plain_english)}</p><ul>${x.monitors.map((m) => `<li>${esc(m.name)}: <span class="${m.status.startsWith('NOT') ? 'warn' : 'ok'}">${esc(m.status)}</span></li>`).join('')}</ul>`);
  }

  h.push('<h3>Fault codes (read only)</h3>');
  for (const key of ['stored', 'pending', 'permanent']) {
    const entries = Object.entries(r.dtcs[key]);
    const codes = entries.flatMap(([ecu, list]) => list.map((c) => `${c} (${ecu})`));
    const status = r.dtc_read_status?.[key];
    h.push(`<p><b>${key[0].toUpperCase() + key.slice(1)}:</b> ${codes.length ? `<span class="warn code">${esc(codes.join(', '))}</span>` : (status && status !== 'OK' ? `<span class="muted">${esc(status)}</span>` : 'none')}</p>`);
  }
  if (r.problems.length) h.push(`<h3>Notes</h3><ul>${r.problems.map((p) => `<li class="warn">${esc(p)}</li>`).join('')}</ul>`);
  $('discover-result').innerHTML = h.join('');
}

// ---------------------------------------------------------------- recording
async function startRecording() {
  setBusy(true);
  try {
    let disc = state.discovery;
    if (!disc) {
      $('record-status').textContent = 'No discovery yet — checking which PIDs the car supports…';
      disc = await quickSupportScan(state.elm, { log });
    }
    const pids = allSupportedPids(disc);
    if (!pids.length) {
      $('record-status').textContent = 'The car did not report any supported PIDs. Is the ignition ON?';
      setBusy(false);
      return;
    }
    const { snapshot, ...discoveryNoSnapshot } = disc;
    const session = {
      type: 'drive', car: car(), started_at: Date.now(), ended_at: null, row_count: 0,
      connection: state.connection, discovery: discoveryNoSnapshot,
      recording_settings: { full_sweep_interval_s: 10, sweep_pids_per_loop: 3 },
    };
    state.sessionId = await state.store.createSession(session);
    state.writer = new SampleWriter(state.store, state.sessionId, { log });
    state.dpf = new DpfRegenDetector();
    updateDpfBanner();
    state.coach = car() === 'freestyle' ? new DriveCoach({ mode: coachMode() }) : null;
    $('coach-tip').hidden = true;
    refreshCoachPanel();
    state.motion = null;
    if ($('motion-on').checked) {
      try {
        const m = new MotionTracker();
        const onSample = (smp) => m.pushSample(smp); // buffering only; processed on the 250 ms tick
        const src = state.connection?.source === 'demo'
          ? new FakeMotionSource({ getSpeedKmh: () => m._speed(Date.now()) }).start(onSample)
          : startPhoneSensors(onSample);
        if (src.ok) {
          m.start(Date.now());
          state.motion = m;
          state.motionSource = src;
          $('motion').hidden = false;
          $('m-status').textContent = STATUS_TEXT.waiting;
          log.info(`Phone motion sensors on${state.connection?.source === 'demo' ? ' (demo: simulated sensors)' : ''}`);
        } else {
          log.warn(`Phone motion sensors not available: ${src.reason}. OBD recording continues normally.`);
        }
      } catch (e) {
        log.warn(`Phone motion sensors could not start: ${e.message}. OBD recording continues normally.`);
      }
    }
    state.recorder = new Recorder({
      elm: state.elm, supportedPids: pids, ecusByPid: ecusByPid(disc), sink: state.writer, log,
      lengths: new PidLengths().learnFromRows(snapshot || []),
      onStatus: (s) => { $('record-status').textContent = s; },
      onRows: (rows) => {
        for (const r of rows) {
          const change = state.dpf.push(r);
          if (change) onDpfChange(change);
          state.coach?.push(r);
          state.motion?.pushObd(r);
        }
      },
    });
    state.recorder.start().catch((e) => log.error(`Recorder stopped: ${e.message}`));
    state.prepared = null;
    $('record-status').textContent = `Recording ${state.recorder.fast.length} fast PIDs + ${state.recorder.slow.length} others`;
    await acquireWakeLock();
    setPill('rec', 'Recording');
    state.uiTimer = setInterval(updateRecordingUi, 1000);
    if (state.coach || state.motion) state.coachTimer = setInterval(liveTick, 250);
    state.metaTimer = setInterval(() => {
      state.store.updateSession(state.sessionId, { row_count: state.writer.written, last_sample_at: Date.now() }).catch(() => {});
    }, 10000);
    log.info(`Recording started (session ${state.sessionId})`);
  } catch (e) {
    log.error(`Could not start recording: ${e.message}`);
  }
  setBusy(false);
}

async function stopRecording() {
  if (!state.recorder) return;
  setBusy(true);
  $('record-status').textContent = 'Stopping…';
  await state.recorder.stop();
  clearInterval(state.uiTimer);
  clearInterval(state.metaTimer);
  clearInterval(state.coachTimer);
  stopMotion();
  await state.writer.close();
  const rs = state.recorder.stats;
  await state.store.updateSession(state.sessionId, {
    ended_at: Date.now(), row_count: state.writer.written,
    recording_settings: {
      full_sweep_interval_s: 10, sweep_requests_per_loop: 3,
      multi_pid: state.recorder.multiStatus, multi_pid_requests: rs.multiRequests, multi_pid_fallbacks: rs.multiFallbacks,
      fast_loops_per_s: rs.loopHz, last_full_sweep_s: rs.sweepSeconds,
      coach: state.coach ? state.coach.summary() : null,
      motion: state.motion ? state.motion.summary() : null,
    },
  });
  state.coach = null;
  state.motion = null;
  refreshCoachPanel();
  updateRecordingUi();
  if (state.dpf?.active) {
    const ev = state.dpf.current;
    log.warn(`Recording stopped while a DPF cleaning was still running (${minSince(ev.start_t)} min so far). Switching the engine off now interrupts it.`);
    const el = $('dpf-banner');
    el.className = 'dpf-banner';
    el.innerHTML = `<strong>DPF cleaning was still running</strong>It had run ${minSince(ev.start_t)} min. If you can, keep driving until the cluster message goes off before switching the engine off.`;
  }
  log.info(`Recording stopped. ${state.writer.written} rows saved.`);
  $('record-status').textContent = `Saved ${state.writer.written.toLocaleString()} rows. Go to step 4 to share.`;
  const id = state.sessionId;
  state.recorder = null;
  state.writer = null;
  await releaseWakeLock();
  setPill(state.transport?.connected ? 'on' : 'off', state.transport?.connected ? 'Connected' : 'Not connected');
  await refreshSessions(id);
  setBusy(false);
}

function updateRecordingUi() {
  const r = state.recorder;
  if (!r) return;
  const secs = Math.floor((Date.now() - r.stats.startedAt) / 1000);
  $('stat-time').textContent = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
  $('stat-rows').textContent = r.stats.rows.toLocaleString();
  $('stat-hz').textContent = r.stats.loopHz || '–';
  if (state.dpf?.active) updateDpfBanner();
  const rows = [...r.latest.values()].sort((a, b) => a.pid.localeCompare(b.pid) || a.name.localeCompare(b.name));
  const now = Date.now();
  $('live-table').tBodies[0].innerHTML = rows.map((x) => {
    const stale = now - x.t > 15000 ? ' class="muted"' : '';
    return `<tr${stale}><td>${esc(x.name)} <span class="ecu">${esc(x.ecu)} · ${esc(x.pid)}</span></td><td class="num">${esc(x.value === '' ? x.raw : x.value)}</td><td>${esc(x.unit)}</td></tr>`;
  }).join('');
}

async function acquireWakeLock() {
  try {
    if (!('wakeLock' in navigator)) { log.warn('Screen Wake Lock not supported — keep the screen on manually.'); return; }
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => log.debug('Wake lock released'));
    log.info('Screen will stay on while recording');
  } catch (e) {
    log.warn(`Wake lock failed: ${e.message}`);
  }
}
async function releaseWakeLock() {
  try { await state.wakeLock?.release(); } catch { /* ignore */ }
  state.wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') state.writer?.flush();
  if (document.visibilityState === 'visible' && state.recorder?.running) acquireWakeLock();
});
window.addEventListener('pagehide', () => state.writer?.flush());

// ---------------------------------------------------------------- export
async function refreshSessions(selectId) {
  const sessions = await state.store.listSessions();
  const sel = $('session-select');
  sel.innerHTML = sessions.length ? '' : '<option value="">No saved recordings yet</option>';
  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    const when = new Date(s.started_at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    const unfinished = s.type === 'drive' && !s.ended_at && s.id !== state.sessionId ? ' (not stopped cleanly)' : '';
    opt.textContent = `${s.type === 'drive' ? 'Drive' : 'Discovery'} · ${CARS[s.car]?.label ?? s.car} · ${when} · ${(s.row_count ?? 0).toLocaleString()} rows${unfinished}`;
    sel.appendChild(opt);
  }
  if (selectId) sel.value = String(selectId);
  $('btn-share').disabled = !sessions.length;
  $('btn-download').disabled = !sessions.length;
}

async function prepareFiles() {
  const id = Number($('session-select').value);
  if (!id) throw new Error('No recording selected');
  const isLive = state.recorder?.running && id === state.sessionId;
  if (!isLive && state.prepared?.sessionId === id) return state.prepared.files;
  if (isLive) await state.writer.flush();
  const session = await state.store.getSession(id);
  const samples = await state.store.getSamples(id);
  samples.sort((a, b) => a.t - b.t || a.id - b.id);
  const names = fileNames(session);
  const summary = buildSummary({ session, samples, log: log.toArray(), appVersion: APP_VERSION });
  const files = [
    { name: names.csv, text: buildCsv(samples, session.started_at), mime: 'text/csv' },
    { name: names.json, text: JSON.stringify(summary, null, 2), mime: 'application/json' },
  ];
  state.prepared = { sessionId: id, files };
  $('export-info').textContent = `${names.csv} (${samples.length.toLocaleString()} rows) + ${names.json}`;
  return files;
}

async function doShare() {
  try {
    const files = await prepareFiles();
    const r = await shareFiles(files, 'OBD recording');
    const msg = {
      shared: 'Shared.',
      'shared-as-txt': 'Shared. (Android does not allow .json files, so the summary was sent as .json.txt — same content.)',
      cancelled: 'Share cancelled.',
      'needs-tap': 'Files are ready — tap "Share files" again.',
      downloaded: 'Sharing is not available here, so the files were downloaded instead (check your Downloads folder).',
    }[r];
    $('export-info').textContent = msg;
  } catch (e) {
    log.error(`Share failed: ${e.message}`);
    $('export-info').textContent = `Share failed: ${e.message}. Try "Download".`;
  }
}

async function doDownload() {
  try {
    downloadFiles(await prepareFiles());
    $('export-info').textContent = 'Downloading 2 files — check your Downloads folder.';
  } catch (e) {
    $('export-info').textContent = `Download failed: ${e.message}`;
  }
}

async function doDelete() {
  if (state.recorder?.running) return;
  const sessions = await state.store.listSessions();
  if (!sessions.length) { $('export-info').textContent = 'Nothing to delete.'; return; }
  const ok = confirm(`Delete ALL ${sessions.length} saved recording(s) from this phone?\n\nThis cannot be undone. Share or download anything you want to keep first.`);
  if (!ok) return;
  await state.store.deleteAll();
  state.prepared = null;
  await refreshSessions();
  $('export-info').textContent = 'All saved recordings deleted.';
  log.info('Saved recordings deleted by user');
}

// ---------------------------------------------------------------- start-up
async function main() {
  $('app-version').textContent = `v${APP_VERSION}`;
  const savedCar = localStorage.getItem('car');
  $('car-select').value = CARS[savedCar] ? savedCar : DEFAULT_CAR;
  $('car-select').addEventListener('change', () => { localStorage.setItem('car', car()); refreshCoachPanel(); });

  const savedMode = localStorage.getItem('coachMode');
  $('coach-mode').value = COACH_MODES.includes(savedMode) ? savedMode : 'smooth';
  $('coach-voice').checked = localStorage.getItem('coachVoice') !== 'off';
  $('coach-mode').addEventListener('change', () => {
    localStorage.setItem('coachMode', coachMode());
    state.coach?.setMode(coachMode());
    if (state.coach) log.info(`Coach mode: ${coachMode()}`);
    refreshCoachPanel();
  });
  $('coach-voice').addEventListener('change', () => localStorage.setItem('coachVoice', $('coach-voice').checked ? 'on' : 'off'));
  refreshCoachPanel();

  // Motion switch: shown only where the browser has motion sensor support; OFF unless the user turned it on.
  $('motion-toggle').hidden = !('DeviceMotionEvent' in window);
  $('motion-on').checked = localStorage.getItem('motionOn') === 'on';
  $('motion-on').addEventListener('change', () => localStorage.setItem('motionOn', $('motion-on').checked ? 'on' : 'off'));

  if (!BleTransport.isSupported()) {
    $('ble-warning').hidden = false;
    $('ble-warning').textContent = 'Web Bluetooth is not available in this browser. Use Chrome on Android and open the https:// link. (Demo car still works.)';
  }

  $('btn-connect').addEventListener('click', () => connect('ble'));
  $('btn-demo').addEventListener('click', () => connect('demo'));
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-discover').addEventListener('click', doDiscovery);
  $('btn-start').addEventListener('click', startRecording);
  $('btn-stop').addEventListener('click', stopRecording);
  $('btn-share').addEventListener('click', doShare);
  $('btn-download').addEventListener('click', doDownload);
  $('btn-delete').addEventListener('click', doDelete);
  $('session-select').addEventListener('change', () => { state.prepared = null; $('export-info').textContent = ''; });

  try {
    state.store = await new Store().open();
    await refreshSessions();
  } catch (e) {
    log.error(`Storage unavailable: ${e.message}`);
    $('export-info').textContent = 'Saving is not available in this browser mode (private/incognito?).';
  }
  refreshButtons();
  log.info(`OBD Data Receiver v${APP_VERSION} ready`);

  // Offline copy (sw.js): lets the app reopen without internet. Failure here never affects recording.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js')
      .then(() => log.info('Offline copy ready: the app can reopen without internet'))
      .catch((e) => log.warn(`Offline copy not available: ${e.message}`));
  }
}

main();
