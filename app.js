// =============================================================
// app.js – Group 31 dashboard
// STEP 9 (new tracker): live data via mqtt_bridge.py + option to view the module simulator
// Press F12 → Console to see messages and errors.
// =============================================================


// ---------- 1. SETTINGS (change things here) ----------
const CONFIG = {
  FAKE_DATA: false,                             // true = make up data (no bridge needed), false = live data

  // The browser connects to mqtt_bridge.py on THIS laptop; the bridge talks MQTT to the UCL broker.
  BROKER_URL: "ws://127.0.0.1:8765",

  TOPIC_TELEMETRY: "group31/bioreactor/telemetry",

  // "" = show OUR bioreactor. To watch the module simulator instead, put one of:
  // "nofaults", "single_fault", "three_faults", "variable_setpoints"
  SIM_STREAM: "",
  TOPIC_SETPOINTS: "group31/bioreactor/setpoints/set",   // where new setpoints are sent
  TOPIC_ALERTS: "group31/bioreactor/alerts",              // where the Python fault detector sends alerts
  MAX_ALERTS: 50,                                         // keep the newest 50 alerts on screen
  MAX_POINTS: 300,                              // graph window: 300 points = 5 min at 1 per second
  CONFIRM_TIMEOUT_MS: 10000,                    // warn if a setpoint isn't confirmed within 10 s
  MAX_LOG_ROWS: 36000,                          // rows kept for the CSV (36000 = 10 hours at 1 per second)
  STALE_AFTER_MS: 5000,                         // warn if no new data for 5 s

  // min/max = allowed setpoints, tol = how far from the setpoint is still OK,
  // dp = decimal places to show, maxStep = ask "are you sure?" for bigger jumps
  RANGES: {
    temp: { label: "Temperature",   min: 25,  max: 35,   tol: 0.5, dp: 1, maxStep: 3 },
    ph:   { label: "pH",            min: 3,   max: 7,    tol: 0.2, dp: 2, maxStep: 1 },
    rpm:  { label: "Stirrer speed", min: 500, max: 1500, tol: 20,  dp: 0, maxStep: 300 }
  }
};
const KEYS = ["temp", "ph", "rpm"];   // the three things we show
const charts = {};                    // the three graphs, filled in by makeChart()
let latest = {};                      // the most recent message (used to know the current setpoints)
let socket = null;                    // the WebSocket connection to mqtt_bridge.py
let uclConnected = false;             // is the bridge itself connected to the UCL broker?
const pending = {};                   // setpoints sent but not yet confirmed, e.g. { rpm: {value:1200, time:...} }
const log = [];                       // every message, saved as rows for the CSV file
let lastMessageTime = 0;              // when the last message arrived (0 = never)


// ---------- 2. SMALL HELPERS ----------
// Find an element on the page by its id
function $(id) {
  return document.getElementById(id);
}

// Turn x into a number, or null if it's missing / not a number
function num(x) {
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

// Show a number with dp decimal places, or "--" if there is no number
function fmt(v, dp) {
  return v === null ? "--" : v.toFixed(dp);
}


// ---------- 3. READ A MESSAGE (the ONE place that knows the field names) ----------
// Expects: {"temp":29.8,"ph":5.2,"rpm":998,"heater":0.45,"motor":0.5,
//           "acid":0,"base":0,"sp_temp":30,"sp_ph":5,"sp_rpm":1000}
function parseTelemetry(raw) {
  // Format A – our team's flat format (ESP32)
  if (raw.temp !== undefined) {
    return {
      temp: num(raw.temp), ph: num(raw.ph), rpm: num(raw.rpm),
      heater: num(raw.heater), motor: num(raw.motor), acid: num(raw.acid), base: num(raw.base),
      sp_temp: num(raw.sp_temp), sp_ph: num(raw.sp_ph), sp_rpm: num(raw.sp_rpm),
      fault: ""
    };
  }

  // Format B – the module simulator's nested format:
  // {"temperature_C":{"mean":..}, "pH":{"mean":..}, "rpm":{"mean":..},
  //  "actuators_avg":{"heater_pwm":..}, "setpoints":{"temperature_C":..}, "faults":{"last_active":[..]}}
  if (raw.temperature_C !== undefined) {
    const act = raw.actuators_avg || {};
    const sp = raw.setpoints || {};
    const active = raw.faults ? raw.faults.last_active : null;     // the simulator's true fault label(s)
    return {
      temp: num(raw.temperature_C.mean), ph: num(raw.pH && raw.pH.mean), rpm: num(raw.rpm && raw.rpm.mean),
      heater: num(act.heater_pwm), motor: num(act.motor_pwm), acid: num(act.acid_pwm), base: num(act.base_pwm),
      sp_temp: num(sp.temperature_C), sp_ph: num(sp.pH), sp_rpm: num(sp.rpm),
      fault: Array.isArray(active) ? active.join(", ") : (active || "")
    };
  }

  return null;                                  // unknown format
}

// Which telemetry topic are we showing? Our bioreactor, or one simulator stream
function shownTopic() {
  return CONFIG.SIM_STREAM
    ? "bioreactor_sim/" + CONFIG.SIM_STREAM + "/telemetry/summary"
    : CONFIG.TOPIC_TELEMETRY;
}


// ---------- 4. EVERY MESSAGE ARRIVES HERE (fake now, real MQTT later) ----------
function onMessage(topic, text) {
  let obj;
  try {
    obj = JSON.parse(text);                     // text → JavaScript object
  } catch (e) {
    console.warn("Not JSON, ignored:", text);
    return;
  }

  // Alerts go to the alerts list
  if (topic === CONFIG.TOPIC_ALERTS) {
    addAlert(obj);
    return;
  }

  // Ignore telemetry from the source we're NOT showing (the bridge forwards both)
  if (topic !== shownTopic()) return;

  const r = parseTelemetry(obj);
  if (r === null) {
    console.warn("Unknown message format:", obj);
    return;
  }
  handleTelemetry(r);
}

function handleTelemetry(r) {
  latest = r;                                     // remember it
  lastMessageTime = Date.now();
  const time = new Date().toLocaleTimeString();   // e.g. "12:34:56" for the graph's x-axis
  for (const key of KEYS) {
    updateTile(key, r[key], r["sp_" + key]);    // e.g. updateTile("temp", 29.8, 30)
    addPoint(key, time, r[key], r["sp_" + key]);
  }
  updateActuators(r);
  checkConfirmed(r);
  logRow(r);
}


// ---------- 5. UPDATE THE PAGE ----------
function updateTile(key, value, sp) {
  const R = CONFIG.RANGES[key];
  $("val-" + key).textContent = fmt(value, R.dp);
  $("sp-" + key).textContent = fmt(sp, R.dp);

  // Is the value close enough to the setpoint?
  let text = "✓ OK";
  let alarm = false;
  if (value === null) {
    text = "– no data";
  } else if (sp !== null && value > sp + R.tol) {
    text = "⚠ HIGH";
    alarm = true;
  } else if (sp !== null && value < sp - R.tol) {
    text = "⚠ LOW";
    alarm = true;
  }
  $("st-" + key).textContent = text;
  $("tile-" + key).classList.toggle("alarm", alarm);   // yellow tile when out of range
}

function updateActuators(r) {
  // PWM comes as 0–1, so ×100 to show a percentage
  const pct = x => (x === null ? "–" : Math.round(x * 100) + "%");
  let text = `Heater ${pct(r.heater)} · Motor ${pct(r.motor)} · Acid pump ${pct(r.acid)} · Base pump ${pct(r.base)}`;
  if (CONFIG.SIM_STREAM) text += ` · Simulator fault label: ${r.fault || "none"}`;
  $("actuators").textContent = text;
}


// ---------- ALERTS from the Python fault detector ----------
// Expects: {"time":"14:03:22","subsystem":"temperature","level":"alarm","message":"..."}
function addAlert(a) {
  const list = $("alerts");

  // Remove the "No alerts yet" line the first time
  const first = list.firstElementChild;
  if (first && first.classList.contains("muted")) first.remove();

  const li = document.createElement("li");
  const time = a.time || new Date().toLocaleTimeString();
  // textContent (not innerHTML) = shown as plain text, so a bad message can't break the page
  li.textContent = `⚠ ${time} – ${a.subsystem || "system"}: ${a.message || "(no message)"}`;
  list.prepend(li);                                   // newest at the top

  while (list.children.length > CONFIG.MAX_ALERTS) {  // keep the list short
    list.lastElementChild.remove();
  }
  console.log("Alert received:", a);
}


// ---------- DATA LOG + CSV DOWNLOAD ----------
// Save one row per message (kept in browser memory – lost if the tab is closed)
function logRow(r) {
  log.push([new Date().toISOString(), r.temp, r.ph, r.rpm,
            r.sp_temp, r.sp_ph, r.sp_rpm, r.heater, r.motor, r.acid, r.base]);
  if (log.length > CONFIG.MAX_LOG_ROWS) log.shift();     // drop the oldest row
}

// Turn the log into a CSV file and download it
function downloadCSV() {
  const header = "time,temp_C,pH,rpm,sp_temp,sp_ph,sp_rpm,heater,motor,acid,base";
  const lines = log.map(row => row.map(v => (v === null ? "" : v)).join(","));
  const text = header + "\n" + lines.join("\n");

  const blob = new Blob([text], { type: "text/csv" });   // a file in memory
  const link = document.createElement("a");               // an invisible download link
  link.href = URL.createObjectURL(blob);
  link.download = "bioreactor_log_" + new Date().toISOString().replace(/[:.]/g, "-") + ".csv";
  link.click();                                           // "click" it to download
  console.log("CSV downloaded with", log.length, "rows");
}

// Show how old the latest data is, and warn if it has stopped
function updateDataAge() {
  if (lastMessageTime === 0) return;                      // no data yet
  const ageMs = Date.now() - lastMessageTime;
  const ageS = Math.round(ageMs / 1000);
  if (ageMs > CONFIG.STALE_AFTER_MS) {
    $("age").textContent = `⚠ No new data for ${ageS} s`;
    $("age").style.color = "#a00";
    $("age").style.fontWeight = "bold";
  } else {
    $("age").textContent = `Last data ${ageS} s ago`;
    $("age").style.color = "";
    $("age").style.fontWeight = "";
  }
}


// ---------- CONNECTION TO THE BRIDGE ----------
// Show the connection state in the top bar
function setConn(text, isBad) {
  $("conn").textContent = text;
  $("conn").style.background = isBad ? "#ffe0e0" : "";
  $("conn").style.borderColor = isBad ? "#b00" : "";
}

// Connect to mqtt_bridge.py. Every frame from it looks like:
//   {"topic": "group31/bioreactor/telemetry", "payload": "<the MQTT message text>"}
function connectMqtt() {
  // The bridge only accepts the page when it's opened from http://localhost:8000
  if (location.protocol === "file:") {
    setConn("✖ Open http://localhost:8000 instead of double-clicking the file", true);
    return;
  }
  setConn("… connecting to bridge", false);
  socket = new WebSocket(CONFIG.BROKER_URL);

  socket.onopen = () => {
    console.log("Connected to bridge at", CONFIG.BROKER_URL);
    setConn("… bridge OK, waiting for UCL broker", true);
  };

  socket.onmessage = event => {
    let frame;
    try {
      frame = JSON.parse(event.data);
    } catch (e) {
      console.warn("Bad frame from bridge:", event.data);
      return;
    }

    // Status from the bridge: is it connected to the UCL broker?
    if (frame.topic === "_bridge/status") {
      uclConnected = JSON.parse(frame.payload).ucl === true;
      if (uclConnected) setConn("● Connected to UCL broker", false);
      else setConn("⚠ Bridge running, but NOT connected to UCL broker", true);
      return;
    }

    // Everything else is a normal MQTT message → the same onMessage() as the fake data
    onMessage(frame.topic, frame.payload);
  };

  // If the bridge stops (or isn't started yet), keep trying every 2 seconds
  socket.onclose = () => {
    uclConnected = false;
    setConn("✖ Bridge not running – start mqtt_bridge.py", true);
    setTimeout(connectMqtt, 2000);
  };
}


// ---------- 6. GRAPHS (Chart.js) ----------
// Each graph has 4 lines: measured value, setpoint, and the top/bottom of the "OK" band
function makeChart(key) {
  const R = CONFIG.RANGES[key];
  charts[key] = new Chart($("chart-" + key), {
    type: "line",
    data: {
      labels: [],                         // the times along the bottom
      datasets: [
        { label: R.label,    data: [], borderColor: "#333333", borderWidth: 2,   pointRadius: 0 },
        { label: "Setpoint", data: [], borderColor: "#1a5fb4", borderWidth: 1.5, pointRadius: 0, borderDash: [6, 4] },
        { label: "+ tolerance", data: [], borderColor: "#999999", borderWidth: 1, pointRadius: 0, borderDash: [2, 3] },
        { label: "- tolerance", data: [], borderColor: "#999999", borderWidth: 1, pointRadius: 0, borderDash: [2, 3] }
      ]
    },
    options: {
      animation: false,                   // no animation = smoother live updates
      responsive: true,
      maintainAspectRatio: false,         // fill the 220px box from style.css
      scales: { x: { ticks: { maxTicksLimit: 6 } } }
    }
  });
}

// Add one new point to a graph, and drop the oldest if there are too many
function addPoint(key, time, value, sp) {
  const c = charts[key];
  if (!c) return;                         // graph missing (e.g. Chart.js didn't load) – tiles still work
  const tol = CONFIG.RANGES[key].tol;

  c.data.labels.push(time);
  c.data.datasets[0].data.push(value);
  c.data.datasets[1].data.push(sp);
  c.data.datasets[2].data.push(sp === null ? null : sp + tol);
  c.data.datasets[3].data.push(sp === null ? null : sp - tol);

  if (c.data.labels.length > CONFIG.MAX_POINTS) {   // keep only the last 5 minutes
    c.data.labels.shift();
    c.data.datasets.forEach(d => d.data.shift());
  }
  c.update("none");                       // redraw the graph
}


// ---------- 7. SETPOINT FORM: check → send ----------
function sendSetpoints(event) {
  event.preventDefault();                 // stop the form from reloading the page
  const msg = {};                         // what we will send, e.g. {"rpm":1200}
  const errors = [];

  for (const key of KEYS) {
    const box = $("in-" + key);
    if (box.value.trim() === "") continue;            // empty box = keep current value

    const v = Number(box.value);
    const R = CONFIG.RANGES[key];

    // 1) Is it inside the allowed range?
    if (!Number.isFinite(v) || v < R.min || v > R.max) {
      errors.push(`${R.label} must be between ${R.min} and ${R.max}`);
      continue;
    }

    // 2) Is it a big jump from the current setpoint? Ask first.
    const current = latest["sp_" + key];
    if (current != null && Math.abs(v - current) > R.maxStep) {
      const ok = confirm(`${R.label}: ${current} → ${v} is a big change.\n` +
                         `The Nano should ramp up gradually. Send anyway?`);
      if (!ok) continue;
    }

    msg[key] = v;
  }

  if (errors.length > 0) {
    $("form-msg").textContent = "✖ Not sent: " + errors.join("; ");
    return;
  }
  if (Object.keys(msg).length === 0) {
    $("form-msg").textContent = "Nothing to send – type a value first.";
    return;
  }

  if (publishSetpoints(msg)) {
    $("form-msg").textContent = "Sent: " + JSON.stringify(msg);

    // Remember what we sent, and show "waiting" on each tile we changed
    for (const key of KEYS) {
      if (msg[key] === undefined) continue;
      pending[key] = { value: msg[key], time: Date.now() };
      $("state-" + key).textContent = `⏳ Sent ${msg[key]} – waiting for the bioreactor to confirm`;
    }
  }
}

// Has the bioreactor applied what we sent?
// The device reports its CURRENT setpoints in every message (sp_temp, sp_ph, sp_rpm).
// If that matches what we sent → confirmed. If not after 10 s → warning.
function checkConfirmed(r) {
  for (const key of KEYS) {
    const p = pending[key];
    if (!p) continue;                                  // nothing waiting for this one

    const reported = r["sp_" + key];
    if (reported != null && Math.abs(reported - p.value) < 0.01) {
      $("state-" + key).textContent = `✓ Confirmed by bioreactor: ${reported}`;
      delete pending[key];                             // finished waiting
    } else if (Date.now() - p.time > CONFIG.CONFIRM_TIMEOUT_MS) {
      $("state-" + key).textContent = "⚠ Not confirmed after 10 s – is the bioreactor online?";
    }
  }
}

// Send the setpoints: to the fake bioreactor, or to the bridge (which sends them to UCL)
function publishSetpoints(msg) {
  const text = JSON.stringify(msg);

  if (CONFIG.FAKE_DATA) {
    console.log("[fake] would send to", CONFIG.TOPIC_SETPOINTS, text);
    fake.applySetpoints(msg);
    return true;
  }
  if (!socket || socket.readyState !== WebSocket.OPEN || !uclConnected) {
    $("form-msg").textContent = "✖ Not connected to the UCL broker – nothing sent.";
    return false;
  }
  socket.send(JSON.stringify({ topic: CONFIG.TOPIC_SETPOINTS, payload: text }));
  console.log("Sent to", CONFIG.TOPIC_SETPOINTS, text);
  return true;
}


// ---------- 8. FAKE DATA (pretends to be the ESP32) ----------
const fake = {
  t: 0,                                  // seconds since start
  sp:  { temp: 30, ph: 5, rpm: 1000 },   // setpoints
  val: { temp: 27, ph: 5.4, rpm: 600 },  // start away from the setpoints, like a real start-up

  tick() {
    this.t++;
    // move each value 5% closer to its setpoint (like a controller would)
    for (const k of KEYS) {
      this.val[k] += (this.sp[k] - this.val[k]) * 0.05;
    }
    const noise = size => (Math.random() - 0.5) * size;   // small random wobble

    const msg = {
      temp: +(this.val.temp + noise(0.2)).toFixed(2),
      ph:   +(this.val.ph + noise(0.04)).toFixed(2),
      rpm:  Math.round(this.val.rpm + noise(16)),
      heater: this.val.temp < this.sp.temp ? 0.6 : 0.3,
      motor:  0.4,
      acid:   this.val.ph > this.sp.ph + 0.1 ? 0.5 : 0,
      base:   0,
      sp_temp: this.sp.temp, sp_ph: this.sp.ph, sp_rpm: this.sp.rpm
    };

    // Every 2 minutes: a short temperature spike, to test the ⚠ HIGH tile
    if (this.t % 120 === 60) msg.temp += 2;

    // Send it through the SAME path a real MQTT message will use
    onMessage(CONFIG.TOPIC_TELEMETRY, JSON.stringify(msg));

    // One second after the spike: a pretend alert from the fault detector
    if (this.t % 120 === 61) this.alert("FAKE test alert – temperature score above 3.5");
  },

  // Pretend the Python fault detector sent an alert
  alert(message) {
    onMessage(CONFIG.TOPIC_ALERTS, JSON.stringify({
      time: new Date().toLocaleTimeString(),
      subsystem: "temperature",
      level: "alarm",
      message: message
    }));
  },

  // Pretend the bioreactor receives new setpoints and applies them after 1.5 s
  applySetpoints(msg) {
    setTimeout(() => Object.assign(this.sp, msg), 1500);
  }
};


// ---------- 9. START ----------
function start() {
  console.log("Dashboard starting. FAKE_DATA =", CONFIG.FAKE_DATA);

  // Make the three graphs (only if the Chart.js library loaded from the internet)
  if (typeof Chart !== "undefined") {
    for (const key of KEYS) makeChart(key);
  } else {
    console.error("Chart.js did not load – are you online? Tiles will still work.");
  }

  // When the form's button is pressed, run sendSetpoints()
  $("sp-form").addEventListener("submit", sendSetpoints);

  // The module simulator can't be controlled, so the form is switched off in simulator mode
  if (CONFIG.SIM_STREAM) {
    $("sp-form").querySelector("button").disabled = true;
    $("form-msg").textContent = "Viewing module simulator “" + CONFIG.SIM_STREAM + "” – setpoints are read-only.";
  }

  // CSV button
  $("csv-btn").addEventListener("click", downloadCSV);

  // Every second: check confirmations (in case messages stop) and update the data age
  setInterval(() => {
    checkConfirmed(latest);
    updateDataAge();
  }, 1000);

  if (CONFIG.FAKE_DATA) {
    $("conn").textContent = "● FAKE DATA";
    setInterval(() => fake.tick(), 1000);       // one fake message every second
  } else {
    connectMqtt();                              // live data via mqtt_bridge.py
  }
}
document.addEventListener("DOMContentLoaded", start);
