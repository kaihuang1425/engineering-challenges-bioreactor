// =============================================================
// app.js – Group 31 dashboard
// VERSION F1 (feedback update): Monitor / Control / Errors pages, less text,
// clearer graphs (elapsed time from 0, units), adjustable x and y axes.
// Press F12 → Console to see messages and errors.
// =============================================================


// ---------- 1. SETTINGS (change things here) ----------
const CONFIG = {
  FAKE_DATA: false,                             // true = make up data (no bridge needed), false = live data
  BROKER_URL: "ws://127.0.0.1:8765",            // mqtt_bridge.py on THIS laptop

  TOPIC_TELEMETRY: "group31/bioreactor/telemetry",
  // "" = show OUR bioreactor. Or a module simulator stream:
  // "nofaults", "single_fault", "three_faults", "variable_setpoints"
  SIM_STREAM: "",
  TOPIC_SETPOINTS: "group31/bioreactor/setpoints/set",
  TOPIC_ALERTS: "group31/bioreactor/alerts",

  MAX_POINTS: 3600,                             // graph memory: 3600 points = 1 hour at 1 per second
  WINDOW_S: 300,                                // graphs show the last 5 min (0 = everything)
  MAX_ERRORS: 200,                              // rows kept in the Errors table
  CONFIRM_TIMEOUT_MS: 10000,                    // warn if a setpoint isn't confirmed within 10 s
  MAX_LOG_ROWS: 36000,                          // rows kept for the CSV (10 hours at 1 per second)
  STALE_AFTER_MS: 5000,                         // warn if no new data for 5 s
  ALARM_AFTER_S: 3,                             // out of range for 3 s in a row → alarm (ignores one-off noise)

  // tol = how far from the setpoint is still OK, dp = decimals, maxStep = ask before bigger jumps
  RANGES: {
    temp: { label: "Temperature", unit: "°C",  min: 25,  max: 35,   tol: 0.5, dp: 1, maxStep: 3 },
    ph:   { label: "pH",          unit: "",    min: 3,   max: 7,    tol: 0.2, dp: 2, maxStep: 1 },
    rpm:  { label: "Stirrer",     unit: "rpm", min: 500, max: 1500, tol: 20,  dp: 0, maxStep: 300 }
  }
};
const KEYS = ["temp", "ph", "rpm"];
const PAGES = ["monitor", "control", "errors"];


// ---------- 2. STATE (things the dashboard remembers) ----------
const charts = {};
let latest = {};                  // last message
let socket = null;                // connection to mqtt_bridge.py
let uclConnected = false;         // is the bridge connected to the UCL broker?
const pending = {};               // setpoints sent but not yet confirmed
const log = [];                   // CSV rows
let lastMessageTime = 0;
let startTime = null;             // time of the first message → graphs start at 0
let lastT = 0;                    // elapsed seconds of the newest point
const errors = [];                // rows for the Errors page
let unseenErrors = 0;             // red badge on the Errors tab
let currentPage = "monitor";
const wasAlarm = { temp: false, ph: false, rpm: false };   // so each problem is logged once, not every second
const outCount = { temp: 0, ph: 0, rpm: 0 };              // seconds in a row out of range
let wasStale = false;


// ---------- 3. SMALL HELPERS ----------
function $(id) { return document.getElementById(id); }

function num(x) {                               // number, or null if missing / not a number
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

function fmt(v, dp) { return v === null || v === undefined ? "--" : v.toFixed(dp); }

function withUnit(key, v) {                     // e.g. "30.0 °C"
  const R = CONFIG.RANGES[key];
  return fmt(v, R.dp) + (R.unit ? " " + R.unit : "");
}

function elapsedLabel(seconds) {                // 75 → "1:15"
  const s = Math.round(seconds);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}


// ---------- 4. READ A MESSAGE (the ONE place that knows the field names) ----------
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
  // Format B – the module simulator's nested format
  if (raw.temperature_C !== undefined) {
    const act = raw.actuators_avg || {};
    const sp = raw.setpoints || {};
    const active = raw.faults ? raw.faults.last_active : null;
    return {
      temp: num(raw.temperature_C.mean), ph: num(raw.pH && raw.pH.mean), rpm: num(raw.rpm && raw.rpm.mean),
      heater: num(act.heater_pwm), motor: num(act.motor_pwm), acid: num(act.acid_pwm), base: num(act.base_pwm),
      sp_temp: num(sp.temperature_C), sp_ph: num(sp.pH), sp_rpm: num(sp.rpm),
      fault: Array.isArray(active) ? active.join(", ") : (active || "")
    };
  }
  return null;
}

function shownTopic() {                         // our bioreactor, or one simulator stream
  return CONFIG.SIM_STREAM
    ? "bioreactor_sim/" + CONFIG.SIM_STREAM + "/telemetry/summary"
    : CONFIG.TOPIC_TELEMETRY;
}


// ---------- 5. EVERY MESSAGE ARRIVES HERE (fake or real) ----------
function onMessage(topic, text) {
  let obj;
  try { obj = JSON.parse(text); }
  catch (e) { console.warn("Not JSON, ignored:", text); return; }

  if (topic === CONFIG.TOPIC_ALERTS) {          // fault detector alert → Errors page
    addError("Fault detector", obj.subsystem || "–", obj.message || "(no message)");
    return;
  }
  if (topic !== shownTopic()) return;           // not the source we're showing

  const r = parseTelemetry(obj);
  if (r === null) { console.warn("Unknown message format:", obj); return; }
  handleTelemetry(r);
}

function handleTelemetry(r) {
  latest = r;
  lastMessageTime = Date.now();
  if (startTime === null) startTime = Date.now();
  lastT = (Date.now() - startTime) / 1000;      // seconds since the first message

  for (const key of KEYS) {
    updateTile(key, r[key], r["sp_" + key]);
    addPoint(key, lastT, r[key], r["sp_" + key]);
    $("cur-" + key).textContent = withUnit(key, r["sp_" + key]);   // Control page
  }
  updateActuators(r);
  checkConfirmed(r);
  logRow(r);
}


// ---------- 6. MONITOR PAGE: tiles ----------
function updateTile(key, value, sp) {
  const R = CONFIG.RANGES[key];
  $("val-" + key).textContent = fmt(value, R.dp);
  $("sp-" + key).textContent = fmt(sp, R.dp);

  // Out of range only counts after ALARM_AFTER_S seconds in a row (same idea as the fault detector)
  let side = "";
  if (value !== null && sp !== null && value > sp + R.tol) side = "HIGH";
  if (value !== null && sp !== null && value < sp - R.tol) side = "LOW";
  outCount[key] = side ? outCount[key] + 1 : 0;
  const alarm = outCount[key] >= CONFIG.ALARM_AFTER_S;

  let text = "✓ OK";
  if (value === null) text = "– no data";
  else if (alarm) text = "⚠ " + side;

  $("st-" + key).textContent = text;
  $("tile-" + key).classList.toggle("alarm", alarm);

  // Log it on the Errors page only when it FIRST goes out of range
  if (alarm && !wasAlarm[key]) {
    addError("Out of range", R.label,
             `${text.slice(2)}: ${withUnit(key, value)} (SP ${withUnit(key, sp)} ± ${R.tol})`);
  }
  wasAlarm[key] = alarm;
}

function updateActuators(r) {
  const pct = x => (x === null ? "–" : Math.round(x * 100) + "%");   // PWM is 0–1
  let text = `Heater ${pct(r.heater)} · Motor ${pct(r.motor)} · Acid ${pct(r.acid)} · Base ${pct(r.base)}`;
  if (CONFIG.SIM_STREAM) text += ` · Simulator fault: ${r.fault || "none"}`;
  $("actuators").textContent = text;
}


// ---------- 7. MONITOR PAGE: graphs ----------
function makeChart(key) {
  const R = CONFIG.RANGES[key];
  const unit = R.unit ? ` (${R.unit})` : "";
  const line = (label, color, dash, width) =>
    ({ label, data: [], borderColor: color, borderDash: dash, borderWidth: width, pointRadius: 0 });

  charts[key] = new Chart($("chart-" + key), {
    type: "line",
    data: {
      datasets: [                               // points are {x: elapsed seconds, y: value}
        line("Measured", "#222222", [], 2),
        line("Setpoint", "#1a5fb4", [6, 4], 1.5),
        line(`Limits (±${R.tol}${R.unit ? " " + R.unit : ""})`, "#999999", [2, 3], 1),
        line("lower", "#999999", [2, 3], 1)
      ]
    },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { labels: { boxWidth: 14, filter: item => item.text !== "lower" } },
        tooltip: { callbacks: { title: items => "t = " + elapsedLabel(items[0].parsed.x) } }
      },
      scales: {
        x: { type: "linear", min: 0, max: CONFIG.WINDOW_S || 60,
             title: { display: true, text: "Elapsed time (min:s)" },
             ticks: { maxTicksLimit: 7, callback: v => elapsedLabel(v) } },
        y: { title: { display: true, text: R.label + unit } }
      }
    }
  });
}

function addPoint(key, t, value, sp) {
  const c = charts[key];
  if (!c) return;                               // Chart.js didn't load – tiles still work
  const tol = CONFIG.RANGES[key].tol;
  const d = c.data.datasets;
  d[0].data.push({ x: t, y: value });
  d[1].data.push({ x: t, y: sp });
  d[2].data.push({ x: t, y: sp === null ? null : sp + tol });
  d[3].data.push({ x: t, y: sp === null ? null : sp - tol });
  if (d[0].data.length > CONFIG.MAX_POINTS) d.forEach(ds => ds.data.shift());
  applyWindow(c);
  c.update("none");
}

// X-axis zoom: show the last WINDOW_S seconds (or everything)
function applyWindow(c) {
  const w = CONFIG.WINDOW_S;
  if (w === 0) { c.options.scales.x.min = 0; c.options.scales.x.max = Math.max(lastT, 10); }
  else {
    const max = Math.max(lastT, w);             // until the window fills up, show 0 → w
    c.options.scales.x.min = max - w;
    c.options.scales.x.max = max;
  }
}

function setWindow(seconds) {
  CONFIG.WINDOW_S = seconds;
  document.querySelectorAll(".win").forEach(b => b.classList.toggle("active", Number(b.dataset.s) === seconds));
  for (const key of KEYS) if (charts[key]) { applyWindow(charts[key]); charts[key].update("none"); }
}

// Y-axis zoom: use the min/max boxes, or Auto
function applyYRange(key) {
  const c = charts[key];
  if (!c) return;
  const lo = num($("ymin-" + key).value), hi = num($("ymax-" + key).value);
  if (lo !== null && hi !== null && lo >= hi) return;   // ignore impossible ranges
  c.options.scales.y.min = lo === null ? undefined : lo;
  c.options.scales.y.max = hi === null ? undefined : hi;
  c.update("none");
}

function autoY(key) {
  $("ymin-" + key).value = "";
  $("ymax-" + key).value = "";
  applyYRange(key);
}


// ---------- 8. PAGES (tabs) ----------
function showPage(name) {
  currentPage = name;
  for (const p of PAGES) $("page-" + p).hidden = p !== name;
  document.querySelectorAll(".tab").forEach(b => b.classList.toggle("active", b.dataset.page === name));
  if (name === "errors") { unseenErrors = 0; updateErrorBadge(); }
}


// ---------- 9. ERRORS PAGE (one table for every problem) ----------
function addError(source, subsystem, message) {
  errors.unshift({ time: new Date().toLocaleTimeString(), source, subsystem, message });   // newest first
  if (errors.length > CONFIG.MAX_ERRORS) errors.pop();
  if (currentPage !== "errors") unseenErrors++;
  renderErrors();
  updateErrorBadge();
  console.log("Error logged:", source, subsystem, message);
}

function renderErrors() {
  const body = $("err-body");
  body.innerHTML = "";
  if (errors.length === 0) {
    const tr = body.insertRow();
    const td = tr.insertCell();
    td.colSpan = 4; td.className = "muted"; td.textContent = "No errors";
    return;
  }
  for (const e of errors) {
    const tr = body.insertRow();
    for (const v of [e.time, e.source, e.subsystem, e.message]) tr.insertCell().textContent = v;  // textContent = safe
  }
}

function updateErrorBadge() {
  $("err-badge").hidden = unseenErrors === 0;
  $("err-badge").textContent = unseenErrors;
}


// ---------- 10. LOG + CSV + DATA AGE ----------
function logRow(r) {
  log.push([new Date().toISOString(), r.temp, r.ph, r.rpm,
            r.sp_temp, r.sp_ph, r.sp_rpm, r.heater, r.motor, r.acid, r.base]);
  if (log.length > CONFIG.MAX_LOG_ROWS) log.shift();
}

function downloadCSV() {
  const header = "time,temp_C,pH,rpm,sp_temp,sp_ph,sp_rpm,heater,motor,acid,base";
  const lines = log.map(row => row.map(v => (v === null ? "" : v)).join(","));
  const blob = new Blob([header + "\n" + lines.join("\n")], { type: "text/csv" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "bioreactor_log_" + new Date().toISOString().replace(/[:.]/g, "-") + ".csv";
  link.click();
  console.log("CSV downloaded with", log.length, "rows");
}

function updateDataAge() {
  if (lastMessageTime === 0) return;
  const ageMs = Date.now() - lastMessageTime;
  const stale = ageMs > CONFIG.STALE_AFTER_MS;
  $("age").textContent = stale ? `⚠ No data ${Math.round(ageMs / 1000)} s` : "";
  $("age").style.color = stale ? "#a00" : "";
  $("age").style.fontWeight = stale ? "bold" : "";
  if (stale && !wasStale) addError("Connection", "–", "No new data for 5 s");
  wasStale = stale;
}


// ---------- 11. CONNECTION TO THE BRIDGE ----------
function setConn(text, isBad) {
  $("conn").textContent = text;
  $("conn").style.background = isBad ? "#ffe0e0" : "";
  $("conn").style.borderColor = isBad ? "#b00" : "";
}

// Frames from the bridge look like {"topic": "...", "payload": "<MQTT message text>"}
function connectMqtt() {
  if (location.protocol === "file:") {
    setConn("✖ Open http://localhost:8000", true);
    return;
  }
  setConn("… connecting", false);
  socket = new WebSocket(CONFIG.BROKER_URL);

  socket.onopen = () => {
    console.log("Connected to bridge at", CONFIG.BROKER_URL);
    setConn("… waiting for UCL", true);
  };

  socket.onmessage = event => {
    let frame;
    try { frame = JSON.parse(event.data); }
    catch (e) { console.warn("Bad frame from bridge:", event.data); return; }

    if (frame.topic === "_bridge/status") {     // is the bridge connected to UCL?
      const nowUp = JSON.parse(frame.payload).ucl === true;
      if (uclConnected && !nowUp) addError("Connection", "–", "Bridge lost the UCL broker");
      uclConnected = nowUp;
      setConn(nowUp ? "● Live (UCL)" : "⚠ UCL broker down", !nowUp);
      return;
    }
    onMessage(frame.topic, frame.payload);
  };

  socket.onclose = () => {
    if (uclConnected) addError("Connection", "–", "Lost connection to the bridge");
    uclConnected = false;
    setConn("✖ Bridge off", true);
    setTimeout(connectMqtt, 2000);              // keep trying
  };
}


// ---------- 12. CONTROL PAGE: setpoints ----------
function sendSetpoints(event) {
  event.preventDefault();
  const msg = {}, problems = [];

  for (const key of KEYS) {
    const box = $("in-" + key);
    if (box.value.trim() === "") continue;      // empty = keep current value
    const v = Number(box.value), R = CONFIG.RANGES[key];

    if (!Number.isFinite(v) || v < R.min || v > R.max) {
      problems.push(`${R.label} must be ${R.min}–${R.max}`);
      continue;
    }
    const current = latest["sp_" + key];
    if (current != null && Math.abs(v - current) > R.maxStep) {
      if (!confirm(`${R.label}: ${current} → ${v} is a big change.\nThe Nano should ramp up gradually. Send anyway?`)) continue;
    }
    msg[key] = v;
  }

  if (problems.length) { $("form-msg").textContent = "✖ " + problems.join("; "); return; }
  if (!Object.keys(msg).length) { $("form-msg").textContent = "Type a value first."; return; }

  if (publishSetpoints(msg)) {
    $("form-msg").textContent = "Sent ✓";
    for (const key of KEYS) {
      if (msg[key] === undefined) continue;
      pending[key] = { value: msg[key], time: Date.now(), warned: false };
      $("state-" + key).textContent = "⏳ " + msg[key];
      $("in-" + key).value = "";
    }
  }
}

function publishSetpoints(msg) {
  const text = JSON.stringify(msg);
  if (CONFIG.FAKE_DATA) {
    console.log("[fake] would send", text);
    fake.applySetpoints(msg);
    return true;
  }
  if (!socket || socket.readyState !== WebSocket.OPEN || !uclConnected) {
    $("form-msg").textContent = "✖ Not connected – nothing sent";
    return false;
  }
  socket.send(JSON.stringify({ topic: CONFIG.TOPIC_SETPOINTS, payload: text }));
  console.log("Sent to", CONFIG.TOPIC_SETPOINTS, text);
  return true;
}

function checkConfirmed(r) {
  for (const key of KEYS) {
    const p = pending[key];
    if (!p) continue;
    const reported = r["sp_" + key];
    if (reported != null && Math.abs(reported - p.value) < 0.01) {
      $("state-" + key).textContent = "✓ Confirmed";
      delete pending[key];
    } else if (Date.now() - p.time > CONFIG.CONFIRM_TIMEOUT_MS && !p.warned) {
      p.warned = true;                          // log it once
      $("state-" + key).textContent = "⚠ Not confirmed";
      addError("Setpoint", CONFIG.RANGES[key].label, `Sent ${p.value} but not confirmed after 10 s`);
    }
  }
}


// ---------- 13. FAKE DATA (pretends to be the ESP32) ----------
const fake = {
  t: 0,
  sp:  { temp: 30, ph: 5, rpm: 1000 },
  val: { temp: 27, ph: 5.4, rpm: 600 },

  tick() {
    this.t++;
    for (const k of KEYS) this.val[k] += (this.sp[k] - this.val[k]) * 0.05;
    const noise = size => (Math.random() - 0.5) * size;
    const msg = {
      temp: +(this.val.temp + noise(0.2)).toFixed(2),
      ph:   +(this.val.ph + noise(0.04)).toFixed(2),
      rpm:  Math.round(this.val.rpm + noise(16)),
      heater: this.val.temp < this.sp.temp ? 0.6 : 0.3,
      motor: 0.4,
      acid: this.val.ph > this.sp.ph + 0.1 ? 0.5 : 0,
      base: 0,
      sp_temp: this.sp.temp, sp_ph: this.sp.ph, sp_rpm: this.sp.rpm
    };
    if (this.t % 120 === 60) msg.temp += 2;                    // spike every 2 min
    onMessage(CONFIG.TOPIC_TELEMETRY, JSON.stringify(msg));
    if (this.t % 120 === 61) this.alert("FAKE test alert – score above 3.5");
  },

  alert(message) {
    onMessage(CONFIG.TOPIC_ALERTS, JSON.stringify({ subsystem: "temperature", message }));
  },

  applySetpoints(msg) {
    setTimeout(() => Object.assign(this.sp, msg), 1500);
  }
};


// ---------- 14. START ----------
function start() {
  console.log("Dashboard starting. FAKE_DATA =", CONFIG.FAKE_DATA);

  if (typeof Chart !== "undefined") for (const key of KEYS) makeChart(key);
  else console.error("Chart.js did not load – are you online? Tiles will still work.");

  // Tabs
  document.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () => showPage(b.dataset.page)));

  // Graph controls
  document.querySelectorAll(".win").forEach(b => b.addEventListener("click", () => setWindow(Number(b.dataset.s))));
  for (const key of KEYS) {
    $("ymin-" + key).addEventListener("change", () => applyYRange(key));
    $("ymax-" + key).addEventListener("change", () => applyYRange(key));
    $("yauto-" + key).addEventListener("click", () => autoY(key));
  }

  // Buttons
  $("sp-form").addEventListener("submit", sendSetpoints);
  $("csv-btn").addEventListener("click", downloadCSV);
  $("clear-errors").addEventListener("click", () => { errors.length = 0; renderErrors(); });
  renderErrors();

  // The module simulator can't be controlled
  if (CONFIG.SIM_STREAM) {
    $("send-btn").disabled = true;
    $("form-msg").textContent = "Viewing simulator – read-only";
  }

  if (CONFIG.FAKE_DATA) {
    setConn("● Fake data", false);
    setInterval(() => fake.tick(), 1000);
  } else {
    connectMqtt();
  }

  setInterval(() => { checkConfirmed(latest); updateDataAge(); }, 1000);
}
document.addEventListener("DOMContentLoaded", start);
