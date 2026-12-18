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
  other: { key: 'other', label: 'Other', description: 'Other vehicle', fuel: 'Unknown', notes: [] },
};

export const DEFAULT_CAR = 'freestyle';
