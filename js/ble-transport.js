// ble-transport.js — Web Bluetooth (BLE) connection to an ELM327 adapter.
// Works in Chrome on Android over https. Picks the notify (RX) and write (TX)
// characteristics automatically and records which UUIDs were used.

import { assertAllowed } from './safety.js';

const full = (short) => `0000${short.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;

export const ELM_BLE_SERVICES = [0xfff0, 0xffe0, 0x18f0, 'e7810a71-73ae-499d-8c15-faa9aef0c3f2'];

// Known ELM327 BLE layouts, best first. notify/write = preferred characteristic UUIDs.
const KNOWN_LAYOUTS = [
  { service: 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', notify: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f', write: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f' }, // Vgate iCar Pro BLE
  { service: full(0xfff0), notify: full(0xfff1), write: full(0xfff2) },
  { service: full(0xffe0), notify: full(0xffe1), write: full(0xffe1) },
  { service: full(0x18f0), notify: full(0x2af0), write: full(0x2af1) },
];

const CHUNK = 20; // bytes per BLE write

const propList = (p) => ['broadcast', 'read', 'writeWithoutResponse', 'write', 'notify', 'indicate']
  .filter((k) => p[k]);

export class BleTransport {
  constructor(log) {
    this.kind = 'ble';
    this.log = log;
    this.device = null;
    this.rx = null;
    this.tx = null;
    this.connected = false;
    this._dataCb = () => {};
    this._disconnectCb = () => {};
    this._manualDisconnect = false;
    this.decoder = new TextDecoder();
    this.info = { device_name: null, service: null, notify_characteristic: null, write_characteristic: null, write_mode: null, all_services: [] };
    this._onNotify = (ev) => this._dataCb(this.decoder.decode(ev.target.value));
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  onData(cb) { this._dataCb = cb; }
  onDisconnect(cb) { this._disconnectCb = cb; }

  async connect() {
    if (!BleTransport.isSupported()) {
      throw new Error('Web Bluetooth is not available. Use Chrome on Android, open the https:// link, and turn on Bluetooth + Location.');
    }
    this.device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: ELM_BLE_SERVICES });
    this.info.device_name = this.device.name || '(no name)';
    this.log.info(`Selected device: ${this.info.device_name}`);
    this.device.addEventListener('gattserverdisconnected', () => {
      this.connected = false;
      this.log.warn('Bluetooth disconnected');
      this._disconnectCb({ manual: this._manualDisconnect });
    });
    await this._connectGatt();
  }

  /** Try to connect again to the same device (after a drop-out). */
  async reconnect() {
    if (!this.device) throw new Error('No device to reconnect to');
    this._manualDisconnect = false;
    await this._connectGatt();
  }

  async _connectGatt() {
    const server = await this.device.gatt.connect();
    const services = await server.getPrimaryServices();
    const catalog = [];
    const candidates = [];
    for (const svc of services) {
      let chars = [];
      try { chars = await svc.getCharacteristics(); } catch (e) { this.log.warn(`Cannot list characteristics of ${svc.uuid}: ${e.message}`); }
      catalog.push({ uuid: svc.uuid, characteristics: chars.map((c) => ({ uuid: c.uuid, properties: propList(c.properties) })) });
      const notify = chars.filter((c) => c.properties.notify || c.properties.indicate);
      const write = chars.filter((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (notify.length && write.length) candidates.push({ svc, notify, write });
    }
    this.info.all_services = catalog;
    for (const s of catalog) {
      this.log.info(`Service ${s.uuid}: ${s.characteristics.map((c) => `${c.uuid} [${c.properties.join(',')}]`).join('; ') || 'no characteristics'}`);
    }
    if (!candidates.length) {
      throw new Error('No service with both a notify and a write characteristic was found. Is this an ELM327 BLE adapter?');
    }
    const rank = (uuid) => { const i = KNOWN_LAYOUTS.findIndex((k) => k.service === uuid); return i < 0 ? 99 : i; };
    candidates.sort((a, b) => rank(a.svc.uuid) - rank(b.svc.uuid));
    const best = candidates[0];
    const layout = KNOWN_LAYOUTS.find((k) => k.service === best.svc.uuid);
    this.rx = best.notify.find((c) => c.uuid === layout?.notify) || best.notify[0];
    this.tx = best.write.find((c) => c.uuid === layout?.write) || best.write[0];

    this.rx.removeEventListener('characteristicvaluechanged', this._onNotify);
    this.rx.addEventListener('characteristicvaluechanged', this._onNotify);
    await this.rx.startNotifications();

    this.info.service = best.svc.uuid;
    this.info.notify_characteristic = this.rx.uuid;
    this.info.write_characteristic = this.tx.uuid;
    this.info.write_mode = this.tx.properties.write ? 'with response' : 'without response';
    this.log.info(`Using service ${this.info.service}`);
    this.log.info(`RX (notify) ${this.info.notify_characteristic} · TX (write, ${this.info.write_mode}) ${this.info.write_characteristic}`);
    this.connected = true;
  }

  async write(text) {
    assertAllowed(text); // defence in depth: the transport also refuses unsafe commands
    if (!this.connected || !this.tx) throw new Error('Not connected');
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += CHUNK) {
      const chunk = bytes.slice(i, i + CHUNK);
      if (this.tx.properties.write && this.tx.writeValueWithResponse) await this.tx.writeValueWithResponse(chunk);
      else if (this.tx.writeValueWithoutResponse) await this.tx.writeValueWithoutResponse(chunk);
      else await this.tx.writeValue(chunk);
    }
  }

  async disconnect() {
    this._manualDisconnect = true;
    try { if (this.rx) await this.rx.stopNotifications(); } catch { /* ignore */ }
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.connected = false;
  }
}
