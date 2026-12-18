# OBD Data Receiver

A web app for **Chrome on Android** that connects to an ELM327 Bluetooth LE OBD-II scanner
(tested design target: Vgate iCar Pro BLE 4.0), discovers everything the car supports,
records a drive and exports CSV + JSON files for analysis.

**Strictly read-only.** Only OBD modes 01, 03, 07, 09, 0A and a short list of harmless AT
commands can be sent: see `js/safety.js`. Clearing codes (04/14) and any write, coding or
actuator command is blocked in code.

---

## Using it in the car

### Before you start (one time)
1. On the phone, turn on **Bluetooth** and **Location** (Android needs Location for Bluetooth scanning).
2. The first time you press *Connect scanner*, Chrome asks for **Nearby devices** permission. Tap **Allow**.
3. You do **not** need to pair the scanner in Android settings for this app (BLE does not use the 1234 PIN).
   If another app (Car Scanner, Torque…) is connected to the scanner, close it first: only one app can use it at a time.

### Connect
1. Plug the scanner into the OBD port (under the dashboard, driver's side).
2. Turn the ignition **ON**, or start the engine.
3. Open the app link in **Chrome** and choose your car in the **Car** dropdown.
4. Tap **Connect scanner**. In the list, pick the scanner. It is usually **IOS-Vlink** (BLE name); it may also show as *Android-Vlink*, *OBDII* or *V-LINK*.
5. Wait up to ~20 s. The pill at the top turns green (**Connected**) and the box shows the adapter, battery voltage and protocol.
   - If it says **Adapter only**, the scanner works but the car did not answer. Check that the ignition is ON and tap Connect again.

### Discovery scan (engine idling, car parked)
1. Start the engine and let it idle.
2. Tap **Run discovery scan**. It takes about 10–60 s.
3. You'll see the VIN, the ECUs that answered, supported PIDs, readiness monitors in plain English, and fault codes (read only).
4. It is saved automatically. Do it once per car (or whenever you like).

### Record a drive
1. After connecting (and ideally after a discovery scan), tap **● Start**.
2. Put the phone in a holder with the **screen on**. The app keeps the screen awake while recording.
   Don't switch to other apps for long: Android may pause Chrome in the background.
3. Drive normally. The live table shows the latest values; *Samples* keeps counting.
4. When you park, tap **■ Stop**.

Everything is saved on the phone as it records. If Chrome closes or the phone locks, the data up to that moment is kept.
If Bluetooth drops, the app tries to reconnect for ~30 s and continues in the same recording.

### Share the files with Claude
1. In **4 · Export & share**, pick the recording. The newest is selected automatically.
2. Tap **Share files** and choose the **Claude** app in the Android share sheet.
   - You get `freestyle_2026-12-18_1930_drive.csv` (all data) and the summary.
     Android doesn't allow sharing `.json` files, so the summary arrives as `…_summary.json.txt` (same content).
   - If the share sheet doesn't open, tap **Share files** again. Or use **Download** and attach the files from your Downloads folder.
3. Ask Claude something like: *"Here's a drive from my Ford Freestyle. Analyse DPF regeneration, boost and fuel use."*

**Delete saved recordings** removes everything stored in the app on this phone (it asks first). Share anything you want to keep before deleting.

---

## Files

| File | What it does |
|---|---|
| `index.html`, `css/style.css` | The screen |
| `js/app.js` | Connects the buttons to everything below (UI only) |
| `js/safety.js` | **Read-only allowlist**: every command is checked here |
| `js/ble-transport.js` | Web Bluetooth: finds RX/TX characteristics, 20-byte writes |
| `js/demo-transport.js` | Fake ELM327 diesel car (Demo car button), including a DPF regen |
| `js/elm327.js` | One command at a time, waits for `>`, timeouts, init sequence |
| `js/obd-parse.js` | Cleans replies, multi-ECU / multi-frame CAN, K-line, DTCs, readiness, VIN |
| `js/pids.js` | Names, units and SAE J1979 formulas for all standard PIDs |
| `js/discovery.js` | The discovery scan |
| `js/recorder.js` | The recording loop (fast group + rolling full sweep) |
| `js/storage.js` | IndexedDB (data saved on the phone) |
| `js/export.js`, `js/share.js` | CSV, JSON summary, share/download |
| `js/cars.js` | Car profiles and known quirks (e.g. Quanto MAF fault) |
| `tests/run-tests.js` | Automated tests (run with Node) |

For a future live dashboard, reuse `Elm327`, `Recorder` (its `onRows` callback gives every
new value) and `pids.js`. Only `app.js` is UI-specific.

### CSV format (long format, one row per value)
`timestamp_ms, iso_time_local, elapsed_s, ecu_header, mode, pid, name, value, unit, raw_hex`

Multi-value PIDs (70 boost, 78/79 EGT, 7A/7B DPF, 7C DPF temperature…) produce one row per
value, with the sub-name after a colon, e.g. `Diesel particulate filter (DPF) temperature: Bank 1 inlet`.
If a PID can't be decoded, `value` is empty and `raw_hex` still has the bytes.

---

## Running the tests (on the laptop)

```powershell
node tests/run-tests.js
```

## Updating the website later

The site is served by **GitHub Pages** from the `main` branch of the
[`obd-data-receiver`](https://github.com/NeX0z/obd-data-receiver) repository:
**https://nex0z.github.io/obd-data-receiver/**
No tools need to be installed: updates are uploaded through the github.com website.

1. Edit the files in this folder on the laptop (or have Claude edit them).
   Bump `APP_VERSION` in `js/app.js` (e.g. 1.0.0 → 1.0.1) so you can see on the phone that the update arrived.
2. Run the tests: `node tests/run-tests.js`
3. On github.com, open your `obd-data-receiver` repository.
   - For a file in the main folder (e.g. `index.html`): click **Add file → Upload files**, drag the file in, then **Commit changes**.
   - For a file inside a folder (e.g. `js/app.js`): first click into the `js` folder on GitHub, then **Add file → Upload files**, drag the file in, then **Commit changes**.
   A file with the same name is replaced by the new one.
4. Wait 1–2 minutes, then reload the page on the phone. If you still see the old version,
   close the tab and open the link again. Check the version number at the bottom of the page.

Small fix without the laptop? On github.com, open the file, tap the ✏️ pencil icon, edit, then **Commit changes**.
