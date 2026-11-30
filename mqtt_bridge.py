"""
mqtt_bridge.py – Group 31 dashboard bridge

Browsers can't talk to the UCL broker directly (it only has plain MQTT on port 1883).
This one program does everything on YOUR laptop:

  1. Serves the dashboard website at  http://localhost:8000
  2. Connects to the UCL broker with MQTT (port 1883)
  3. Passes messages between the two over a local WebSocket (ws://127.0.0.1:8765)

      ESP32 ⇄ UCL broker (MQTT 1883) ⇄ this bridge ⇄ browser dashboard

Run it (on UCL Wi-Fi / VPN) from the dashboard folder:
    python3 -m pip install "paho-mqtt>=2,<3" "websockets>=13,<17"
    python3 mqtt_bridge.py
Then open  http://localhost:8000   (stop it with Ctrl + C)

Testing off-campus only: you can give a different broker, e.g.
    python3 mqtt_bridge.py broker.hivemq.com

Messages between the browser and this bridge are small JSON "frames":
    {"topic": "group31/bioreactor/telemetry", "payload": "<the MQTT message text>"}
The bridge also sends {"topic": "_bridge/status", "payload": "{\"ucl\": true}"} so the
dashboard can show whether the bridge itself is connected to the broker.
"""

import asyncio
import functools
import http.server
import json
import logging
import os
import sys
import threading
import uuid

import paho.mqtt.client as mqtt
from websockets.asyncio.server import serve, broadcast

# ---------- SETTINGS ----------
BROKER = sys.argv[1] if len(sys.argv) > 1 else "engf0001.cs.ucl.ac.uk"
BROKER_PORT = 1883
WEB_PORT = 8000            # the dashboard website
WS_PORT = 8765             # the browser ⇄ bridge connection

TOPIC_TELEMETRY = "group31/bioreactor/telemetry"
TOPIC_ALERTS = "group31/bioreactor/alerts"
TOPIC_SETPOINTS = "group31/bioreactor/setpoints/set"
TOPIC_SIMULATOR = "bioreactor_sim/+/telemetry/summary"   # module simulator (+ = any stream)
STATUS_TOPIC = "_bridge/status"

RANGES = {"temp": (25, 35), "ph": (3, 7), "rpm": (500, 1500)}   # same as the ESP32 and dashboard

# Only pages served by this bridge may connect (protects against other websites)
ALLOWED_ORIGINS = [f"http://localhost:{WEB_PORT}", f"http://127.0.0.1:{WEB_PORT}"]
logging.getLogger("websockets").setLevel(logging.CRITICAL)   # hide scary tracebacks for rejected pages

browsers = set()           # dashboards currently connected
broker_ok = False          # is the bridge connected to the broker right now?
loop = None                # the asyncio event loop (set in main)


# ---------- SENDING TO BROWSERS ----------
def frame(topic, payload_text):
    return json.dumps({"topic": topic, "payload": payload_text})


def status_frame():
    return frame(STATUS_TOPIC, json.dumps({"ucl": broker_ok}))


def send_to_browsers(text):
    """Called from the MQTT thread – hand the work to the asyncio loop safely."""
    if loop is not None:
        loop.call_soon_threadsafe(broadcast, browsers, text)


# ---------- MQTT (bridge ⇄ broker) ----------
def on_connect(client, userdata, flags, reason_code, properties):
    global broker_ok
    if reason_code == 0:
        broker_ok = True
        client.subscribe([(TOPIC_TELEMETRY, 0), (TOPIC_ALERTS, 0), (TOPIC_SIMULATOR, 0)])
        print(f"✓ Connected to MQTT broker {BROKER}:{BROKER_PORT}")
    else:
        broker_ok = False
        print("✖ MQTT connection refused:", reason_code)
    send_to_browsers(status_frame())


def on_disconnect(client, userdata, flags, reason_code, properties):
    global broker_ok
    broker_ok = False
    print("✖ Lost connection to the MQTT broker – retrying…")
    send_to_browsers(status_frame())


def on_message(client, userdata, message):
    text = message.payload.decode("utf-8", errors="replace")
    send_to_browsers(frame(message.topic, text))


mqttc = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                    client_id=f"group31_bridge_{uuid.uuid4().hex[:8]}")
mqttc.on_connect = on_connect
mqttc.on_disconnect = on_disconnect
mqttc.on_message = on_message
mqttc.reconnect_delay_set(min_delay=1, max_delay=30)


# ---------- SETPOINTS FROM THE BROWSER ----------
def valid_setpoints(data):
    """Same checks as the ESP32: only temp/ph/rpm, numbers, inside the allowed ranges."""
    if not isinstance(data, dict) or not data:
        return False
    for key, value in data.items():
        if key not in RANGES or isinstance(value, bool) or not isinstance(value, (int, float)):
            return False
        low, high = RANGES[key]
        if not low <= value <= high:
            return False
    return True


def handle_from_browser(text):
    try:
        msg = json.loads(text)
        topic, payload = msg["topic"], msg["payload"]
        data = json.loads(payload)
    except (ValueError, KeyError, TypeError):
        print("Ignored a badly formatted message from the browser")
        return
    if topic != TOPIC_SETPOINTS:                 # the browser may ONLY send setpoints
        print("Ignored browser message for topic", topic)
        return
    if not valid_setpoints(data):
        print("Rejected invalid setpoints:", data)
        return
    if not broker_ok:
        print("Not connected to the broker – setpoints NOT sent:", data)
        return
    mqttc.publish(TOPIC_SETPOINTS, json.dumps(data), qos=1, retain=False)
    print("→ Setpoints sent:", data)


# ---------- WEBSOCKET (browser ⇄ bridge) ----------
async def handle_browser(websocket):
    browsers.add(websocket)
    print(f"Dashboard connected ({len(browsers)} open)")
    try:
        await websocket.send(status_frame())     # tell it straight away whether the broker is up
        async for text in websocket:
            handle_from_browser(text)
    except Exception:
        pass                                     # browser tab closed – nothing to do
    finally:
        browsers.discard(websocket)
        print(f"Dashboard disconnected ({len(browsers)} open)")


# ---------- WEBSITE (serves index.html, style.css, app.js) ----------
class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):        # keep the terminal tidy
        pass

    def end_headers(self):                       # always load the newest app.js (no old cached copy)
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def start_website():
    folder = os.path.dirname(os.path.abspath(__file__))
    handler = functools.partial(QuietHandler, directory=folder)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", WEB_PORT), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


# ---------- START EVERYTHING ----------
async def main():
    global loop
    loop = asyncio.get_running_loop()

    try:
        start_website()
    except OSError:
        print(f"✖ Port {WEB_PORT} is already in use – close the other web server "
              f"(e.g. 'python -m http.server') and try again.")
        return

    mqttc.connect_async(BROKER, BROKER_PORT, keepalive=30)   # keeps retrying if the broker is unreachable
    mqttc.loop_start()

    async with serve(handle_browser, "127.0.0.1", WS_PORT, origins=ALLOWED_ORIGINS):
        print(f"Dashboard:  http://localhost:{WEB_PORT}")
        print(f"Bridge:     ws://127.0.0.1:{WS_PORT}")
        print(f"Broker:     {BROKER}:{BROKER_PORT} (connecting…)")
        print("Press Ctrl + C to stop.")
        await asyncio.Future()                   # run forever


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        mqttc.loop_stop()
        mqttc.disconnect()
