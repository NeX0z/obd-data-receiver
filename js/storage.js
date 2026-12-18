// storage.js — saves sessions and samples in IndexedDB (the browser's built-in database).
// Data survives closing the tab or locking the phone.
//
// Stores:
//   sessions: { id, type: 'drive'|'discovery', car, started_at, ended_at, row_count, connection, discovery }
//   samples:  { id, sessionId, t, ecu, mode, pid, name, value, unit, raw }   (index: sessionId)
//   kv:       { key, value }  — small settings / last discovery

const DB_NAME = 'obd-receiver';
const DB_VERSION = 1;

const req2promise = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const txDone = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
});

export class Store {
  async open() {
    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id', autoIncrement: true });
        if (!db.objectStoreNames.contains('samples')) {
          const s = db.createObjectStore('samples', { keyPath: 'id', autoIncrement: true });
          s.createIndex('sessionId', 'sessionId');
        }
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this;
  }

  _store(name, mode = 'readonly') { return this.db.transaction(name, mode).objectStore(name); }

  createSession(session) { return req2promise(this._store('sessions', 'readwrite').add(session)); }

  async updateSession(id, patch) {
    const tx = this.db.transaction('sessions', 'readwrite');
    const store = tx.objectStore('sessions');
    const current = await req2promise(store.get(id));
    if (current) store.put({ ...current, ...patch });
    await txDone(tx);
  }

  getSession(id) { return req2promise(this._store('sessions').get(id)); }

  async listSessions() {
    const all = await req2promise(this._store('sessions').getAll());
    return all.sort((a, b) => b.started_at - a.started_at);
  }

  async addSamples(sessionId, rows) {
    if (!rows.length) return;
    const tx = this.db.transaction('samples', 'readwrite');
    const store = tx.objectStore('samples');
    for (const r of rows) store.add({ ...r, sessionId });
    await txDone(tx);
  }

  getSamples(sessionId) {
    return req2promise(this._store('samples').index('sessionId').getAll(IDBKeyRange.only(sessionId)));
  }

  async deleteAll() {
    const tx = this.db.transaction(['sessions', 'samples'], 'readwrite');
    tx.objectStore('sessions').clear();
    tx.objectStore('samples').clear();
    await txDone(tx);
  }

  async setKV(key, value) {
    const tx = this.db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ key, value });
    await txDone(tx);
  }

  async getKV(key) {
    const r = await req2promise(this._store('kv').get(key));
    return r?.value;
  }
}

/** Buffers rows in memory and writes them to IndexedDB about once per second. */
export class SampleWriter {
  constructor(store, sessionId, { flushMs = 1000, log } = {}) {
    Object.assign(this, { store, sessionId, flushMs, log });
    this.buffer = [];
    this.written = 0;
    this.timer = setInterval(() => this.flush(), flushMs);
    this.flushing = Promise.resolve();
  }

  add(rows) { this.buffer.push(...rows); }

  flush() {
    if (!this.buffer.length) return this.flushing;
    const rows = this.buffer;
    this.buffer = [];
    this.flushing = this.flushing
      .then(() => this.store.addSamples(this.sessionId, rows))
      .then(() => { this.written += rows.length; })
      .catch((e) => { this.log?.error(`Saving samples failed: ${e.message}`); this.buffer.unshift(...rows); });
    return this.flushing;
  }

  async close() {
    clearInterval(this.timer);
    await this.flush();
  }
}
