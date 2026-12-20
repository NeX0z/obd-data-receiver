// logger.js — a small in-memory debug log that the UI shows and the summary JSON exports.
// "debug" lines (every command/reply) are kept in their own ring buffer so that the
// important lines (info / warn / error) are never pushed out during a long drive.

export class Logger {
  constructor({ maxImportant = 2000, maxDebug = 1500 } = {}) {
    this.important = [];
    this.debugLines = [];
    this.maxImportant = maxImportant;
    this.maxDebug = maxDebug;
    this.listeners = new Set();
    // Set by the app on each Connect; every line is tagged with it so a summary only
    // includes lines from its own car's connection.
    this.connection = null;
  }

  log(level, msg) {
    const entry = { t: Date.now(), level, msg: String(msg), conn: this.connection };
    const list = level === 'debug' ? this.debugLines : this.important;
    const max = level === 'debug' ? this.maxDebug : this.maxImportant;
    list.push(entry);
    if (list.length > max) list.shift();
    for (const fn of this.listeners) fn(entry);
    if (level === 'error' && typeof console !== 'undefined') console.error(msg);
  }

  debug(m) { this.log('debug', m); }
  info(m) { this.log('info', m); }
  warn(m) { this.log('warn', m); }
  error(m) { this.log('error', m); }

  onEntry(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** All important lines + the most recent debug lines, in time order. */
  toArray(lastDebug = 300) {
    return [...this.important, ...this.debugLines.slice(-lastDebug)].sort((a, b) => a.t - b.t);
  }
}

/** A logger that discards everything (handy for tests). */
export const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, log() {}, toArray: () => [] };
