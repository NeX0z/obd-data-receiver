// safety.js — the code-level allowlist.
// EVERY command sent to the adapter passes through assertAllowed().
// Only read-only OBD modes (01, 03, 07, 09, 0A) and a short list of harmless
// AT commands are permitted. Anything else (clear codes = 04/14, writes = 2E,
// actuator/routine = 08/2F/31, reset = 11, AT@3/ATPP which write adapter
// memory, ...) is blocked and throws an error before reaching the car.

export const ALLOWED_OBD_MODES = Object.freeze(['01', '03', '07', '09', '0A']);

const ALLOWED_OBD_PATTERNS = Object.freeze([
  /^01([0-9A-F]{2}){1,6}$/, // current data, 1 to 6 PIDs in one request (CAN allows up to 6)
  /^03$/,            // stored DTCs (read)
  /^07$/,            // pending DTCs (read)
  /^09[0-9A-F]{2}$/, // vehicle info, one PID
  /^0A$/,            // permanent DTCs (read)
]);

const ALLOWED_AT_PATTERNS = Object.freeze([
  /^ATZ$/,           // reset the adapter (not the car)
  /^ATE0$/,          // echo off
  /^ATL0$/,          // linefeeds off
  /^ATS1$/,          // spaces on
  /^ATH1$/,          // headers on
  /^ATSP0$/,         // automatic protocol
  /^ATDPN?$/,        // describe protocol (by number)
  /^ATRV$/,          // read battery voltage
  /^ATI$/,           // adapter version
  /^AT@1$/,          // adapter description
  /^ATAT[012]$/,     // adaptive timing
  /^ATST[0-9A-F]{2}$/, // response timeout
  // Choose WHICH module receives the next (still read-only) question:
  // 7DF = all OBD modules, 7E0-7E7 = one OBD module (engine, gearbox, ...).
  // This only changes the address; the mode checks above still apply.
  /^ATSH7(DF|E[0-7])$/,
]);

export class BlockedCommandError extends Error {
  constructor(cmd, reason) {
    super(`BLOCKED by safety allowlist: "${cmd}" (${reason})`);
    this.name = 'BlockedCommandError';
  }
}

export function normalizeCommand(cmd) {
  return String(cmd).toUpperCase().replace(/[\s\r\n]/g, '');
}

export function checkCommand(cmd) {
  const c = normalizeCommand(cmd);
  if (!c) return { allowed: false, reason: 'empty command (would repeat the last one)' };
  if (c.startsWith('AT')) {
    return ALLOWED_AT_PATTERNS.some((re) => re.test(c))
      ? { allowed: true }
      : { allowed: false, reason: 'AT command not on the allowlist' };
  }
  if (!/^[0-9A-F]+$/.test(c)) return { allowed: false, reason: 'not a hex OBD request' };
  const mode = c.slice(0, 2);
  if (!ALLOWED_OBD_MODES.includes(mode)) {
    return { allowed: false, reason: `OBD mode ${mode} is not read-only` };
  }
  return ALLOWED_OBD_PATTERNS.some((re) => re.test(c))
    ? { allowed: true }
    : { allowed: false, reason: 'unexpected request format' };
}

export function assertAllowed(cmd) {
  const r = checkCommand(cmd);
  if (!r.allowed) throw new BlockedCommandError(normalizeCommand(cmd), r.reason);
  return normalizeCommand(cmd);
}
