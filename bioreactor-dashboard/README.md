# Group 31 – Bioreactor dashboard

Browser dashboard for our connected bioreactor: live readings, graphs, setpoint control and one table of all errors.

```
ESP32 ⇄ UCL broker (MQTT, port 1883) ⇄ mqtt_bridge.py (your laptop) ⇄ browser dashboard
```
Browsers can't use plain MQTT on port 1883, so `mqtt_bridge.py` runs on the same laptop. It serves the website **and** passes messages between the browser and the UCL broker.

## Files
| File | What it is |
|---|---|
| `index.html` | Page layout (Monitor / Control / Errors tabs) |
| `style.css` | Look and layout |
| `app.js` | All dashboard logic – settings are in `CONFIG` at the top |
| `mqtt_bridge.py` | Serves the website + links the browser to the UCL broker |
| `fake_esp32.py` | Pretends to be the ESP32 (sends data, applies setpoints) for testing without hardware |
| `detector.py` | Fault detector – work in progress (currently reads the module simulator) |

## Run it – live data (on UCL Wi-Fi / VPN)
```bash
python3 -m pip install "paho-mqtt>=2,<3" "websockets>=13,<17"   # first time only
python3 mqtt_bridge.py
```
Open **http://localhost:8000** (not by double-clicking the file). The header should show **● Live (UCL)**.
No hardware? In a second terminal run `python3 fake_esp32.py`.

## Run it – fake data (anywhere, no broker)
Set `FAKE_DATA: true` in `app.js`, then:
```bash
python3 -m http.server 8000
```
Open **http://localhost:8000**.

## Pages
- **Monitor** – tiles (✓ OK / ⚠ HIGH / ⚠ LOW after 3 s out of range), actuator power, graphs with elapsed time from 0:00. Zoom: time window buttons (x-axis) and Y min/max boxes (y-axis). ⬇ CSV downloads the data log.
- **Control** – current setpoints, new values (range-checked, confirm popup for big jumps), status ⏳ / ✓ Confirmed / ⚠ Not confirmed.
- **Errors** – every problem in one table: out of range, fault detector alerts, unconfirmed setpoints, connection problems. Red badge = new errors.

## MQTT contract (keep these names)
| Topic | From → to | Example |
|---|---|---|
| `group31/bioreactor/telemetry` | ESP32 → all, every 1 s | `{"temp":29.8,"ph":5.2,"rpm":998,"heater":0.45,"motor":0.5,"acid":0,"base":0,"sp_temp":30,"sp_ph":5,"sp_rpm":1000}` |
| `group31/bioreactor/setpoints/set` | dashboard → ESP32 | `{"temp":31.5}` (only changed keys) |
| `group31/bioreactor/alerts` | fault detector → dashboard | `{"subsystem":"pH","message":"..."}` |

`heater/motor/acid/base` are 0–1 (not %). `sp_*` must be the setpoints the device has applied – that's how the dashboard shows ✓ Confirmed.
Ranges: temp 25–35 °C, pH 3–7, rpm 500–1500. The Nano firmware must also clamp and ramp – the dashboard alone isn't a safety system.

To view the module simulator instead of our bioreactor, set `SIM_STREAM` in `app.js` to `"nofaults"`, `"single_fault"`, `"three_faults"` or `"variable_setpoints"`.

## Troubleshooting
| Header shows | Meaning / fix |
|---|---|
| ✖ Bridge off | `mqtt_bridge.py` isn't running on this laptop |
| ⚠ UCL broker down | Bridge running but can't reach UCL – check Wi-Fi / VPN |
| ● Live (UCL) but no numbers | Nothing is publishing telemetry – start the ESP32 or `fake_esp32.py` |
| ✖ Open http://localhost:8000 | You double-clicked the file – use the address instead |
