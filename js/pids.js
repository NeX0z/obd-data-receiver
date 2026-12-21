// pids.js — names, units and decode formulas for standard OBD-II PIDs (SAE J1979).
// decodePid(mode, pid, dataBytes) returns { name, values: [{ label, value, unit }] }.
// `dataBytes` are the bytes AFTER the service byte and the PID byte.
// If a PID is unknown or can't be decoded, `values` is empty and callers keep the raw hex.

const u16 = (d, i) => (d[i] << 8) | d[i + 1];
const s16 = (d, i) => { const v = u16(d, i); return v >= 0x8000 ? v - 0x10000 : v; };
const u32 = (d, i) => ((d[i] << 24) >>> 0) + (d[i + 1] << 16) + (d[i + 2] << 8) + d[i + 3];
const pct = (x) => x / 2.55;
const trim = (x) => x / 1.28 - 100;
// "Not available" placeholders: ECUs fill unfitted sensors with all-ones (FF / FFFF / 7FFF)
// or other out-of-range numbers (e.g. 76E4 = 3003 °C seen on a Ford Freestyle).
// Those come back as NaN, which means "no value" — the raw hex is still saved.
const tempC = (x) => (x === 0xFF ? NaN : x - 40);
const temp2 = (d, i) => {
  const raw = u16(d, i);
  const v = raw / 10 - 40;
  return raw >= 0x7FFF || v > 1300 ? NaN : v;
};
const na16 = (v) => (v === 0xFFFF ? NaN : v);

// PID 01 byte B bit 3 says diesel/petrol, but only an ENGINE module fills it in. A module with no
// engine monitors at all (no misfire/fuel bits in B, nothing in C) — e.g. the Tata Harrier's
// automatic gearbox at 7E9 — leaves it 0, which would wrongly read as "petrol".
export const hasEngineMonitors = (B, C) => (B & 0x03) !== 0 || C !== 0;
const engineTypeShort = (B, C) => (!hasEngineMonitors(B, C) ? 'Not an engine module'
  : B & 0x08 ? 'Compression (diesel)' : 'Spark (petrol)');

export function round(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v;
}

export const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

// ---------- lookup tables for enumerated PIDs ----------
const FUEL_SYSTEM_STATUS = {
  0: 'Not present', 1: 'Open loop - engine cold', 2: 'Closed loop', 4: 'Open loop - load/decel',
  8: 'Open loop - system fault', 16: 'Closed loop - feedback fault',
};
const SECONDARY_AIR = { 1: 'Upstream', 2: 'Downstream of catalyst', 4: 'From outside / off', 8: 'Pump on for diagnostics' };
const OBD_STANDARDS = {
  1: 'OBD-II (CARB)', 2: 'OBD (EPA)', 3: 'OBD and OBD-II', 4: 'OBD-I', 5: 'Not OBD compliant',
  6: 'EOBD (Europe)', 7: 'EOBD and OBD-II', 8: 'EOBD and OBD', 9: 'EOBD, OBD and OBD-II', 10: 'JOBD',
  11: 'JOBD and OBD-II', 12: 'JOBD and EOBD', 13: 'JOBD, EOBD and OBD-II', 17: 'EMD', 18: 'EMD+',
  19: 'HD OBD-C', 20: 'HD OBD', 21: 'WWH OBD', 23: 'HD EOBD-I', 24: 'HD EOBD-I N', 25: 'HD EOBD-II',
  26: 'HD EOBD-II N', 28: 'OBDBr-1', 29: 'OBDBr-2', 30: 'KOBD', 31: 'IOBD I', 32: 'IOBD II', 33: 'HD EOBD-IV',
};
const FUEL_TYPES = {
  0: 'Not available', 1: 'Gasoline', 2: 'Methanol', 3: 'Ethanol', 4: 'Diesel', 5: 'LPG', 6: 'CNG',
  7: 'Propane', 8: 'Electric', 9: 'Bifuel gasoline', 10: 'Bifuel methanol', 11: 'Bifuel ethanol',
  12: 'Bifuel LPG', 13: 'Bifuel CNG', 14: 'Bifuel propane', 15: 'Bifuel electricity',
  16: 'Bifuel electric/combustion', 17: 'Hybrid gasoline', 18: 'Hybrid ethanol', 19: 'Hybrid diesel',
  20: 'Hybrid electric', 21: 'Hybrid electric/combustion', 22: 'Hybrid regenerative', 23: 'Bifuel diesel',
};

// ---------- helpers to define PIDs ----------
// simple(name, unit, fn, minBytes)
const simple = (name, unit, fn, minBytes = 1) => ({ name, unit, minBytes, fn });
// multi(name, fields): first data byte is a "supported" bitmap; each field has a bit.
// field: { label, unit, bit, off, len, fn: (d, off) => number }
const multi = (name, fields) => ({ name, fields });

const F = {
  t1: (label, bit, off) => ({ label, unit: '°C', bit, off, len: 1, fn: (d, o) => tempC(d[o]) }),
  t2: (label, bit, off) => ({ label, unit: '°C', bit, off, len: 2, fn: (d, o) => temp2(d, o) }),
  p1: (label, bit, off) => ({ label, unit: '%', bit, off, len: 1, fn: (d, o) => pct(d[o]) }),
};

export const MODE01 = {};
const def = (pid, entry) => { MODE01[hex2(pid)] = entry; };

for (const base of [0x00, 0x20, 0x40, 0x60, 0x80, 0xA0, 0xC0, 0xE0]) {
  def(base, { name: `PIDs supported [${hex2(base + 1)}-${hex2(base + 0x20)}]`, bitmap: true });
}

def(0x01, { name: 'Monitor status since DTCs cleared', custom: (d) => d.length < 4 ? [] : [
  { label: 'MIL (check engine light)', value: d[0] & 0x80 ? 'ON' : 'OFF', unit: '' },
  { label: 'DTC count', value: d[0] & 0x7F, unit: 'count' },
  { label: 'Engine type', value: engineTypeShort(d[1], d[2]), unit: '' },
] });
def(0x02, { name: 'DTC that caused freeze frame', custom: (d) => d.length < 2 ? [] : [
  { label: '', value: (d[0] | d[1]) ? decodeDtcBytes(d[0], d[1]) : 'None', unit: '' }] });
def(0x03, { name: 'Fuel system status', custom: (d) => [
  { label: 'System 1', value: FUEL_SYSTEM_STATUS[d[0]] ?? `Code ${d[0]}`, unit: '' },
  ...(d.length > 1 ? [{ label: 'System 2', value: FUEL_SYSTEM_STATUS[d[1]] ?? `Code ${d[1]}`, unit: '' }] : []),
] });
def(0x04, simple('Calculated engine load', '%', (d) => pct(d[0])));
def(0x05, simple('Engine coolant temperature', '°C', (d) => tempC(d[0])));
def(0x06, simple('Short term fuel trim - Bank 1', '%', (d) => trim(d[0])));
def(0x07, simple('Long term fuel trim - Bank 1', '%', (d) => trim(d[0])));
def(0x08, simple('Short term fuel trim - Bank 2', '%', (d) => trim(d[0])));
def(0x09, simple('Long term fuel trim - Bank 2', '%', (d) => trim(d[0])));
def(0x0A, simple('Fuel pressure (gauge)', 'kPa', (d) => d[0] * 3));
def(0x0B, simple('Intake manifold absolute pressure', 'kPa', (d) => d[0]));
def(0x0C, simple('Engine speed', 'rpm', (d) => u16(d, 0) / 4, 2));
def(0x0D, simple('Vehicle speed', 'km/h', (d) => d[0]));
def(0x0E, simple('Timing advance', '° before TDC', (d) => d[0] / 2 - 64));
def(0x0F, simple('Intake air temperature', '°C', (d) => tempC(d[0])));
def(0x10, simple('Mass air flow (MAF) rate', 'g/s', (d) => u16(d, 0) / 100, 2));
def(0x11, simple('Throttle position', '%', (d) => pct(d[0])));
def(0x12, { name: 'Commanded secondary air status', custom: (d) => [{ label: '', value: SECONDARY_AIR[d[0]] ?? `Code ${d[0]}`, unit: '' }] });
def(0x13, { name: 'Oxygen sensors present (2 banks)', custom: (d) => [{ label: 'Bitmap', value: '0x' + hex2(d[0]), unit: '' }] });
for (let i = 0; i < 8; i++) {
  def(0x14 + i, multi(`Oxygen sensor ${i + 1} (narrow band)`, [
    { label: 'Voltage', unit: 'V', off: 0, len: 1, fn: (d, o) => d[o] / 200 },
    { label: 'Short term fuel trim', unit: '%', off: 1, len: 1, fn: (d, o) => (d[o] === 0xFF ? NaN : trim(d[o])) },
  ]));
}
def(0x1C, { name: 'OBD standard this vehicle conforms to', custom: (d) => [{ label: '', value: OBD_STANDARDS[d[0]] ?? `Code ${d[0]}`, unit: '' }] });
def(0x1D, { name: 'Oxygen sensors present (4 banks)', custom: (d) => [{ label: 'Bitmap', value: '0x' + hex2(d[0]), unit: '' }] });
def(0x1E, { name: 'Auxiliary input status (PTO)', custom: (d) => [{ label: 'PTO active', value: d[0] & 1 ? 'Yes' : 'No', unit: '' }] });
def(0x1F, simple('Run time since engine start', 's', (d) => u16(d, 0), 2));
def(0x21, simple('Distance traveled with MIL on', 'km', (d) => u16(d, 0), 2));
def(0x22, simple('Fuel rail pressure (relative to manifold)', 'kPa', (d) => u16(d, 0) * 0.079, 2));
def(0x23, simple('Fuel rail gauge pressure (diesel/GDI)', 'kPa', (d) => u16(d, 0) * 10, 2));
for (let i = 0; i < 8; i++) {
  def(0x24 + i, multi(`Oxygen sensor ${i + 1} (wide range, voltage)`, [
    { label: 'Air-fuel equivalence ratio', unit: 'lambda', off: 0, len: 2, fn: (d, o) => u16(d, o) * 2 / 65536 },
    { label: 'Voltage', unit: 'V', off: 2, len: 2, fn: (d, o) => u16(d, o) * 8 / 65536 },
  ]));
}
def(0x2C, simple('Commanded EGR', '%', (d) => pct(d[0])));
def(0x2D, simple('EGR error', '%', (d) => trim(d[0])));
def(0x2E, simple('Commanded evaporative purge', '%', (d) => pct(d[0])));
def(0x2F, simple('Fuel tank level input', '%', (d) => pct(d[0])));
def(0x30, simple('Warm-ups since codes cleared', 'count', (d) => d[0]));
def(0x31, simple('Distance traveled since codes cleared', 'km', (d) => u16(d, 0), 2));
def(0x32, simple('Evap system vapor pressure', 'Pa', (d) => s16(d, 0) / 4, 2));
def(0x33, simple('Absolute barometric pressure', 'kPa', (d) => d[0]));
for (let i = 0; i < 8; i++) {
  def(0x34 + i, multi(`Oxygen sensor ${i + 1} (wide range, current)`, [
    { label: 'Air-fuel equivalence ratio', unit: 'lambda', off: 0, len: 2, fn: (d, o) => u16(d, o) * 2 / 65536 },
    { label: 'Current', unit: 'mA', off: 2, len: 2, fn: (d, o) => u16(d, o) / 256 - 128 },
  ]));
}
def(0x3C, simple('Catalyst temperature - Bank 1 Sensor 1', '°C', (d) => temp2(d, 0), 2));
def(0x3D, simple('Catalyst temperature - Bank 2 Sensor 1', '°C', (d) => temp2(d, 0), 2));
def(0x3E, simple('Catalyst temperature - Bank 1 Sensor 2', '°C', (d) => temp2(d, 0), 2));
def(0x3F, simple('Catalyst temperature - Bank 2 Sensor 2', '°C', (d) => temp2(d, 0), 2));
def(0x41, { name: 'Monitor status this drive cycle', custom: (d) => d.length < 4 ? [] : [
  { label: 'Raw status bytes', value: d.slice(0, 4).map(hex2).join(' '), unit: '' }] });
def(0x42, simple('Control module voltage', 'V', (d) => u16(d, 0) / 1000, 2));
def(0x43, simple('Absolute load value', '%', (d) => u16(d, 0) * 100 / 255, 2));
def(0x44, simple('Commanded air-fuel equivalence ratio', 'lambda', (d) => u16(d, 0) * 2 / 65536, 2));
def(0x45, simple('Relative throttle position', '%', (d) => pct(d[0])));
def(0x46, simple('Ambient air temperature', '°C', (d) => tempC(d[0])));
def(0x47, simple('Absolute throttle position B', '%', (d) => pct(d[0])));
def(0x48, simple('Absolute throttle position C', '%', (d) => pct(d[0])));
def(0x49, simple('Accelerator pedal position D', '%', (d) => pct(d[0])));
def(0x4A, simple('Accelerator pedal position E', '%', (d) => pct(d[0])));
def(0x4B, simple('Accelerator pedal position F', '%', (d) => pct(d[0])));
def(0x4C, simple('Commanded throttle actuator', '%', (d) => pct(d[0])));
def(0x4D, simple('Time run with MIL on', 'min', (d) => u16(d, 0), 2));
def(0x4E, simple('Time since trouble codes cleared', 'min', (d) => u16(d, 0), 2));
def(0x4F, multi('Maximum values (lambda, O2 voltage, O2 current, MAP)', [
  { label: 'Max equivalence ratio', unit: 'lambda', off: 0, len: 1, fn: (d, o) => d[o] },
  { label: 'Max O2 sensor voltage', unit: 'V', off: 1, len: 1, fn: (d, o) => d[o] },
  { label: 'Max O2 sensor current', unit: 'mA', off: 2, len: 1, fn: (d, o) => d[o] },
  { label: 'Max intake manifold pressure', unit: 'kPa', off: 3, len: 1, fn: (d, o) => d[o] * 10 },
]));
def(0x50, simple('Maximum MAF value', 'g/s', (d) => d[0] * 10));
def(0x51, { name: 'Fuel type', custom: (d) => [{ label: '', value: FUEL_TYPES[d[0]] ?? `Code ${d[0]}`, unit: '' }] });
def(0x52, simple('Ethanol fuel percentage', '%', (d) => pct(d[0])));
def(0x53, simple('Absolute evap system vapor pressure', 'kPa', (d) => u16(d, 0) / 200, 2));
def(0x54, simple('Evap system vapor pressure (wide)', 'Pa', (d) => s16(d, 0), 2));
const trims2 = (name, l1, l2) => multi(name, [
  { label: l1, unit: '%', off: 0, len: 1, fn: (d, o) => trim(d[o]) },
  { label: l2, unit: '%', off: 1, len: 1, fn: (d, o) => trim(d[o]) },
]);
def(0x55, trims2('Short term secondary O2 trim', 'Bank 1', 'Bank 3'));
def(0x56, trims2('Long term secondary O2 trim', 'Bank 1', 'Bank 3'));
def(0x57, trims2('Short term secondary O2 trim', 'Bank 2', 'Bank 4'));
def(0x58, trims2('Long term secondary O2 trim', 'Bank 2', 'Bank 4'));
def(0x59, simple('Fuel rail absolute pressure', 'kPa', (d) => u16(d, 0) * 10, 2));
def(0x5A, simple('Relative accelerator pedal position', '%', (d) => pct(d[0])));
def(0x5B, simple('Hybrid battery pack remaining life', '%', (d) => pct(d[0])));
def(0x5C, simple('Engine oil temperature', '°C', (d) => tempC(d[0])));
def(0x5D, simple('Fuel injection timing', '°', (d) => u16(d, 0) / 128 - 210, 2));
def(0x5E, simple('Engine fuel rate', 'L/h', (d) => u16(d, 0) / 20, 2));
def(0x5F, simple('Emission requirements (code)', 'code', (d) => d[0]));
def(0x61, simple("Driver's demand engine torque", '%', (d) => d[0] - 125));
def(0x62, simple('Actual engine torque', '%', (d) => d[0] - 125));
def(0x63, simple('Engine reference torque', 'Nm', (d) => u16(d, 0), 2));
def(0x64, { name: 'Engine percent torque data', custom: (d) => d.length < 5 ? [] :
  ['Idle', 'Point 1', 'Point 2', 'Point 3', 'Point 4'].map((label, i) => ({ label, value: d[i] - 125, unit: '%' })) });
def(0x65, { name: 'Auxiliary input/output supported', custom: (d) => d.length < 2 ? [] : [
  { label: 'Raw', value: d.slice(0, 2).map(hex2).join(' '), unit: '' }] });
def(0x66, multi('Mass air flow sensor', [
  { label: 'Sensor A', unit: 'g/s', bit: 0, off: 1, len: 2, fn: (d, o) => u16(d, o) / 32 },
  { label: 'Sensor B', unit: 'g/s', bit: 1, off: 3, len: 2, fn: (d, o) => u16(d, o) / 32 },
]));
def(0x67, multi('Engine coolant temperature (sensors)', [F.t1('Sensor 1', 0, 1), F.t1('Sensor 2', 1, 2)]));
def(0x68, multi('Intake air temperature (sensors)', [
  F.t1('Bank 1 Sensor 1', 0, 1), F.t1('Bank 1 Sensor 2', 1, 2), F.t1('Bank 1 Sensor 3', 2, 3),
  F.t1('Bank 2 Sensor 1', 3, 4), F.t1('Bank 2 Sensor 2', 4, 5), F.t1('Bank 2 Sensor 3', 5, 6),
]));
def(0x69, multi('Commanded EGR and EGR error', [
  F.p1('Commanded EGR A duty', 0, 1), F.p1('Actual EGR A duty', 1, 2),
  { label: 'EGR A error', unit: '%', bit: 2, off: 3, len: 1, fn: (d, o) => trim(d[o]) },
  F.p1('Commanded EGR B duty', 3, 4), F.p1('Actual EGR B duty', 4, 5),
  { label: 'EGR B error', unit: '%', bit: 5, off: 6, len: 1, fn: (d, o) => trim(d[o]) },
]));
def(0x6A, multi('Diesel intake air flow control', [
  F.p1('Commanded intake air flow A', 0, 1), F.p1('Relative intake air flow position A', 1, 2),
  F.p1('Commanded intake air flow B', 2, 3), F.p1('Relative intake air flow position B', 3, 4),
]));
def(0x6B, multi('EGR temperature', [
  F.t1('Bank 1 Sensor 1', 0, 1), F.t1('Bank 1 Sensor 2', 1, 2), F.t1('Bank 2 Sensor 1', 2, 3), F.t1('Bank 2 Sensor 2', 3, 4),
]));
def(0x6C, multi('Throttle actuator control', [
  F.p1('Commanded throttle A', 0, 1), F.p1('Relative throttle position A', 1, 2),
  F.p1('Commanded throttle B', 2, 3), F.p1('Relative throttle position B', 3, 4),
]));
const kpa10 = (label, bit, off) => ({ label, unit: 'kPa', bit, off, len: 2, fn: (d, o) => u16(d, o) * 10 });
def(0x6D, multi('Fuel pressure control system', [
  kpa10('Commanded rail pressure A', 0, 1), kpa10('Rail pressure A', 1, 3), F.t1('Rail temperature A', 2, 5),
  kpa10('Commanded rail pressure B', 3, 6), kpa10('Rail pressure B', 4, 8), F.t1('Rail temperature B', 5, 10),
]));
def(0x6E, multi('Injection pressure control system', [
  kpa10('Commanded injection pressure A', 0, 1), kpa10('Injection pressure A', 1, 3),
  kpa10('Commanded injection pressure B', 2, 5), kpa10('Injection pressure B', 3, 7),
]));
def(0x6F, multi('Turbocharger compressor inlet pressure', [
  { label: 'Sensor A', unit: 'kPa', bit: 0, off: 1, len: 1, fn: (d, o) => d[o] },
  { label: 'Sensor B', unit: 'kPa', bit: 1, off: 2, len: 1, fn: (d, o) => d[o] },
]));
const boost = (label, bit, off) => ({ label, unit: 'kPa', bit, off, len: 2, fn: (d, o) => u16(d, o) * 0.03125 });
def(0x70, multi('Boost pressure control', [
  boost('Commanded boost A', 0, 1), boost('Boost sensor A', 1, 3),
  boost('Commanded boost B', 2, 5), boost('Boost sensor B', 3, 7),
]));
def(0x71, multi('Variable geometry turbo (VGT) control', [
  F.p1('Commanded VGT A position', 0, 1), F.p1('VGT A position', 1, 2),
  F.p1('Commanded VGT B position', 2, 3), F.p1('VGT B position', 3, 4),
]));
def(0x72, multi('Wastegate control', [
  F.p1('Commanded wastegate A', 0, 1), F.p1('Wastegate A position', 1, 2),
  F.p1('Commanded wastegate B', 2, 3), F.p1('Wastegate B position', 3, 4),
]));
def(0x73, multi('Exhaust pressure', [
  { label: 'Bank 1 Sensor 1', unit: 'kPa', bit: 0, off: 1, len: 2, fn: (d, o) => na16(u16(d, o)) * 0.01 },
  { label: 'Bank 2 Sensor 1', unit: 'kPa', bit: 1, off: 3, len: 2, fn: (d, o) => na16(u16(d, o)) * 0.01 },
]));
def(0x74, multi('Turbocharger RPM', [
  { label: 'Turbo A', unit: 'rpm', bit: 0, off: 1, len: 2, fn: (d, o) => u16(d, o) * 10 },
  { label: 'Turbo B', unit: 'rpm', bit: 1, off: 3, len: 2, fn: (d, o) => u16(d, o) * 10 },
]));
const turboTemps = (name) => multi(name, [
  F.t1('Compressor inlet temperature', 0, 1), F.t1('Compressor outlet temperature', 1, 2),
  F.t2('Turbine inlet temperature', 2, 3), F.t2('Turbine outlet temperature', 3, 5),
]);
def(0x75, turboTemps('Turbocharger A temperature'));
def(0x76, turboTemps('Turbocharger B temperature'));
def(0x77, multi('Charge air cooler temperature', [
  F.t1('Bank 1 Sensor 1', 0, 1), F.t1('Bank 1 Sensor 2', 1, 2), F.t1('Bank 2 Sensor 1', 2, 3), F.t1('Bank 2 Sensor 2', 3, 4),
]));
const egt = (name, first) => multi(name, [0, 1, 2, 3].map((i) => F.t2(`Sensor ${first + i}`, i, 1 + i * 2)));
def(0x78, egt('Exhaust gas temperature Bank 1', 1));
def(0x79, egt('Exhaust gas temperature Bank 2', 1));
const dpf = (name) => multi(name, [
  { label: 'Delta pressure', unit: 'kPa', bit: 0, off: 1, len: 2, fn: (d, o) => s16(d, o) * 0.01 },
  { label: 'Inlet pressure', unit: 'kPa', bit: 1, off: 3, len: 2, fn: (d, o) => u16(d, o) * 0.01 },
  { label: 'Outlet pressure', unit: 'kPa', bit: 2, off: 5, len: 2, fn: (d, o) => u16(d, o) * 0.01 },
]);
def(0x7A, dpf('Diesel particulate filter (DPF) Bank 1'));
def(0x7B, dpf('Diesel particulate filter (DPF) Bank 2'));
def(0x7C, multi('Diesel particulate filter (DPF) temperature', [
  F.t2('Bank 1 inlet', 0, 1), F.t2('Bank 1 outlet', 1, 3), F.t2('Bank 2 inlet', 2, 5), F.t2('Bank 2 outlet', 3, 7),
]));
def(0x7D, simple('NOx NTE control area status (bits)', 'bits', (d) => d[0]));
def(0x7E, simple('PM NTE control area status (bits)', 'bits', (d) => d[0]));
def(0x7F, multi('Engine run time', [
  { label: 'Total run time', unit: 's', bit: 0, off: 1, len: 4, fn: (d, o) => u32(d, o) },
  { label: 'Idle run time', unit: 's', bit: 1, off: 5, len: 4, fn: (d, o) => u32(d, o) },
  { label: 'PTO run time', unit: 's', bit: 2, off: 9, len: 4, fn: (d, o) => u32(d, o) },
]));
def(0x81, { name: 'Engine run time for AECD #1-#5' });
def(0x82, { name: 'Engine run time for AECD #6-#10' });
def(0x83, multi('NOx sensor', [
  // FFFF = "no value yet" (sensor still heating up; seen on the Tata Harrier), not 65535 ppm
  { label: 'Sensor 1', unit: 'ppm', bit: 0, off: 1, len: 2, fn: (d, o) => na16(u16(d, o)) },
  { label: 'Sensor 2', unit: 'ppm', bit: 1, off: 3, len: 2, fn: (d, o) => na16(u16(d, o)) },
]));
def(0x84, simple('Manifold surface temperature', '°C', (d) => tempC(d[0])));
def(0x85, multi('NOx reagent (AdBlue/DEF) system', [
  { label: 'Average reagent consumption', unit: 'L/h', bit: 0, off: 1, len: 2, fn: (d, o) => u16(d, o) * 0.005 },
  { label: 'Average demanded consumption', unit: 'L/h', bit: 1, off: 3, len: 2, fn: (d, o) => u16(d, o) * 0.005 },
  F.p1('Reagent tank level', 2, 5),
  { label: 'NOx warning indicator time', unit: 's', bit: 3, off: 6, len: 4, fn: (d, o) => u32(d, o) },
]));
def(0x86, { name: 'Particulate matter (PM) sensor' });
def(0x87, multi('Intake manifold absolute pressure (sensors)', [
  { label: 'Sensor A', unit: 'kPa', bit: 0, off: 1, len: 2, fn: (d, o) => u16(d, o) / 32 },
  { label: 'Sensor B', unit: 'kPa', bit: 1, off: 3, len: 2, fn: (d, o) => u16(d, o) / 32 },
]));
def(0x88, { name: 'SCR induce system' });
def(0x89, { name: 'Run time for AECD #11-#15' });
def(0x8A, { name: 'Run time for AECD #16-#20' });
// SAE J1979-DA PID 8B. A = support bits (bit0..6 for the 7 items below), B = status bits,
// C = normalized trigger for DPF regen, D-E = avg minutes between regens, F-G = avg km between regens.
// Flags are 1/0 so a recording's max shows whether a regen happened.
def(0x8B, { name: 'Diesel aftertreatment status', custom: (d) => {
  if (d.length < 7) return [];
  const has = (bit) => !!(d[0] & (1 << bit));
  const out = [];
  if (has(0)) out.push({ label: 'DPF regeneration active (1 = yes)', value: d[1] & 0x01 ? 1 : 0, unit: 'flag' });
  if (has(1)) out.push({ label: 'DPF regeneration type (1 = active, 0 = passive)', value: d[1] & 0x02 ? 1 : 0, unit: 'flag' });
  if (has(2)) out.push({ label: 'NOx adsorber (LNT) regeneration active (1 = yes)', value: d[1] & 0x04 ? 1 : 0, unit: 'flag' });
  if (has(3)) out.push({ label: 'NOx adsorber desulfurization active (1 = yes)', value: d[1] & 0x08 ? 1 : 0, unit: 'flag' });
  if (has(4) && d[2] !== 0xFF) out.push({ label: 'Normalized trigger for DPF regeneration', value: pct(d[2]), unit: '%' });
  if (has(5) && u16(d, 3) !== 0xFFFF) out.push({ label: 'Average time between DPF regenerations', value: u16(d, 3), unit: 'min' });
  if (has(6) && u16(d, 5) !== 0xFFFF) out.push({ label: 'Average distance between DPF regenerations', value: u16(d, 5), unit: 'km' });
  return out;
} });
def(0x8C, { name: 'O2 sensor (wide range)' });
def(0x8D, simple('Throttle position G', '%', (d) => pct(d[0])));
def(0x8E, simple('Engine friction - percent torque', '%', (d) => d[0] - 125));
def(0x8F, { name: 'PM sensor bank 1 & 2' });
def(0x90, { name: 'WWH-OBD vehicle OBD system information' });
def(0x91, { name: 'WWH-OBD vehicle OBD system information (2)' });
def(0x92, { name: 'Fuel system control' });
def(0x93, { name: 'WWH-OBD vehicle OBD counters support' });
def(0x94, { name: 'NOx warning and inducement system' });
def(0x98, egt('Exhaust gas temperature Bank 1 (sensors 5-8)', 5));
def(0x99, egt('Exhaust gas temperature Bank 2 (sensors 5-8)', 5));
def(0x9A, { name: 'Hybrid/EV vehicle system data' });
def(0x9B, { name: 'Diesel exhaust fluid sensor data' });
def(0x9C, { name: 'O2 sensor data' });
def(0x9D, multi('Engine fuel rate (mass)', [
  { label: 'Engine fuel rate', unit: 'g/s', off: 0, len: 2, fn: (d, o) => u16(d, o) * 0.02 },
  { label: 'Vehicle fuel rate', unit: 'g/s', off: 2, len: 2, fn: (d, o) => u16(d, o) * 0.02 },
]));
def(0x9E, simple('Engine exhaust flow rate', 'kg/h', (d) => u16(d, 0) * 0.2, 2));
def(0x9F, { name: 'Fuel system percentage use' });
def(0xA1, { name: 'NOx sensor corrected data' });
def(0xA2, simple('Cylinder fuel rate', 'mg/stroke', (d) => u16(d, 0) / 32, 2));
def(0xA3, { name: 'Evap system vapor pressure' });
def(0xA4, multi('Transmission actual gear', [
  { label: 'Gear', unit: '', off: 1, len: 1, fn: (d, o) => d[o] >> 4 },
  { label: 'Gear ratio', unit: 'ratio', off: 2, len: 2, fn: (d, o) => u16(d, o) / 1000 },
]));
def(0xA5, multi('Commanded DEF dosing', [
  { label: 'DEF dosing', unit: '%', bit: 0, off: 1, len: 1, fn: (d, o) => d[o] / 2 },
]));
def(0xA6, simple('Odometer', 'km', (d) => u32(d, 0) / 10, 4));
def(0xA7, { name: 'NOx sensor concentration sensors 3 & 4' });
def(0xA8, { name: 'NOx sensor corrected concentration 3 & 4' });
def(0xA9, { name: 'ABS disable switch state' });
def(0xC3, { name: 'Fuel level input A/B' });
def(0xC4, { name: 'Exhaust particulate control system diagnostic' });

export const MODE09 = {
  '00': { name: 'Mode 09 supported PIDs [01-20]', bitmap: true },
  '01': { name: 'VIN message count' },
  '02': { name: 'Vehicle Identification Number (VIN)' },
  '03': { name: 'Calibration ID message count' },
  '04': { name: 'Calibration ID' },
  '05': { name: 'CVN message count' },
  '06': { name: 'Calibration verification number (CVN)' },
  '08': { name: 'In-use performance tracking (spark)' },
  '0A': { name: 'ECU name' },
  '0B': { name: 'In-use performance tracking (compression)' },
};

// DTC helper is used by PID 02 too.
export function decodeDtcBytes(a, b) {
  const letter = 'PCBU'[a >> 6];
  return letter + ((a >> 4) & 0x3).toString(16) + (a & 0xF).toString(16).toUpperCase() + hex2(b);
}

export function pidName(mode, pid) {
  const key = typeof pid === 'number' ? hex2(pid) : String(pid).toUpperCase();
  const table = mode === '09' ? MODE09 : MODE01;
  return table[key]?.name ?? `Unknown PID ${key}`;
}

export function isBitmapPid(pid) {
  return pid % 0x20 === 0;
}

/** Decode a mode 01 PID. Never throws: on any problem returns values: []. */
export function decodePid(mode, pid, data) {
  const key = hex2(pid);
  const entry = (mode === '09' ? MODE09 : MODE01)[key];
  if (!entry) return { name: `Unknown PID ${key}`, values: [] };
  try {
    if (entry.bitmap) {
      if (data.length < 4) return { name: entry.name, values: [] };
      const list = decodeBitmap(data.slice(0, 4), pid);
      return { name: entry.name, values: [{ label: '', value: list.map(hex2).join(' '), unit: 'PIDs' }] };
    }
    if (entry.custom) return { name: entry.name, values: entry.custom(data).map((v) => ({ ...v, value: round(v.value) })) };
    if (entry.fn) {
      if (data.length < entry.minBytes) return { name: entry.name, values: [] };
      const v = entry.fn(data);
      if (typeof v === 'number' && !Number.isFinite(v)) return { name: entry.name, values: [] }; // "not available"
      return { name: entry.name, values: [{ label: '', value: round(v), unit: entry.unit }] };
    }
    if (entry.fields) {
      const values = [];
      const supportByte = data[0];
      for (const f of entry.fields) {
        if (f.bit !== undefined && !(supportByte & (1 << f.bit))) continue;
        if (data.length < f.off + f.len) continue;
        const v = f.fn(data, f.off);
        if (typeof v === 'number' && !Number.isFinite(v)) continue;
        values.push({ label: f.label, value: round(v), unit: f.unit });
      }
      return { name: entry.name, values };
    }
  } catch (e) {
    // fall through: raw hex will still be saved
  }
  return { name: entry.name, values: [] };
}

/** 4 bitmap bytes → list of supported PID numbers. base = 0x00, 0x20, ... */
export function decodeBitmap(bytes, base) {
  const out = [];
  for (let i = 0; i < 32; i++) {
    if (bytes[i >> 3] & (0x80 >> (i & 7))) out.push(base + i + 1);
  }
  return out;
}

/** The fast group recorded every loop (only those the car supports are used). */
export const FAST_PIDS = Object.freeze([0x0D, 0x0C, 0x10, 0x0B, 0x05, 0x5E, 0x70, 0x7A, 0x7B, 0x7C, 0x78, 0x79, 0x8B, 0x04]);
