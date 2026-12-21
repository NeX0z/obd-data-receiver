// cars.js — car profiles chosen from the dropdown. Notes are copied into the summary JSON
// so whoever analyses the data (e.g. Claude) knows about known quirks.

export const CARS = {
  freestyle: {
    key: 'freestyle',
    label: 'Ford Freestyle',
    description: '2020 Ford Freestyle 1.5L TDCi diesel, BS6, CAN bus',
    fuel: 'Diesel',
    notes: ['BS6 diesel: expect DPF (and possibly LNT/EGR) related PIDs.'],
  },
  quanto: {
    key: 'quanto',
    label: 'Mahindra Quanto',
    description: '2012 Mahindra Quanto C8 diesel (older vehicle, protocol may be K-line or CAN)',
    fuel: 'Diesel',
    notes: ['KNOWN FAULT: the MAF sensor reading (PID 10) is stuck/faulty — do not trust MAF values for this car.'],
  },
  harrier: {
    key: 'harrier',
    label: 'Tata Harrier',
    description: '2022 Tata Harrier 2.0 Kryotec diesel (170 PS, 350 Nm at 1750–2500 rpm), 6-speed torque-converter automatic, BS6 with AdBlue, CAN 11-bit 500 kbaud',
    fuel: 'Diesel',
    transmission: 'automatic',
    // Measured on the first Harrier drive (21 Dec 2026, recorded as "other"): km/h per 1000 rpm
    // while the torque converter was locked. Gears 5 and 6 were barely used: still estimates.
    gears: [
      { gear: 1, kmhPer1000: 9, estimated: true },
      { gear: 2, kmhPer1000: 15, estimated: true },
      { gear: 3, kmhPer1000: 23, estimated: true },
      { gear: 4, kmhPer1000: 30, estimated: true },
      { gear: 5, kmhPer1000: 38, estimated: true },
      { gear: 6, kmhPer1000: 45, estimated: true },
    ],
    torqueBand: [1750, 2500],
    notes: [
      'Modules: 7E8 = engine (ECM, reference torque 350 Nm), 7E9 = automatic gearbox (TCM), 7EC = AdBlue/reductant module (RDCM). 7EC repeats speed, rpm, coolant and load.',
      'Automatic gearbox: no gear PID (A4). Gear can only be estimated from km/h per 1000 rpm, and only while the torque converter is locked.',
      'The car reports real DPF data in PID 8B: regeneration-active flag, soot load as "normalized trigger" % and average km / minutes between cleanings. Trust these over the app estimate.',
      'Also reports fuel rate (9D), fuel tank level (2F), AdBlue level (85), EGR, rail pressure, VGT position, accelerator pedal and 5 exhaust temperature sensors.',
      'NOx sensors read "no data" (FFFF) until they are warm.',
    ],
  },
  other: { key: 'other', label: 'Other', description: 'Other vehicle', fuel: 'Unknown', notes: [] },
};

export const DEFAULT_CAR = 'freestyle';
