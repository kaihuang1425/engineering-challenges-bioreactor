# fake_esp32.py – pretends to be the ESP32 for testing Ebaad's dashboard
import json, random, time, uuid
import paho.mqtt.client as mqtt

BROKER, PORT = "engf0001.cs.ucl.ac.uk", 1883
TELEMETRY = "group31/bioreactor/telemetry"
SETPOINTS = "group31/bioreactor/setpoints/set"
ALERTS = "group31/bioreactor/alerts"
RANGES = {"temp": (25, 35), "ph": (3, 7), "rpm": (500, 1500)}

sp = {"temp": 30.0, "ph": 5.0, "rpm": 1000.0}     # setpoints
val = {"temp": 27.0, "ph": 5.4, "rpm": 600.0}     # current values (start away from setpoints)

def on_connect(client, userdata, flags, reason_code, properties):
    print("Connected to UCL broker" if reason_code == 0 else f"Connection failed: {reason_code}")
    client.subscribe(SETPOINTS, qos=1)

def on_message(client, userdata, msg):
    try:
        data = json.loads(msg.payload)
    except ValueError:
        print("Ignored bad setpoint JSON"); return
    for key, value in data.items():
        if key in RANGES and isinstance(value, (int, float)) and RANGES[key][0] <= value <= RANGES[key][1]:
            sp[key] = float(value)
    print("New setpoints:", sp)

client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"group31_fake_{uuid.uuid4().hex[:6]}")
client.on_connect = on_connect
client.on_message = on_message
client.connect(BROKER, PORT, keepalive=30)
client.loop_start()

t = 0
try:
    while True:
        t += 1
        for k in val:                                   # move 5% closer to the setpoint each second
            val[k] += (sp[k] - val[k]) * 0.05
        msg = {
            "temp": round(val["temp"] + random.uniform(-0.1, 0.1), 2),
            "ph": round(val["ph"] + random.uniform(-0.02, 0.02), 2),
            "rpm": round(val["rpm"] + random.uniform(-8, 8)),
            "heater": 0.6 if val["temp"] < sp["temp"] else 0.3,
            "motor": round(val["rpm"] / 1500, 2),
            "acid": 0.5 if val["ph"] > sp["ph"] + 0.1 else 0,
            "base": 0.5 if val["ph"] < sp["ph"] - 0.1 else 0,
            "sp_temp": sp["temp"], "sp_ph": sp["ph"], "sp_rpm": round(sp["rpm"]),
        }
        client.publish(TELEMETRY, json.dumps(msg))
        print(msg)
        if t % 30 == 0:                                 # a test alert every 30 seconds
            client.publish(ALERTS, json.dumps({"subsystem": "temperature", "level": "alarm",
                                               "message": "TEST alert from fake_esp32.py"}))
            print("Sent test alert")
        time.sleep(1)
except KeyboardInterrupt:
    print("Stopped")
finally:
    client.loop_stop()
    client.disconnect()
