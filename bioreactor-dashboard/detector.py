"""
detector.py – Group 31 fault detector (Data Analysis subsystem)
STEP D1: connect to the UCL broker and print the module simulator's data.

Run (on UCL Wi-Fi / VPN):   python3 detector.py      Stop: Ctrl + C
"""

import json
import uuid
import paho.mqtt.client as mqtt

# ---------- SETTINGS ----------
BROKER = "engf0001.cs.ucl.ac.uk"
PORT = 1883

# Which simulator stream to read: "nofaults", "single_fault", "three_faults" or "variable_setpoints"
STREAM = "nofaults"
TOPIC = f"bioreactor_sim/{STREAM}/telemetry/summary"


# ---------- WHAT WE PULL OUT OF EACH MESSAGE ----------
# The simulator message is nested, e.g. {"temperature_C": {"mean": 30.1}, "setpoints": {...}, ...}
def read_message(data):
    sp = data.get("setpoints", {})
    act = data.get("actuators_avg", {})
    faults = data.get("faults", {}).get("last_active") or []    # the TRUE fault labels (for scoring only)
    return {
        "temp": data["temperature_C"]["mean"],
        "ph": data["pH"]["mean"],
        "rpm": data["rpm"]["mean"],
        "sp_temp": sp.get("temperature_C"),
        "sp_ph": sp.get("pH"),
        "sp_rpm": sp.get("rpm"),
        "heater": act.get("heater_pwm"),
        "acid": act.get("acid_pwm"),
        "base": act.get("base_pwm"),
        "fault_label": ", ".join(faults) if faults else "none",
    }


# ---------- MQTT ----------
def on_connect(client, userdata, flags, reason_code, properties):
    if reason_code == 0:
        print("Connected to UCL broker – reading", TOPIC)
        client.subscribe(TOPIC)
    else:
        print("Connection failed:", reason_code)


def on_message(client, userdata, message):
    try:
        r = read_message(json.loads(message.payload))
    except (ValueError, KeyError, TypeError):
        print("Couldn't read a message – skipped")
        return
    print(f"temp {r['temp']:.2f} (sp {r['sp_temp']})  |  pH {r['ph']:.2f} (sp {r['sp_ph']})  |  "
          f"rpm {r['rpm']:.0f} (sp {r['sp_rpm']})  |  heater {r['heater']:.2f}  |  fault: {r['fault_label']}")


client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"group31_detector_{uuid.uuid4().hex[:6]}")
client.on_connect = on_connect
client.on_message = on_message
client.connect(BROKER, PORT, keepalive=30)

try:
    client.loop_forever()          # wait for messages until Ctrl + C
except KeyboardInterrupt:
    print("\nStopped.")
    client.disconnect()
