# First test with the real car: checklist

Tick each item. If something fails, open **Debug log** at the bottom of the app, take a screenshot
(or Share the files: the summary JSON contains the log) and send it to Claude.

## A. At home, no car (2 min)
- [ ] Open the https link in Chrome on the phone. The page loads, dark theme, version shown at the bottom.
- [ ] Tap **Demo car** → pill turns green, protocol shows "ISO 15765-4 CAN (11 bit ID, 500 kbaud)".
- [ ] **Run discovery scan** → shows VIN `DEMOVIN0000000001` and fault codes P2463 / P0401.
- [ ] **Start**, wait ~1 min, watch "DPF temperature: Bank 1 inlet" climb above 500 °C, then **Stop**.
- [ ] **Share files** → share sheet opens with 2 files (send them to yourself or to Claude to check).
- [ ] **Delete saved recordings** → asks for confirmation → Cancel (or OK to clean up the demo data).

## B. Ford Freestyle, parked, engine idling (5 min)
- [ ] Scanner plugged in, ignition ON. Car = **Ford Freestyle**.
- [ ] **Connect scanner** → the device list shows the scanner (IOS-Vlink or similar). Pick it.
- [ ] Connect box shows: Adapter `ELM327 v…`, battery ~12–14.5 V, protocol (expected: CAN 11 bit 500k).
- [ ] Debug log has lines "Using service …" and "RX (notify) … TX (write …)". Note them down.
- [ ] Engine idling → **Run discovery scan** completes with a VIN and a list of supported PIDs.
- [ ] Readiness section appears; fault codes say "none" or list codes. **Nothing was cleared** (the app can't).
- [ ] Share the discovery files to Claude ("here's my Freestyle discovery").

## C. Short test drive (10–15 min), with a passenger handling the phone
- [ ] **Start** before moving. Screen stays on by itself.
- [ ] Speed and RPM in the live table match the dashboard roughly.
- [ ] *Loops/s* is above ~1 (higher is better; BLE adapters typically give 1–4).
- [ ] Lock and unlock the phone once → recording continues (or reconnects within ~30 s).
- [ ] **Stop** after parking → "Saved N rows".
- [ ] **Share files** → send to Claude.

## D. Mahindra Quanto (same as B and C, Car = **Mahindra Quanto**)
- [ ] First connect may take longer (older protocol, "SEARCHING…"). Wait up to 30 s.
- [ ] Note the protocol shown. K-line (ISO 14230 / 9141) is slower: fewer loops per second is normal.
- [ ] MAF (PID 10) may look stuck. That's the known sensor fault, and it is noted in the summary.

## If something goes wrong
| Symptom | Try |
|---|---|
| "Web Bluetooth is not available" | Use **Chrome** (not Samsung Internet), use the **https** link, update Chrome. |
| Scanner not in the list | Turn on Location, unplug/replug the scanner, close other OBD apps, turn phone Bluetooth off/on. |
| "No service with both a notify and a write characteristic" | Copy the "Service …" lines from the Debug log and send them to Claude. A UUID may need adding. |
| "Adapter only" / car didn't answer | Ignition ON or engine running, then Connect again. |
| Lots of NO DATA in the log | Normal for a few PIDs. If everything is NO DATA, reconnect. |
| Share sheet doesn't open | Tap Share again (files are ready), or use Download. |
