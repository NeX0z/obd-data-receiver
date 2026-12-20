// export.js — builds the CSV (long format) and the summary JSON. Pure functions, testable in Node.

import { pidName, hex2 } from './pids.js';
import { CARS } from './cars.js';
import { detectRegenEvents } from './dpf-detect.js';

/** DPF cleaning events found in the samples, in a readable form for the summary JSON. */
export function dpfCleaningSection(samples, t0, tEnd) {
  const events = detectRegenEvents(samples, tEnd).map((e) => ({
    started_at: isoLocal(e.start_t),
    ended_at: isoLocal(e.end_t),
    start_minute_of_recording: Math.round((e.start_t - t0) / 6000) / 10,
    duration_min: Math.round(e.duration_s / 6) / 10,
    pauses: e.pauses || 0,
    paused_min: Math.round((e.paused_s || 0) / 6) / 10,
    cleaning_min_without_pauses: Math.round((e.duration_s - (e.paused_s || 0)) / 6) / 10,
    distance_km: e.distance_km,
    avg_speed_kmh: e.avg_speed_kmh,
    max_egt_sensor2_c: e.max_egt2_c,
    max_dpf_inlet_c: e.max_dpf_inlet_c,
    detected_by: e.detected_by,
    still_running_when_recording_stopped: e.still_active_at_end,
  }));
  return {
    method: 'App estimate (not a value from the car): EGT sensor 2 >= 450 C and >= 100 C hotter than sensor 1 for 20 s, '
      + 'or the car\'s PID 8B regen flag = 1, or DPF inlet >= 550 C. Ends after 60 s below looser limits. '
      + 'A restart within 5 min counts as the same cleaning with a pause.',
    events_detected: events.length,
    events,
  };
}

export const CSV_COLUMNS = ['timestamp_ms', 'iso_time_local', 'elapsed_s', 'ecu_header', 'mode', 'pid', 'name', 'value', 'unit', 'raw_hex'];

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Local time with UTC offset, e.g. 2026-12-18T19:30:05.123+05:30 */
export function isoLocal(ms) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** e.g. freestyle_2026-12-18_1930 */
export function fileBase(carKey, startedAt) {
  const d = new Date(startedAt);
  return `${carKey}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export function fileNames(session) {
  const base = fileBase(session.car || 'other', session.started_at);
  const kind = session.type === 'discovery' ? 'discovery' : 'drive';
  return { csv: `${base}_${kind}.csv`, json: `${base}_${kind}_summary.json` };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildCsv(samples, startedAt) {
  const t0 = startedAt ?? (samples[0]?.t || 0);
  const lines = [CSV_COLUMNS.join(',')];
  for (const s of samples) {
    lines.push([
      s.t, isoLocal(s.t), ((s.t - t0) / 1000).toFixed(3), s.ecu, s.mode, s.pid, s.name, s.value, s.unit, s.raw,
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** min / max / avg per (ecu, pid, name) for numeric values; count + last value for text values. */
export function summarizeSamples(samples) {
  const groups = new Map();
  for (const s of samples) {
    const key = `${s.ecu}|${s.mode}|${s.pid}|${s.name}`;
    let g = groups.get(key);
    if (!g) {
      g = { ecu_header: s.ecu, mode: s.mode, pid: s.pid, name: s.name, unit: s.unit, count: 0, numeric_count: 0, min: null, max: null, sum: 0, first_t: s.t, last_t: s.t, last_value: null };
      groups.set(key, g);
    }
    g.count++;
    g.last_t = s.t;
    g.last_value = s.value;
    if (typeof s.value === 'number' && Number.isFinite(s.value)) {
      g.numeric_count++;
      g.sum += s.value;
      g.min = g.min === null ? s.value : Math.min(g.min, s.value);
      g.max = g.max === null ? s.value : Math.max(g.max, s.value);
    }
  }
  return [...groups.values()].map(({ sum, ...g }) => ({
    ...g,
    avg: g.numeric_count ? Math.round((sum / g.numeric_count) * 1000) / 1000 : null,
  }));
}

/** Log lines that belong to one session: lines tagged with its connection (Connect pressed),
 * up to 5 s after it ended. Recordings saved before v1.4.1 have no tag: they use a time
 * window from 60 s before discovery/recording started. */
export function sessionLogFilter(session) {
  const disc = session.discovery || {};
  const conn = session.connection?.connected_at;
  const to = session.ended_at ? session.ended_at + 5000 : Infinity;
  if (conn != null) return (e) => e.conn === conn && e.t <= to;
  const from = Math.min(disc.started_at ?? Infinity, session.started_at) - 60000;
  return (e) => e.t >= from && e.t <= to;
}

/** Build the summary JSON object for one session. */
export function buildSummary({ session, samples, log = [], appVersion }) {
  const disc = session.discovery || null;
  const car = CARS[session.car] || CARS.other;
  const conn = session.connection || {};
  const supported = {};
  for (const mode of ['01', '09']) {
    for (const [ecu, pids] of Object.entries(disc?.supported?.[mode] || {})) {
      supported[ecu] ||= {};
      supported[ecu][`mode_${mode}`] = pids.map((p) => ({ pid: hex2(p), name: pidName(mode, p) }));
    }
  }
  const t0 = session.started_at;
  const tEnd = session.ended_at || samples[samples.length - 1]?.t || t0;
  const sessionLog = log.filter(sessionLogFilter(session));
  return {
    app: { name: 'OBD Data Receiver', version: appVersion },
    file_kind: session.type,
    generated_at: isoLocal(Date.now()),
    car_profile: { key: car.key, name: car.label, description: car.description, fuel: car.fuel, notes: car.notes },
    session: {
      id: session.id,
      started_at: isoLocal(t0),
      ended_at: session.ended_at ? isoLocal(session.ended_at) : null,
      ended_cleanly: !!session.ended_at,
      duration_s: Math.round((tEnd - t0) / 100) / 10,
      sample_rows: samples.length,
    },
    vehicle: {
      vin: disc?.vin ?? null,
      ecu_names: disc?.ecu_names ?? {},
      calibration_ids: disc?.calibration_ids ?? {},
    },
    connection: {
      source: conn.source ?? null,
      protocol: conn.protocol ?? disc?.protocol ?? null,
      adapter: conn.adapter ?? null,
      ble: conn.ble ?? null,
      asked_each_module_directly: disc?.direct_addressing ?? [],
    },
    supported_pids: supported,
    readiness: disc?.readiness ?? {},
    fault_codes: disc ? { ...disc.dtcs, read_status: disc.dtc_read_status } : null,
    discovery_problems: disc?.problems ?? [],
    dpf_cleaning: dpfCleaningSection(samples, t0, tEnd),
    recording_summary: summarizeSamples(samples),
    recording_settings: session.recording_settings ?? null,
    csv_columns: CSV_COLUMNS,
    log_scope: 'Only log lines from this connection (Connect pressed) until this recording ended',
    log: sessionLog.slice(-800).map((e) => ({ time: isoLocal(e.t), level: e.level, msg: e.msg })),
  };
}
