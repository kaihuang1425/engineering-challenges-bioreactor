/* Group 31 dashboard: one page per job (Operate, Diagnose, Present) plus Settings and Calibrate. No build step and no
   scripts from elsewhere (only the two web fonts).
   The safety rules are unchanged: readings come from the local bridge over a WebSocket, a command counts only when the
   Nano acknowledges it, and stale data blanks the readings and disables commands. The PC fault detector is advisory;
   this page only draws what it decided. */
'use strict';

const requestedWsPort = new URLSearchParams(location.search).get('ws') || '8765';
const localWsPort = /^\d{1,5}$/.test(requestedWsPort) && Number(requestedWsPort) >= 1 && Number(requestedWsPort) <= 65535 ? requestedWsPort : '8765';
// /mock is the same page wired to a separate simulated rig on the bridge.
const IS_MOCK = location.pathname.replace(/\/+$/, '') === '/mock';
// A copy of this page on a website (or opened straight from the folder) has no laptop service to talk to, so it runs
// the simulated rig in rig.js inside the browser instead. Served by `python main.py`, it always uses the real service.
// ?replay plays recorded real-rig data in the page (rig.js ReplayEngine), so it uses the page's own rig too.
const HOSTED = !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname) || new URLSearchParams(location.search).has('browser-rig')
  || new URLSearchParams(location.search).has('replay');
const CONFIG = {
  FAKE_DATA: false, // Mode is chosen by python main.py --demo/--live, never inferred.
  BROKER_URL: 'ws://127.0.0.1:' + localWsPort + (IS_MOCK ? '/mock' : ''),
  TOPIC_TELEMETRY: 'group31/bioreactor/telemetry',
  TOPIC_SETPOINTS: 'group31/bioreactor/setpoints/set',
  TOPIC_ALERTS: 'group31/bioreactor/alerts',
  MAX_SAMPLES: 900, MAX_LOG_ROWS: 36000, MAX_ALERTS: 50, MAX_COMMANDS: 40,
  STALE_AFTER_MS: 5000, COMMAND_FRESH_MS: 2000, GAP_AFTER_MS: 2500, NO_DATA_GAP_MS: 5000, WINDOW_MS: 60000,
  // Each pump stops for good at this much on-time per Nano boot: PH_DOSE_LIMIT_MS in firmware/bioreactor_main/config.h
  // (the simulator uses the same number). Change both together.
  DOSE_LIMIT_MS: 60000,
};
const KEYS = ['temp', 'ph', 'rpm'];
// floor: the narrowest y range a chart zooms to, so sensor noise is never blown up to fill the chart.
const SPEC = {
  temp: { name: 'Temperature', label: 'Temperature', page: 'Heating', sub: 'heat', grp: 'heating', unit: '°C', dp: 1, hdp: 2, min: 25, max: 35, tol: 0.5, step: 0.1, maxStep: 3, floor: 0.3, out: 'Heater', sensor: 'Temperature sensor', field: 'New temperature target' },
  ph: { name: 'pH', label: 'pH', page: 'pH', sub: 'ph', grp: 'ph', unit: '', dp: 2, hdp: 2, min: 3, max: 7, tol: 0.1, step: 0.1, maxStep: 1, floor: 0.06, out: null, sensor: 'pH probe', field: 'New pH target' },
  rpm: { name: 'Stirring', label: 'Stirrer speed', page: 'Stirring', sub: 'stir', grp: 'stirring', unit: 'rpm', dp: 0, hdp: 0, min: 500, max: 1500, tol: 20, step: 10, maxStep: 300, floor: 12, out: 'Motor', sensor: 'Speed sensor', field: 'New stirring speed target' },
};
const SUB_KEY = { heat: 'temp', ph: 'ph', stir: 'rpm' };
const TARGET_NAME = { all: 'all subsystems', heat: 'heating', ph: 'pH', stir: 'stirring' };
const FAULT_TEXT = { stall: 'Stall', dose_limit: 'Dose limit', sensor_invalid: 'Sensor invalid', over_temperature: 'Over temperature' };
const GROUP_NAME = { heating: 'Heating', ph: 'pH', stirring: 'Stirring', system: 'System' };
const VIEWS = ['operate', 'diagnose', 'connection', 'present', 'settings', 'cal', 'loop'];

const $ = id => document.getElementById(id);
const num = x => typeof x === 'number' && Number.isFinite(x) ? x : null;
const fmt = (v, dp) => num(v) === null ? '--' : v.toFixed(dp);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// In a replay every time on the page is moved to when it was recorded (S.clockShift, from rig.js); otherwise 0.
const clockText = t => new Date(t + (S.clockShift || 0)).toLocaleTimeString('en-GB', { hour12: false });
const unitText = k => SPEC[k].unit ? ' ' + SPEC[k].unit : '';
const withUnit = (text, k) => text === '--' ? text : text + unitText(k);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pct = v => (v * 100).toFixed(2) + '%';

// Everything the page draws comes from this one object.
const S = {
  latest: null, lastAt: 0, pageStartedAt: Date.now(),
  samples: [], log: [],
  alerts: [], active: {}, alertN: 0, newAlertId: 0, bumpN: 0,
  cmds: [], pending: {}, sent: {}, msgs: {}, wire: null, beatN: 0,
  service: null, client: null,
  view: 'operate', enterN: 0, layer: null, hover: null, range: 300, logFilter: 'all', loop: 'temp', loopRange: 300,
  edit: null, ask: null, askFrom: null, askValue: null, drafts: {}, errors: {},
  demo: { spike: false, invalid: false, paused: false },
  toast: null, toastN: 0, flash: {}, flashN: 0,
  wakeAt: 0, runs: {}, dl: 'idle', restore: null, replays: null,
  settings: null, settingsPending: null, settingsError: '', savedGroup: null, savedAt: 0, zThreshold: 3.5,
  cal: null, calFile: null, calPoints: { temp: [], rpm: [] }, calPh: {}, calErr: {}, calV: 0,
};

function parseTelemetry(raw) {
  if (!raw || raw.v !== 1 || raw.type !== 'telemetry' || !raw.valid || !raw.run || !raw.configured || !raw.faults) return null;
  const r = { ...raw };
  for (const key of KEYS) {
    r[key] = raw.valid[key] === true ? num(raw[key]) : null;
    r['sp_' + key] = num(raw['sp_' + key]);
  }
  for (const key of ['heater', 'motor', 'acid', 'base', 'acid_ms', 'base_ms']) r[key] = num(raw[key]);
  return r;
}

function onMessage(topic, text) {
  let raw;
  try { raw = JSON.parse(text); } catch (_) { return; }
  if (topic === CONFIG.TOPIC_ALERTS) { addAlert(raw); return; }
  if (topic !== CONFIG.TOPIC_TELEMETRY) return;
  const r = parseTelemetry(raw);
  if (r) { S.wire = { raw, text, at: Date.now() }; beat('tele'); handleTelemetry(r); }
}

// When each subsystem started running, from the first packet that shows it running. A run already under way in the
// first packet this page sees is marked late: it started earlier than the clock can know.
function trackRuns(r, at, late) {
  for (const k of KEYS) {
    const sub = SPEC[k].sub, run = S.runs[sub] || (S.runs[sub] = { since: null, late: false, last: null });
    if (r.run[sub] && run.since === null) { run.since = at; run.late = late; }
    else if (!r.run[sub] && run.since !== null) { run.last = { ms: at - run.since, late: run.late }; run.since = null; }
  }
}

// After a restart the Nano's targets fall back to its built-in defaults. If this page watched the restart happen, it
// sends the targets the Nano confirmed before it again, through the normal command path, so the Nano still has to
// confirm them. Run is never sent again: every loop stays Idle until someone presses Run.
const RESTORE = { SEEN_WITHIN_MS: 120000, NEW_BOOT_MS: 60000, WINDOW_MS: 30000, TRIES: 2 };
const sameTarget = (k, a, b) => num(a) !== null && num(b) !== null && Math.abs(a - b) < SPEC[k].step / 2;
function planRestore(prev, prevAt, r) {
  if (!prev || Date.now() - prevAt > RESTORE.SEEN_WITHIN_MS || num(r.uptime_ms) === null || r.uptime_ms > RESTORE.NEW_BOOT_MS) return null;
  const want = {}, boot = {};
  for (const k of KEYS) {
    const v = prev['sp_' + k], b = r['sp_' + k];
    if (num(v) === null || v < SPEC[k].min || v > SPEC[k].max || num(b) === null || sameTarget(k, v, b)) continue;
    if (k === 'rpm' && (prev.stir_mode !== 'pi' || r.stir_mode !== 'pi')) continue;
    want[k] = v; boot[k] = b;
  }
  // A short random wait lets one open page restore the targets first; the others then find nothing left to send.
  return Object.keys(want).length ? { boot: r.boot_id, want, bootSp: boot, at: Date.now() + 1500 + Math.random() * 1500, until: Date.now() + RESTORE.WINDOW_MS, tries: 0 } : null;
}
function restoreText(want) {
  return Object.keys(want).map(k => k === 'ph' ? 'pH ' + fmt(want[k], SPEC[k].dp) : withUnit(fmt(want[k], SPEC[k].dp), k)).join(', ');
}
function checkRestore() {
  const p = S.restore, r = S.latest;
  if (!p || !r) return;
  if (r.boot_id !== p.boot || Date.now() > p.until) { S.restore = null; return; }
  if (Date.now() < p.at || Object.keys(S.pending).length) return;
  // Only targets the Nano still holds at its restart value: one restored by another page, or changed by hand since
  // the restart, is left alone.
  const values = {};
  for (const k of Object.keys(p.want)) if (sameTarget(k, r['sp_' + k], p.bootSp[k])) values[k] = p.want[k];
  if (!Object.keys(values).length) { S.restore = null; return; }
  if (p.tries >= RESTORE.TRIES || !commandsReady()) return;
  p.tries += 1; p.at = Date.now() + 6000;
  sendCommand({ action: 'setpoints', values });
}

function handleTelemetry(r, snapshotAge = null) {
  const rebooted = !!S.latest && S.latest.boot_id !== r.boot_id;
  if (rebooted) {
    S.samples.length = 0;
    S.runs = {};
    S.restore = snapshotAge === null && S.service?.mode === 'live' ? planRestore(S.latest, S.lastAt, r) : null;
    if (S.restore) {
      $('operation-state').textContent = 'Controller reboot detected; sending the previous targets again. Every loop is Idle.';
      showToast('bad', 'Controller restarted', 'Sending your targets again: ' + restoreText(S.restore.want) + '. Every loop is Idle; press Run to start.');
    } else {
      $('operation-state').textContent = 'Controller reboot detected; previous commands need a new request.';
      showToast('bad', 'Controller restarted', 'Earlier commands need sending again.');
    }
  }
  const first = !S.latest;
  S.latest = r;
  const receivedAt = Date.now();
  S.lastAt = receivedAt - (snapshotAge === null ? 0 : snapshotAge * 1000);
  trackRuns(r, S.lastAt, first || rebooted || snapshotAge !== null);
  trackMove(r, S.lastAt);
  if (snapshotAge === null) {
    const prev = S.samples[S.samples.length - 1];
    const same = prev && prev.boot === r.boot_id;
    // A 0.5 s pulse can fall between two packets, so a dose is read from the on-time counters.
    const dosed = which => (r[which] === 1 && !(same && prev[which] === 1)) ||
      (same && num(r[which + '_ms']) !== null && num(prev[which + '_ms']) !== null && r[which + '_ms'] > prev[which + '_ms'] && !(prev.dose === which));
    S.samples.push({
      t: receivedAt, seq: r.seq, boot: r.boot_id,
      v: { temp: r.temp, ph: r.ph, rpm: r.rpm }, sp: { temp: r.sp_temp, ph: r.sp_ph, rpm: r.sp_rpm },
      valid: { ...r.valid }, run: { ...r.run }, faults: r.faults, heater: r.heater, motor: r.motor,
      acid: r.acid, base: r.base, acid_ms: r.acid_ms, base_ms: r.base_ms,
      warn: Object.fromEntries(KEYS.map(k => [k, !!MOVE[k] && MOVE[k].warn])),
      dose: dosed('acid') ? 'acid' : dosed('base') ? 'base' : null, det: null,
      diag: r.diagnostics && typeof r.diagnostics === 'object' ? r.diagnostics : null,
    });
    while (S.samples.length > CONFIG.MAX_SAMPLES) S.samples.shift();
    logRow(r);
  }
  if (first) S.wakeAt = performance.now();
  if (snapshotAge === null) checkRestore();
  schedule();
}

function onDetector(data) {
  if (!data || typeof data.channels !== 'object') return;
  for (let i = S.samples.length - 1; i >= Math.max(0, S.samples.length - 8); i--) {
    const s = S.samples[i];
    if (s.seq === data.seq && s.boot === data.boot_id) { s.det = data.channels; break; }
  }
  schedule();
}

function addAlert(a) {
  if (!a || typeof a !== 'object') return;
  const level = a.level === 'recovery' ? 'recovery' : 'alarm';
  const item = { id: ++S.alertN, code: String(a.code || ''), level, subsystem: a.subsystem || 'system', message: a.message || '(no message)', at: Date.now() };
  S.alerts.unshift(item);
  if (S.alerts.length > CONFIG.MAX_ALERTS) S.alerts.length = CONFIG.MAX_ALERTS;
  if (item.code) { if (level === 'alarm') S.active[item.code] = item; else delete S.active[item.code]; }
  S.newAlertId = item.id;
  if (level === 'alarm') S.bumpN += 1;
  schedule();
}

// A plain title for each detector code; the detector's own message stays underneath.
const NO_RESPONSE = { temp: ['Heater has no effect', 'Heater alarm cleared'], ph: ['Doses have no effect', 'Dosing alarm cleared'] };
function alertTitle(a) {
  const p = a.code.split(':');
  const rec = a.level === 'recovery';
  if (p[0] === 'anomaly' && SPEC[p[1]] && rec && /new normal/.test(a.message)) return SPEC[p[1]].name + ' steady at a new level';
  if (p[0] === 'anomaly' && SPEC[p[1]]) return SPEC[p[1]].name + (rec ? ' back to normal' : ' anomaly');
  if (p[0] === 'invalid' && SPEC[p[1]]) return SPEC[p[1]].sensor + (rec ? ' reading again' : ' invalid');
  if (p[0] === 'stuck' && SPEC[p[1]]) return SPEC[p[1]].sensor + (rec ? ' stuck alarm cleared' : ' reading stuck');
  if (p[0] === 'no_response' && NO_RESPONSE[p[1]]) return NO_RESPONSE[p[1]][rec ? 1 : 0];
  if (p[0] === 'telemetry_stale') return rec ? 'Data flowing again' : 'No data from the rig';
  if (p[0] === 'hardware') return (GROUP_NAME[p[1]] || p[1]) + ' ' + (FAULT_TEXT[p[2]] || p[2] || 'fault').toLowerCase() + (rec ? ' cleared' : '');
  return rec ? 'Recovered' : 'Alert';
}

// The detector explains itself in statistics; the strip says the same thing in words, and Alerts keeps its figures.
function plainAlert(a) {
  const p = a.code.split(':');
  if (p[0] === 'anomaly' && SPEC[p[1]]) return 'The reading moved away from its recent pattern. The controller has not reported a fault.';
  if (p[0] === 'hardware' && p[2] === 'sensor_invalid') {
    const k = KEYS.find(x => SPEC[x].grp === p[1]), back = k && S.latest && S.latest[k] !== null;
    return back ? 'The sensor is reading again. Press Reset to clear the fault, then Run.' : 'The controller cannot read this sensor, so this loop stays off. Check its wiring.';
  }
  return a.message;
}

function logRow(r) {
  S.log.push([new Date(Date.now() + (S.clockShift || 0)).toISOString(), r.boot_id, r.seq, r.uptime_ms, r.simulation,
    r.temp, r.ph, r.rpm, r.sp_temp, r.sp_ph, r.sp_rpm, r.heater, r.motor, r.acid, r.base, r.acid_ms, r.base_ms,
    r.valid.temp, r.valid.ph, r.valid.rpm, r.run.heat, r.run.ph, r.run.stir, r.mixing, r.stir_mode, JSON.stringify(r.faults),
    r.diagnostics || null]); // the raw sensor signals ride along for the subsystem export; the full CSV keeps its 26 columns
  if (S.log.length > CONFIG.MAX_LOG_ROWS) S.log.shift();
}
const LOG_COLS = 26;
function saveCSV(name, header, rows) {
  const quote = v => v == null ? '' : '"' + String(v).replaceAll('"', '""') + '"';
  const text = header + '\n' + rows.map(row => row.map(quote).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const link = document.createElement('a'); link.href = url;
  link.download = name + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv';
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('ok', 'CSV downloaded', rows.length.toLocaleString('en-GB') + ' rows');
}
// One subsystem's columns, with the raw sensor signals the Nano reports (empty for rows logged before they were kept).
const LOOP_CSV = {
  temp: { file: 'heating', head: 'temp_C,temp_valid,sp_temp,heater,heat_run,heating_faults,raw_temp_C,temp_mv,temp_ohm,motor,rpm',
    row: (L, d, f) => [L[5], L[17], L[8], L[11], L[20], f.heating, d.raw_temp, d.temp_mv, d.temp_ohm, L[12], L[7]] },
  ph: { file: 'ph', head: 'pH,ph_valid,sp_ph,acid,base,acid_ms,base_ms,ph_run,mixing,ph_faults,ph_mv',
    row: (L, d, f) => [L[6], L[18], L[9], L[13], L[14], L[15], L[16], L[21], L[23], f.ph, d.ph_mv] },
  rpm: { file: 'stirring', head: 'rpm,rpm_valid,sp_rpm,motor,stir_run,mixing,stir_mode,stirring_faults,stir_integral_pwm',
    row: (L, d, f) => [L[7], L[19], L[10], L[12], L[22], L[23], L[24], f.stirring, d.stir_integral_pwm] },
};
function downloadLoopCSV(k) {
  const spec = LOOP_CSV[k];
  if (!spec || !S.log.length) return;
  const rows = S.log.map(L => {
    let f = {};
    try { f = JSON.parse(L[25]) || {}; } catch (_) { f = {}; }
    const faults = Object.fromEntries(['heating', 'ph', 'stirring'].map(g => [g, (f[g] || []).join(' ')]));
    return [L[0], L[1], L[2], L[3]].concat(spec.row(L, L[LOG_COLS] || {}, faults));
  });
  saveCSV('bioreactor_' + spec.file, 'received_utc,boot_id,seq,uptime_ms,' + spec.head, rows);
}
function downloadCSV() {
  const header = 'received_utc,boot_id,seq,uptime_ms,simulation,temp_C,pH,rpm,sp_temp,sp_ph,sp_rpm,heater,motor,acid,base,acid_ms,base_ms,temp_valid,ph_valid,rpm_valid,heat_run,ph_run,stir_run,mixing,stir_mode,faults';
  saveCSV('bioreactor_log', header, S.log.map(row => row.slice(0, LOG_COLS)));
}
// The ring on the CSV button closes while the file is made, then ticks, so a click always shows it worked.
function startDownload() {
  if (S.dl !== 'idle' || !S.log.length) return;
  S.dl = 'run'; schedule();
  setTimeout(() => {
    downloadCSV();
    S.dl = 'done'; schedule();
    setTimeout(() => { S.dl = 'idle'; schedule(); }, 1300);
  }, 600);
}

function ageMs() { return S.lastAt ? Date.now() - S.lastAt : null; }
function isStale() {
  const age = ageMs();
  return age === null ? Date.now() - S.pageStartedAt >= CONFIG.STALE_AFTER_MS : age >= CONFIG.STALE_AFTER_MS;
}
function isWaiting() { return !S.lastAt; }
function commandsReady() {
  const age = ageMs();
  return S.service?.commands_available === true && S.client?.readyState === WebSocket.OPEN && age !== null && age < CONFIG.COMMAND_FRESH_MS;
}

function connect() {
  S.client = HOSTED && window.BrowserRig ? new BrowserRig() : new WebSocket(CONFIG.BROKER_URL);
  S.client.onopen = () => { $('conn').textContent = 'connected; checking controller'; schedule(); };
  S.client.onclose = () => {
    $('conn').textContent = 'disconnected; retrying';
    S.service = null;
    for (const id of Object.keys(S.pending)) {
      const command = S.pending[id];
      const lost = 'Browser link lost before the Nano answered; check telemetry before retrying.';
      for (const key of keysOf(command)) { $('state-' + key).textContent = 'Unconfirmed: ' + lost; setMsg(key, 'bad', 'Unconfirmed: ' + lost); }
      delete S.pending[id];
      finishCommand(id, 'bad', 'Browser link lost before the Nano answered; application is unconfirmed.');
      $('operation-state').textContent = 'A command was pending when the browser link was lost; application is unconfirmed.';
    }
    S.sent = {};
    schedule();
    setTimeout(connect, 2000);
  };
  S.client.onerror = () => { $('conn').textContent = 'cannot reach the local service'; };
  S.client.onmessage = event => {
    let data; try { data = JSON.parse(event.data); } catch (_) { return; }
    if (data.kind === 'mqtt') onMessage(data.topic, data.text);
    else if (data.kind === 'snapshot') { const r = parseTelemetry(data.data); if (r) handleTelemetry(r, data.age_s); }
    else if (data.kind === 'detector') onDetector(data);
    else if (data.kind === 'status') {
      S.service = data;
      S.clockShift = data.mode === 'replay' && data.replay && Number.isFinite(data.replay.shift_ms) ? data.replay.shift_ms : 0;
      if (data.topics) { CONFIG.TOPIC_TELEMETRY = data.topics.telemetry; CONFIG.TOPIC_ALERTS = data.topics.alerts; }
      CONFIG.FAKE_DATA = data.mode === 'demo' || data.mode === 'mock';
      schedule();
    } else if (data.kind === 'command') handleCommand(data);
    else if (data.kind === 'settings') onSettings(data);
    else if (data.kind === 'calibration') { S.cal = data.values || null; S.calFile = data.file || null; schedule(); }
    else if (data.kind === 'source') onSource(data);
    else if (data.kind === 'error' && S.connPending) { S.connErr = data.message; S.connPending = false; schedule(); }
    else if (data.kind === 'error' && S.settingsPending) { S.settingsError = data.message; S.settingsPending = null; schedule(); }
    else if (data.kind === 'error') { showError(null, data.message); $('operation-state').textContent = data.message; }
    else if (data.kind === 'demo_state') { S.demo = { spike: !!data.spike, invalid: !!data.invalid, paused: !!data.paused }; schedule(); }
  };
}

function describeCommand(command) {
  if (command.action === 'setpoints') {
    return Object.keys(command.values || {}).filter(k => SPEC[k])
      .map(k => 'Set ' + SPEC[k].name.toLowerCase() + ' target to ' + fmt(command.values[k], SPEC[k].dp) + unitText(k)).join(', ');
  }
  const target = TARGET_NAME[command.target || 'all'] || command.target;
  if (command.action === 'start') return 'Start ' + target;
  if (command.action === 'idle') return 'Idle ' + target;
  if (command.action === 'reset_faults') return 'Reset faults on ' + target;
  return command.action;
}
// The loops a command touches: the keys of a target change, or the subsystem (or all three) of a run command.
function keysOf(command) {
  if (command.action === 'setpoints') return Object.keys(command.values || {}).filter(k => SPEC[k]);
  return command.target && command.target !== 'all' ? (SUB_KEY[command.target] ? [SUB_KEY[command.target]] : []) : KEYS;
}

function sendCommand(command) {
  if (!S.service?.commands_available || S.client?.readyState !== WebSocket.OPEN) {
    showError(null, 'Fresh controller telemetry and an online gateway are required.');
    return false;
  }
  S.client.send(JSON.stringify({ kind: 'command', command }));
  return true;
}

function setMsg(k, kind, text) { S.msgs[k] = { kind, text, at: Date.now() }; }

function handleCommand(event) {
  const command = event.command || {};
  const keys = command.action === 'setpoints' ? Object.keys(command.values || {}).filter(k => SPEC[k]) : [];
  const touched = keysOf(command);
  const short = (event.id || '').slice(0, 8);
  let text;
  if (event.state === 'pending') text = `Waiting for Nano: ${command.action} (${short})`;
  else text = `${event.state === 'applied' ? 'Confirmed by Nano' : String(event.state).toUpperCase()}: ${event.message || event.code}`;
  if (event.state === 'applied' && event.ack?.applied) for (const key of keys) text += `, ${key} ${event.ack.applied['sp_' + key]}`;
  for (const key of keys) $('state-' + key).textContent = text;
  $('operation-state').textContent = text;
  if (event.state === 'pending') {
    S.pending[event.id] = command;
    if (!S.cmds.some(c => c.id === event.id)) {
      S.cmds.unshift({ id: event.id, at: Date.now(), what: describeCommand(command), res: 'wait', why: '', keys, target: command.target, command, ack: null, doneAt: 0 });
      if (S.cmds.length > CONFIG.MAX_COMMANDS) S.cmds.length = CONFIG.MAX_COMMANDS;
    }
    for (const key of keys) S.sent[key] = command.values[key];
    for (const key of touched) {
      setMsg(key, 'wait', command.action === 'setpoints'
        ? 'Sent ' + fmt(command.values[key], SPEC[key].dp) + unitText(key) + ', waiting for the Nano'
        : describeCommand(command) + ': waiting for the Nano');
    }
    beat('cmd');
    showToast('wait', 'Sent. Waiting for the Nano', describeCommand(command), true);
  } else {
    delete S.pending[event.id];
    const ok = event.state === 'applied';
    const why = event.message || event.code || event.state;
    for (const key of keys) delete S.sent[key];
    finishCommand(event.id, ok ? 'ok' : 'bad', ok ? '' : why, event.ack);
    if (event.ack) beat('ack');
    for (const key of touched) {
      setMsg(key, ok ? 'ok' : 'bad', ok ? 'Confirmed by the Nano' : (event.state === 'rejected' ? 'Rejected by the Nano: ' : 'Not confirmed: ') + why);
      S.flash[key] = ok;
    }
    S.flashN += 1;
    if (ok) showToast('ok', 'Confirmed by Nano', describeCommand(command));
    else showToast('bad', event.state === 'rejected' ? 'Rejected by Nano' : 'Not confirmed', event.message || event.code || '');
  }
  schedule();
}

function finishCommand(id, res, why, ack = null) {
  const row = S.cmds.find(c => c.id === id);
  if (row) { row.res = res; row.why = why; row.ack = ack; row.doneAt = Date.now(); }
}

function showToast(kind, msg, sub, pinned = false) {
  S.toast = { kind, msg, sub, pinned }; S.toastN += 1;
  schedule();
}
function showError(key, message) {
  if (key) S.errors[key] = { text: message, kind: 'error', from: 'operate' };
  $('form-msg').textContent = message;
  schedule();
}

// ---------- readings, states and the gap from target ----------
// A running loop on its way to a target is working, so it only turns amber once it has stopped getting closer:
// 150 s for heating (on 9 Dec the reading dropped 0.9 C as the heater came on and took about 75 s to climb back), 60 s
// for pH and 10 s for the stirrer, or 10 s after leaving a target it had reached. Progress is judged on the middle of
// the last five readings, so one noisy reading never counts as movement.
const SETTLE_MS = { temp: 150000, ph: 60000, rpm: 10000 }, LEFT_MS = 10000, MOVE = {};
function trackMove(r, at) {
  for (const k of KEYS) {
    const sp = SPEC[k], v = r[k], tg = r['sp_' + k];
    if (!r.run[sp.sub] || v === null || tg === null) { MOVE[k] = null; continue; }
    const key = r.boot_id + '|' + tg, inBand = Math.abs(v - tg) <= sp.tol + 1e-6;
    let m = MOVE[k];
    if (!m || m.key !== key) m = MOVE[k] = { key, best: Infinity, until: at + SETTLE_MS[k], reached: false, last: [] };
    m.last.push(v); if (m.last.length > 5) m.last.shift();
    const gap = Math.abs([...m.last].sort((a, b) => a - b)[m.last.length >> 1] - tg);
    if (inBand) { m.reached = true; m.best = gap; m.until = at + LEFT_MS; }
    else if (m.reached) { m.reached = false; m.best = gap; }
    else if (gap < m.best - FLOOR[k]) { if (m.best !== Infinity) m.until = at + SETTLE_MS[k]; m.best = gap; }
    m.inBand = inBand; m.warn = !inBand && at > m.until;
  }
}
const FLOOR = { temp: 0.10, ph: 0.02, rpm: 5 }; // the detector's noise floors double as the "steady" deadband
function lastSample() { return S.samples[S.samples.length - 1] || null; }
function currentTarget(k) { return S.latest ? S.latest['sp_' + k] : null; }
// The first packet counts the readings up from zero over 0.7 s, once.
function wakeFactor() {
  const p = S.wakeAt ? Math.min(1, (performance.now() - S.wakeAt) / 700) : 1;
  return 1 - Math.pow(1 - p, 3);
}
function waking() { return S.wakeAt && performance.now() - S.wakeAt < 700; }
function valText(k) {
  if (!S.latest || isStale()) return '--';
  const v = S.latest[k];
  return v === null ? '--' : fmt(v * wakeFactor(), SPEC[k].dp);
}
function stateOf(k) {
  const sp = SPEC[k], r = S.latest;
  if (isStale()) return ['No data', 'bad'];
  if (!r) return ['Waiting', 'quiet'];
  const f = (r.faults && r.faults[sp.grp]) || [];
  if (f.length) return [FAULT_TEXT[f[0]] || f[0], 'bad'];
  if (r[k] === null) return ['Sensor invalid', 'bad'];
  if (S.active['stuck:' + k]) return ['Reading stuck', 'bad'];
  if (!r.configured[sp.sub]) return ['Not commissioned', 'line'];
  if (!r.run[sp.sub]) return ['Idle', 'quiet'];
  if (S.active['no_response:' + k]) return [NO_RESPONSE[k][0], 'bad'];
  if (S.active['anomaly:' + k]) return ['Anomaly', 'bad'];
  const tg = r['sp_' + k];
  const m = MOVE[k];
  if (tg === null || !m) return ['Running', 'quiet'];
  if (m.inBand) return ['On target', 'ok'];
  if (m.warn) return [r[k] > tg ? 'High' : 'Low', 'warn'];
  return ['Moving to ' + fmt(tg, sp.dp), 'go'];
}
function outBand(k) {
  const r = S.latest;
  return !!r && !isStale() && !!MOVE[k] && MOVE[k].warn;
}
function warnOf(k, st) { return st[1] === 'warn' || (st[0] === 'Anomaly' && outBand(k)); }

// Gap from target, and for screen readers where it is heading over the last ten seconds.
function devOf(k) {
  const sp = SPEC[k], r = S.latest, last = lastSample();
  if (!r || isStale() || r[k] === null || r['sp_' + k] === null) return { text: '', out: false, aria: 'no reading' };
  const tg = r['sp_' + k];
  const diff = r[k] * wakeFactor() - tg;
  const out = Math.abs(r[k] - tg) > sp.tol;
  const mean = (a, b) => {
    let sum = 0, c = 0;
    for (const s of S.samples) if (s.t >= a && s.t <= b && s.v[k] !== null && last && s.boot === last.boot) { sum += s.v[k]; c += 1; }
    return c ? sum / c : null;
  };
  let word = 'steady';
  if (last && !waking()) {
    const now = mean(last.t - 2500, last.t), then = mean(last.t - 10500, last.t - 7500);
    if (now !== null && then !== null && Math.abs(now - then) >= FLOOR[k]) word = (now > then ? 'rising, ' : 'falling, ') + (Math.abs(now - tg) < Math.abs(then - tg) ? 'gap closing' : 'gap widening');
  }
  const zero = Math.abs(diff) < 0.5 * Math.pow(10, -sp.dp);
  const mag = Math.abs(diff).toFixed(sp.dp);
  return {
    text: zero ? (r.run[sp.sub] ? '' : 'on target') : mag + (diff > 0 ? ' above' : ' below'),
    out: outBand(k),
    aria: (zero ? 'on target' : mag + unitText(k) + (diff > 0 ? ' above' : ' below') + ' target') + (out ? ', outside the band' : '') + ', ' + word,
  };
}

// ---------- charts zoomed to the data they show ----------
// The y range is the data's own lowest and highest value in view plus 12 %, never narrower than a small floor, so the
// biggest change in view always fills the height. The target band is drawn where it falls; a target off the range is
// named at that edge instead. The right edge is now, so a dropout shows as a growing gap, never a frozen line.
function chartOf(k, span, W, H, now) {
  const sp = SPEC[k], t0 = now - span;
  const pts = S.samples.filter(s => s.t >= t0 - 1500);
  if (!pts.length) return null;
  const vals = [];
  for (const s of pts) if (s.v[k] !== null) vals.push(s.v[k]);
  const tg = currentTarget(k);
  let lo, hi;
  if (vals.length) { lo = Math.min(...vals); hi = Math.max(...vals); }
  else if (tg !== null) lo = hi = tg;
  else lo = hi = (sp.min + sp.max) / 2;
  if (hi - lo < sp.floor) { const m = (hi + lo) / 2; lo = m - sp.floor / 2; hi = m + sp.floor / 2; }
  const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  // Padding never takes a scale below zero when nothing in view is (a stirrer spinning up from rest, say).
  if (lo < 0 && vals.every(v => v >= 0)) lo = 0;
  const X = t => ((t - t0) / span) * W, Y = v => H - ((v - lo) / (hi - lo)) * H;
  let pv = '', out = '', spd = '', pen = false, oOpen = false, prev = null, lastPt = '', tPrev = null, lastValid = null;
  for (const s of pts) {
    if (prev && s.t - prev.t > CONFIG.GAP_AFTER_MS) { pen = false; oOpen = false; }
    prev = s;
    const x = X(s.t).toFixed(1), target = s.sp[k];
    // The target is a stepped line: it holds until the Nano confirms a new one.
    if (target === null) tPrev = null;
    else {
      const y = Y(target).toFixed(1);
      if (tPrev === null) spd += 'M' + x + ' ' + y + ' ';
      else if (tPrev !== target) spd += 'L' + x + ' ' + Y(tPrev).toFixed(1) + ' L' + x + ' ' + y + ' ';
      else spd += 'L' + x + ' ' + y + ' ';
      tPrev = target;
    }
    const v = s.v[k];
    if (v === null) { pen = false; oOpen = false; continue; }
    const p = x + ' ' + Y(v).toFixed(1);
    pv += (pen ? 'L' : 'M') + p + ' ';
    if (s.warn && s.warn[k]) { out += (oOpen ? 'L' : 'M' + (pen ? lastPt + ' L' : '')) + p + ' '; oOpen = true; }
    else if (oOpen) { out += 'L' + p + ' '; oOpen = false; }
    pen = true; lastPt = p; lastValid = s;
  }
  const stale = isStale();
  if (tPrev !== null && !(prev && (stale || now - prev.t > CONFIG.GAP_AFTER_MS))) spd += 'L' + W + ' ' + Y(tPrev).toFixed(1);
  const yA = tg === null ? 0 : Y(tg + sp.tol), yB = tg === null ? 0 : Y(tg - sp.tol);
  const showEnd = !stale && lastValid && now - lastValid.t < CONFIG.GAP_AFTER_MS + 1000;
  return {
    t0, span, X, Y, pts, pv, out, sp: spd,
    by: Math.min(yA, yB), bh: Math.abs(yB - yA),
    yHi: fmt(hi, sp.hdp), yLo: fmt(lo, sp.hdp),
    edge: tg !== null && (tg > hi || tg < lo) ? { top: tg > hi, text: 'Target ' + fmt(tg, sp.dp) + (tg > hi ? ' ↑' : ' ↓') } : null,
    end: showEnd ? { x: X(lastValid.t) / W, y: Y(lastValid.v[k]) / H, warn: !!(lastValid.warn && lastValid.warn[k]) } : null,
  };
}
function nearestIn(pts, t) {
  let best = null;
  for (const s of pts) if (!best || Math.abs(s.t - t) < Math.abs(best.t - t)) best = s;
  return best && Math.abs(best.t - t) <= CONFIG.GAP_AFTER_MS ? best : null;
}

// The strip under a chart: green where the loop was running, the heater or motor duty (0 to 100 %) as a filled line,
// and for pH each acid (amber) or base (blue) dose as a tick.
const osTemplate = (k, W) => `<div class="r-os" aria-hidden="true"><div class="r-os-runs"></div>` +
  `<svg viewBox="0 0 ${W} 20" preserveAspectRatio="none"><path class="r-o-a"></path><path class="r-o-l"></path></svg><div class="r-doses"></div></div>` +
  `<span class="r-os-n" aria-hidden="true">${SPEC[k].out || 'Pumps'}</span>`;
// Where in [t0, now] the loop ran, as fractions of the width. A run ends at a data gap or at the last packet.
function runBands(pts, sub, t0, span, now) {
  const fx = t => clamp((t - t0) / span, 0, 1), bands = [];
  let from = null, last = null;
  const close = () => { if (from !== null) bands.push({ x0: fx(from), x1: fx(Math.min(now, last.t + 1000)) }); from = null; };
  for (const s of pts) {
    if (last && s.t - last.t > CONFIG.GAP_AFTER_MS) close();
    if (s.run && s.run[sub]) { if (from === null) from = Math.max(s.t, t0); }
    else close();
    last = s;
  }
  if (last) close();
  return bands.filter(b => b.x1 > b.x0);
}
function paintStrip(box, k, pts, t0, span, W, now) {
  const os = box.querySelector('.r-os'), sp = SPEC[k], H = 20;
  const runs = runBands(pts, sp.sub, t0, span, now);
  syncList(os.querySelector('.r-os-runs'), runs, spanEl('r-os-run'), (el, b) => { el.style.left = pct(b.x0); el.style.width = pct(b.x1 - b.x0); });
  const X = t => ((t - t0) / span) * W;
  const p = sp.out ? seriesPath(pts, s => num(k === 'temp' ? s.heater : s.motor), X, v => H - clamp(v, 0, 1) * H, H) : { line: '', area: '' };
  os.querySelector('.r-o-a').setAttribute('d', p.area); os.querySelector('.r-o-l').setAttribute('d', p.line);
  const doses = sp.out ? [] : pts.filter(s => s.dose && s.t >= t0);
  syncList(os.querySelector('.r-doses'), doses, spanEl(), (el, s) => { el.className = 'r-dose' + (s.dose === 'base' ? ' is-base' : ''); el.style.left = pct(clamp((s.t - t0) / span, 0, 1)); });
  return runs;
}
// How the run strip reads to a screen reader, before the chart's marked events.
function runWords(k, runs) {
  const page = k === 'ph' ? 'pH' : SPEC[k].page.toLowerCase(), cover = runs.reduce((a, b) => a + b.x1 - b.x0, 0);
  return !runs.length ? page + ' idle throughout' : cover > 0.98 ? page + ' running throughout' : page + ' running part of the time';
}

// ---------- fault events: one grammar on every chart ----------
// faint red = the reading looked abnormal; red with an edge = the alarm was raised;
// red hatching = no reading (rig or sensor); grey hatching = no data reached the PC.
function runsOf(k, t0, now) {
  const pts = S.samples.filter(s => s.t >= t0 - 1500);
  const runs = [];
  let cur = null, prev = null;
  const kindOf = s => {
    if (!s.valid[k]) return 'inv';
    const st = s.det && s.det[k] && s.det[k].state;
    if (st === 'suspect' || st === 'alarm') return 'anom';
    if (st === 'learning') return 'learn';
    return null;
  };
  for (const s of pts) {
    if (prev && s.t - prev.t >= CONFIG.NO_DATA_GAP_MS) { if (cur) runs.push(cur); cur = null; runs.push({ kind: 'gap', t0: prev.t, t1: s.t }); }
    const kind = kindOf(s);
    if (cur && cur.kind === kind) {
      cur.t1 = s.t;
      if (kind === 'anom' && cur.raise === null && s.det[k].state === 'alarm') cur.raise = s.t;
    } else {
      if (cur) runs.push(cur);
      cur = kind ? { kind, t0: s.t, t1: s.t, raise: kind === 'anom' && s.det[k].state === 'alarm' ? s.t : null,
        fault: kind === 'inv' ? ((s.faults && s.faults[SPEC[k].grp]) || [])[0] || null : null } : null;
    }
    prev = s;
  }
  if (cur) runs.push(cur);
  if (prev && S.lastAt && isStale()) runs.push({ kind: 'gap', t0: prev.t, t1: now, open: true });
  return runs;
}
// The runs as marks across a chart: faint red where the reading looked abnormal before the alarm, red with an edge
// once the alarm was raised, hatching where there was no reading or no data. An alarm always names itself, since the
// detector may hold it for only a few seconds; the other marks name themselves when they are wide enough. A name near
// the right edge hangs left from the end of its mark, so it stays on the chart.
function eventSpans(runs, t0, span, widthPx) {
  const fx = t => clamp((t - t0) / span, 0, 1), out = [];
  const named = (x0, x1, text) => (x1 - x0) * widthPx >= text.length * 6.5 + 10 ? text : '';
  for (const g of runs) {
    if (g.t1 < t0 - 1000) continue;
    if (g.kind === 'anom') {
      if (g.raise === null) continue; // never held for the hold time, so no alert was raised
      if (g.raise > g.t0) out.push({ cls: 'is-lead', x0: fx(g.t0 - 500), x1: fx(g.raise - 500) });
      const x0 = fx(g.raise - 500), x1 = fx(g.t1 + 500);
      out.push({ cls: 'is-anom', x0, x1, text: 'Anomaly', flip: x0 > 0.55 });
    } else if (g.kind === 'inv') {
      const x0 = fx(g.t0 - 500), x1 = fx(g.t1 + 500);
      out.push({ cls: 'is-inv', x0, x1, text: named(x0, x1, g.fault ? FAULT_TEXT[g.fault] || g.fault : 'Sensor invalid') });
    } else if (g.kind === 'gap') {
      const x0 = fx(g.t0), x1 = fx(g.t1);
      out.push({ cls: 'is-gap', x0, x1, text: named(x0, x1, 'No data') });
    }
  }
  return out;
}
function eventAt(runs, t) {
  for (const g of runs) {
    if (t < g.t0 - 500 || t > g.t1 + 500) continue;
    if (g.kind === 'anom') return g.raise !== null && t >= g.raise ? 'Anomaly' : 'Abnormal';
    if (g.kind === 'inv') return g.fault ? (FAULT_TEXT[g.fault] || g.fault) : 'Sensor invalid';
    if (g.kind === 'gap') return 'No data';
  }
  return '';
}

// Reuse child elements in place, so an entrance animation plays once rather than on every redraw.
function syncList(container, items, make, update) {
  while (container.children.length > items.length) container.lastElementChild.remove();
  items.forEach((item, i) => {
    let el = container.children[i];
    if (!el) { el = make(item); container.appendChild(el); }
    update(el, item);
  });
}
function syncKeyed(container, items, keyOf, make, update) {
  const existing = new Map([...container.children].map(el => [el.dataset.key, el]));
  let before = container.firstElementChild;
  for (const item of items) {
    const key = String(keyOf(item));
    let el = existing.get(key);
    if (el) existing.delete(key); else { el = make(item); el.dataset.key = key; }
    if (el !== before) container.insertBefore(el, before); else before = before.nextElementSibling;
    update(el, item);
  }
  for (const el of existing.values()) el.remove();
}
const spanEl = cls => () => { const s = document.createElement('span'); if (cls) s.className = cls; return s; };

// Hover readout: a dot on the line and a tooltip with the value on top and each detail under its own label.
function drawHover(box, h) {
  box.hidden = !h;
  if (!h) return;
  const xh = box.querySelector('.r-xh');
  if (xh) xh.style.left = pct(h.x);
  const hd = box.querySelector('.r-hd');
  hd.hidden = h.y === null;
  if (h.y !== null) { hd.style.left = pct(h.x); hd.style.top = pct(h.y); }
  const tip = box.querySelector('.r-tip');
  // Lanes stacked on one axis keep each readout in the middle of its own lane, so readouts never collide.
  tip.style.left = pct(h.x); tip.style.top = h.mid || h.y === null ? '50%' : pct(h.y);
  tip.className = 'r-tip' + (h.x > 0.62 ? ' is-flip' : '');
  tip.querySelector('.r-tip-v').textContent = h.value;
  const cells = h.rows.flatMap(r => [{ cls: 'r-tip-l', text: r.l }, { cls: 'r-tip-r' + (r.bad ? ' is-bad' : ''), text: r.v }]);
  syncList(tip.querySelector('.r-tip-g'), cells, spanEl(), (el, c) => { el.className = c.cls; el.textContent = c.text; });
}
function tipRows(k, s, runs, detail) {
  // On Diagnose the shared time chip under the axis already says when, so the lanes leave the time out.
  const sp = SPEC[k], rows = (detail ? [] : [{ l: 'Time', v: clockText(s.t) }]).concat({ l: 'Target', v: withUnit(fmt(s.sp[k], sp.dp), k) });
  if (k === 'temp' && num(s.heater) !== null) rows.push({ l: 'Heater', v: Math.round(s.heater * 100) + ' %' });
  if (k === 'rpm' && num(s.motor) !== null) rows.push({ l: 'Motor', v: Math.round(s.motor * 100) + ' %' });
  if (k === 'ph' && s.dose) rows.push({ l: 'Dose', v: s.dose === 'acid' ? 'Acid' : 'Base' });
  if (s.run) rows.push({ l: 'Loop', v: s.run[sp.sub] ? 'Running' : 'Idle' });
  const ev = eventAt(runs, s.t);
  if (ev) rows.push({ l: 'State', v: ev, bad: true });
  if (detail) {
    const d = s.det && s.det[k];
    if (d) rows.push({ l: 'Detector', v: d.state === 'learning' ? 'relearning' : d.state === 'invalid' ? 'no reading' : num(d.score) !== null ? 'z ' + d.score.toFixed(1) : '--', bad: d.state === 'alarm' });
    if (k === 'temp' && s.diag && num(s.diag.raw_temp) !== null) rows.push({ l: 'Raw sensor', v: s.diag.raw_temp.toFixed(2) + ' °C' });
    if (k === 'ph' && s.diag && num(s.diag.ph_mv) !== null) rows.push({ l: 'Probe', v: Math.round(s.diag.ph_mv) + ' mV' });
  }
  return rows;
}
function hoverAt(k, c, f, W, H, runs, detail) {
  const tt = c.t0 + f * c.span, s = nearestIn(c.pts, tt);
  if (!s) return { x: f, y: null, t: null, value: 'No data', rows: detail ? [] : [{ l: 'Time', v: clockText(tt) }], mid: detail };
  const v = s.v[k];
  return {
    x: clamp(c.X(s.t) / W, 0, 1), y: v === null ? null : clamp(c.Y(v) / H, 0, 1), t: s.t,
    value: v === null ? 'No reading' : withUnit(fmt(v, SPEC[k].hdp), k), rows: tipRows(k, s, runs, detail), mid: detail,
  };
}

// ---------- Operate: one panel per loop ----------
const P = {};
const PENCIL = '<svg class="r-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"></path></svg>';
const MINUS = '<svg class="r-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"></path></svg>';
const PLUS = '<svg class="r-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v12M6 12h12"></path></svg>';
const CHEV_R = '<svg class="r-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"></path></svg>';
function plateTemplate(k) {
  const sp = SPEC[k];
  return `
<section class="r-fp" id="fp-${k}" aria-labelledby="name-${k}">
  <div class="r-fp-h">
    <h2 class="r-fp-n" id="name-${k}"><button type="button" class="r-fp-open" data-loop="${k}" title="Open the ${sp.page} page">${sp.page}${CHEV_R}</button></h2><span class="r-chip" id="st-${k}" hidden></span>
    <button type="button" class="r-rk remote-control" id="rk-${k}" data-run="${sp.sub}" aria-pressed="false" aria-label="Run ${sp.page.toLowerCase()}" disabled><span class="r-rk-k"></span><span class="r-rk-h is-idle">Idle</span><span class="r-rk-h is-run">Run</span></button>
  </div>
  <div class="r-fp-v">
    <div class="r-pv"><span class="r-pv-n" id="val-${k}">--</span><span class="r-pv-u">${sp.unit || 'pH'}</span></div>
    <button type="button" class="r-tgt remote-control" id="edit-${k}" aria-expanded="false" aria-controls="sheet-${k}" disabled><span class="r-tgt-l">Target${PENCIL}</span><span class="r-tgt-v"><span class="r-sent" id="sent-${k}" hidden></span><span id="sp-${k}">--</span></span><span class="r-dev" id="dev-${k}"></span></button>
  </div>
  <form class="r-tc" id="sheet-${k}" data-key="${k}" novalidate hidden>
    <button type="button" class="r-step" data-nudge="-1" aria-label="Lower the target">${MINUS}</button>
    <input class="r-field remote-control" id="in-${k}" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" aria-label="${sp.field}" aria-describedby="err-${k}">
    <button type="button" class="r-step" data-nudge="1" aria-label="Raise the target">${PLUS}</button>
    <span class="r-range" id="range-${k}">${sp.min}–${sp.max}${unitText(k)}</span>
    <button type="button" class="r-btn is-quiet" data-cancel>Cancel</button>
    <button type="submit" class="r-btn is-primary remote-control" id="send-${k}">Send</button>
  </form>
  <div class="r-ask" id="ask-${k}" hidden><span class="r-ask-t"></span><div class="r-slide"><input type="range" class="r-slide-in remote-control" id="slide-${k}" min="0" max="100" step="1" value="0" aria-label="Slide to send the new ${sp.name.toLowerCase()} target"><span class="r-slide-t" aria-hidden="true">Slide to send</span></div><button type="button" class="r-btn is-quiet" data-keep>Keep</button></div>
  <p class="r-err" id="err-${k}" role="alert" hidden></p>
  <div class="r-msg" id="msg-${k}" hidden><span class="r-msg-t"></span><span class="r-beam" hidden></span></div>
  <div class="r-fault" id="fault-${k}" hidden><span class="r-fault-t"></span><button type="button" class="r-btn remote-control" id="reset-${k}" data-action="reset_faults" data-target="${sp.sub}" disabled>Reset</button></div>
  <div class="r-chart has-os" id="chart-${k}" role="img" aria-label="${sp.name} chart">
    <div class="r-plot">
      <div class="r-spans"></div>
      <svg viewBox="0 0 300 100" preserveAspectRatio="none" aria-hidden="true"><rect class="r-c-band" x="0" width="300"></rect><path class="r-c-sp"></path><path class="r-c-pv"></path><path class="r-c-out"></path></svg>
      <span class="r-edge" hidden></span><span class="r-end" hidden></span>
      <div class="r-hov" hidden><span class="r-xh"></span><span class="r-hd"></span><span class="r-tip"><span class="r-tip-v"></span><span class="r-tip-g"></span></span></div>
      <span class="r-empty" hidden>No data yet</span>
    </div>
    <span class="r-yl is-top"></span><span class="r-yl is-bot"></span>
    ${osTemplate(k, 300)}
  </div>
  <div class="r-fp-f"><span class="r-kvs" id="foot-${k}"></span><span class="r-fp-f-r" id="win-${k}"></span></div>
  <span class="sr-only" id="state-${k}" aria-live="polite"></span>
</section>`;
}
function grabChart(box) {
  return {
    box, plot: box.querySelector('.r-plot'), svg: box.querySelector('svg'), spans: box.querySelector('.r-spans'), band: box.querySelector('.r-c-band'), spl: box.querySelector('.r-c-sp'),
    pv: box.querySelector('.r-c-pv'), out: box.querySelector('.r-c-out'), yTop: box.querySelector('.r-yl.is-top'), yBot: box.querySelector('.r-yl.is-bot'),
    edge: box.querySelector('.r-edge'), end: box.querySelector('.r-end'), hov: box.querySelector('.r-hov'), empty: box.querySelector('.r-empty'),
  };
}
function buildPlates() {
  $('plates').innerHTML = KEYS.map(plateTemplate).join('');
  for (const k of KEYS) {
    P[k] = {
      fp: $('fp-' + k), chip: $('st-' + k), rk: $('rk-' + k), val: $('val-' + k), edit: $('edit-' + k), sp: $('sp-' + k), sent: $('sent-' + k),
      dev: $('dev-' + k), sheet: $('sheet-' + k), ask: $('ask-' + k), err: $('err-' + k), msg: $('msg-' + k), fault: $('fault-' + k),
      reset: $('reset-' + k), foot: $('foot-' + k), win: $('win-' + k), c: grabChart($('chart-' + k)),
    };
  }
}
// Draw one chart's lines, labels and edge marks into its elements.
function paintChart(el, c) {
  el.empty.hidden = !!c;
  el.svg.style.visibility = c ? '' : 'hidden';
  el.yTop.hidden = el.yBot.hidden = !c;
  if (!c) { el.edge.hidden = true; if (el.end) el.end.hidden = true; el.hov.hidden = true; syncSpans(el.spans, []); return; }
  el.band.setAttribute('y', c.by.toFixed(1)); el.band.setAttribute('height', c.bh.toFixed(1));
  el.spl.setAttribute('d', c.sp); el.pv.setAttribute('d', c.pv); el.out.setAttribute('d', c.out);
  el.yTop.textContent = c.yHi; el.yBot.textContent = c.yLo;
  el.edge.hidden = !c.edge;
  if (c.edge) { el.edge.style.top = c.edge.top ? '7px' : 'calc(100% - 7px)'; el.edge.textContent = c.edge.text; }
  if (el.end) {
    el.end.hidden = !c.end;
    if (c.end) { el.end.style.left = pct(c.end.x); el.end.style.top = pct(c.end.y); el.end.className = 'r-end' + (c.end.warn ? ' is-warn' : ''); }
  }
}
function flashCls(k) {
  if (!(k in S.flash)) return '';
  return S.flash[k] ? (S.flashN % 2 ? ' okA' : ' okB') : (S.flashN % 2 ? ' noA' : ' noB');
}
function pendingFor(k) {
  if (k in S.sent) return true;
  return Object.values(S.pending).some(c => c.action !== 'setpoints' && keysOf(c).includes(k));
}
function sentText(k) { return k in S.sent ? fmt(S.sent[k], SPEC[k].dp) + ' →' : ''; }
// Digit roll: each digit of a target is its own reel, so when the Nano confirms 30.0 → 31.5 only the figures that
// changed roll. The real digit stays in the text (for tests and screen readers) and is painted over by the reel.
function setOdo(el, text) {
  if (el.dataset.odo === text) return;
  const chars = [...text], isDigit = c => c >= '0' && c <= '9';
  const fits = el.children.length === chars.length && chars.every((c, i) => isDigit(c) === el.children[i].classList.contains('r-od'));
  if (!fits) {
    el.textContent = '';
    for (const c of chars) {
      const span = document.createElement('span');
      if (isDigit(c)) { span.className = 'r-od'; span.style.setProperty('--d', c); }
      span.textContent = c;
      el.appendChild(span);
    }
  } else {
    chars.forEach((c, i) => {
      const span = el.children[i];
      if (span.textContent === c) return;
      span.textContent = c;
      if (isDigit(c)) span.style.setProperty('--d', c);
    });
  }
  el.dataset.odo = text;
}
function pumpOn(which) {
  const r = S.latest, last = lastSample();
  if (!r) return false;
  return r[which] === 1 || (!!last && last.dose === which && Date.now() - last.t < 1500);
}
// How long a loop has run since Start, from the first telemetry packet that shows it running.
function runClock(sub, stale) {
  const run = S.runs[sub];
  if (!run || stale || (run.since === null && run.last === null)) return null;
  const on = run.since !== null, ms = on ? Date.now() - run.since : run.last.ms, late = on ? run.late : run.last.late;
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, two = n => String(n).padStart(2, '0');
  return { l: on ? (late ? 'Running at least' : 'Running') : 'Last run', v: h ? h + ' h ' + two(m) + ' min' : m ? m + ' min' : s + ' s' };
}
function footOf(k, stale) {
  const sp = SPEC[k], r = S.latest, foot = [];
  if (k === 'ph') {
    const limit = CONFIG.DOSE_LIMIT_MS / 1000;
    for (const p of ['acid', 'base']) {
      // Each pump's on-time since the Nano started, against its dose limit: amber past 75 %, red at the limit.
      const ms = r ? num(r[p + '_ms']) : null, frac = ms === null ? 0 : ms / CONFIG.DOSE_LIMIT_MS;
      foot.push({ l: p === 'acid' ? 'Acid' : 'Base', v: ms === null ? '--' : (ms / 1000).toFixed(1) + ' / ' + limit + ' s',
        cls: frac >= 1 ? ' is-full' : frac >= 0.75 ? ' is-high' : !stale && pumpOn(p) ? ' is-on' : '' });
    }
  } else {
    const duty = !r || stale ? null : num(k === 'temp' ? r.heater : r.motor);
    foot.push({ l: sp.out, v: duty === null ? '--' : Math.round(duty * 100) + ' %', cls: '' });
  }
  const rc = runClock(sp.sub, stale);
  if (rc) foot.push({ ...rc, cls: '' });
  return foot;
}
function renderPlate(k, now) {
  const sp = SPEC[k], el = P[k], r = S.latest, stale = isStale(), st = stateOf(k);
  el.fp.className = 'r-fp' + (warnOf(k, st) ? ' is-warn' : '') + (st[1] === 'bad' ? ' is-bad' : '') + flashCls(k);
  el.chip.textContent = st[0]; el.chip.className = 'r-chip ' + st[1]; el.chip.hidden = !st[0];
  const running = !!r && !!r.run[sp.sub];
  // One switch for Idle and Run. The side that is down is what telemetry reports; while a command waits for the Nano
  // the knob pulses, and a refusal leaves it where it was.
  el.rk.className = 'r-rk remote-control' + (running ? ' is-run' : '') + (pendingFor(k) ? ' is-wait' : '');
  el.rk.setAttribute('aria-pressed', String(running));
  el.val.textContent = valText(k);
  const tg = fmt(currentTarget(k), sp.dp);
  setOdo(el.sp, tg);
  const sent = sentText(k);
  el.sent.hidden = !sent; el.sent.textContent = sent;
  const d = devOf(k);
  el.dev.textContent = d.text; el.dev.className = 'r-dev' + (d.out ? ' is-out' : '');
  el.edit.setAttribute('aria-label', 'Change the ' + sp.name.toLowerCase() + ' target, now ' + tg + unitText(k) + '; reading ' + d.aria);
  el.edit.setAttribute('aria-expanded', String(S.edit === k));
  // What the Nano said about the last command for this loop.
  const m = S.msgs[k], age = m ? Date.now() - m.at : 0;
  const show = !!m && (m.kind === 'wait' ? pendingFor(k) : age < (m.kind === 'ok' ? 2600 : 9000));
  el.msg.hidden = !show;
  if (show) {
    el.msg.className = 'r-msg is-' + m.kind;
    el.msg.firstElementChild.textContent = m.text;
    el.msg.lastElementChild.hidden = m.kind !== 'wait';
  }
  // A hardware fault names itself and offers Reset, which the Nano accepts only while the loop is idle.
  const f = r && !stale ? (r.faults[sp.grp] || []) : [];
  el.fault.hidden = !f.length;
  if (f.length) el.fault.firstElementChild.textContent = f.map(x => FAULT_TEXT[x] || x).join(', ') + (running ? '. Idle ' + sp.page.toLowerCase() + ' to reset it.' : '');
  // chart
  const span = CONFIG.WINDOW_MS, c = chartOf(k, span, 300, 100, now);
  paintChart(el.c, c);
  if (c) {
    const runs = runsOf(k, c.t0, now), spans = eventSpans(runs, c.t0, span, el.c.plot.clientWidth);
    syncSpans(el.c.spans, spans);
    const hov = S.hover && S.hover.scope === k ? hoverAt(k, c, S.hover.f, 300, 100, runs, false) : null;
    drawHover(el.c.hov, hov);
    const marked = [...new Set(spans.filter(p => p.cls !== 'is-lead').map(p => ({ 'is-anom': 'an anomaly', 'is-inv': 'no valid reading', 'is-gap': 'no data' })[p.cls]))];
    const ran = paintStrip(el.c.box, k, c.pts, c.t0, span, 300, now);
    el.c.box.setAttribute('aria-label', sp.name + ' over the last ' + windowText() + ', shown from ' + c.yLo + ' to ' + c.yHi + unitText(k) + ', target ' + tg + unitText(k) + '; ' + runWords(k, ran) + (marked.length ? '; marked: ' + marked.join(', ') : ''));
  } else paintStrip(el.c.box, k, [], 0, 1, 300, now);
  syncList(el.foot, footOf(k, stale), () => {
    const g = document.createElement('span');
    g.innerHTML = '<span class="r-kvl"></span><span class="r-kvv"></span>';
    return g;
  }, (g, item) => { g.className = 'r-kvg' + item.cls; g.firstChild.textContent = item.l; g.lastChild.textContent = item.v; });
  el.win.textContent = 'last ' + windowText();
}
function askText(k) {
  const sp = SPEC[k];
  return 'Jump from ' + fmt(currentTarget(k), sp.dp) + ' to ' + fmt(S.askValue, sp.dp) + unitText(k) + '? Slide to send it.';
}
function renderEditors() {
  for (const k of KEYS) {
    const el = P[k], editing = S.edit === k;
    el.sheet.hidden = !editing;
    const asking = editing && S.ask === k && S.askFrom !== 'loop';
    el.ask.hidden = !asking;
    if (asking) el.ask.querySelector('.r-ask-t').textContent = askText(k);
    const e = S.errors[k], err = editing && e && e.from === 'operate' ? e : null, bad = !!err && err.kind === 'error';
    el.err.hidden = !err; el.err.textContent = err ? err.text : ''; el.err.className = 'r-err' + (err && err.kind === 'info' ? ' is-info' : '');
    $('in-' + k).classList.toggle('is-invalid', bad); $('in-' + k).setAttribute('aria-invalid', String(bad));
  }
}

// ---------- Diagnose: every loop on one time axis ----------
const L = {};
function laneTemplate(k) {
  const sp = SPEC[k];
  return `<div class="r-lane has-os" id="lane-${k}"><span class="r-lane-n">${sp.name}${sp.unit ? ' (' + sp.unit + ')' : ''}</span><div class="r-plot"><div class="r-spans"></div>` +
    '<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><rect class="r-c-band" x="0" width="1000"></rect><path class="r-c-sp"></path><path class="r-c-pv"></path><path class="r-c-out"></path></svg>' +
    '<span class="r-edge" hidden></span>' +
    '<div class="r-hov" hidden><span class="r-hd"></span><span class="r-tip"><span class="r-tip-v"></span><span class="r-tip-g"></span></span></div>' +
    '<span class="r-empty" hidden>No data yet</span></div><span class="r-yl is-top"></span><span class="r-yl is-bot"></span>' + osTemplate(k, 1000) + '</div>';
}
function buildLanes() {
  $('lane-list').innerHTML = KEYS.map(laneTemplate).join('');
  for (const k of KEYS) {
    const box = $('lane-' + k);
    L[k] = { ...grabChart(box), spans: box.querySelector('.r-spans') };
  }
  const z = $('lane-z');
  L.z = { box: z, spans: z.querySelector('.r-spans'), fill: z.querySelector('.r-d-zf'), th: z.querySelector('.r-d-th'), line: z.querySelector('.r-d-z'), hov: z.querySelector('.r-hov') };
}
function syncSpans(container, spans) {
  syncList(container, spans, () => { const s = document.createElement('span'); s.appendChild(spanEl('r-span-t')()); return s; }, (el, p) => {
    el.className = 'r-span ' + p.cls; el.style.left = pct(p.x0); el.style.width = pct(Math.max(0.002, p.x1 - p.x0));
    el.firstChild.textContent = p.text || ''; el.firstChild.hidden = !p.text; el.firstChild.className = 'r-span-t' + (p.flip ? ' is-r' : '');
  });
}
const zOf = s => {
  if (!s.det) return null;
  let m = null;
  for (const k of KEYS) { const d = s.det[k]; if (d && num(d.score) !== null) m = m === null ? d.score : Math.max(m, d.score); }
  return m;
};
function renderDiagnose(now) {
  const span = S.range * 1000, t0 = now - span, W = 1000, H = 100, fx = t => clamp((t - t0) / span, 0, 1);
  const hf = S.hover && S.hover.scope === 'diag' ? S.hover.f : null;
  document.querySelectorAll('[data-range]').forEach(b => { const on = Number(b.dataset.range) === S.range; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); });
  for (const k of KEYS) {
    const el = L[k], c = chartOf(k, span, W, H, now);
    paintChart(el, c);
    paintStrip(el.box, k, c ? c.pts : [], t0, span, W, now);
    if (!c) continue;
    const runs = runsOf(k, t0, now);
    syncSpans(el.spans, eventSpans(runs, t0, span, el.plot.clientWidth));
    drawHover(el.hov, hf === null ? null : hoverAt(k, c, hf, W, H, runs, true));
  }
  // Detector: the highest robust z of the three for each packet, against the alarm threshold.
  const pts = S.samples.filter(s => s.t >= t0 - 1500), zTop = S.zThreshold * 4, ZY = z => (H - clamp(z / zTop, 0, 1) * H).toFixed(1);
  let line = '', fill = '', pen = false, prev = null;
  const zSpans = [];
  let learn = null;
  for (const s of pts) {
    const z = zOf(s), x = (fx(s.t) * W).toFixed(1);
    if (z === null || (prev && s.t - prev.t > CONFIG.GAP_AFTER_MS)) pen = false;
    if (prev && s.t - prev.t >= CONFIG.NO_DATA_GAP_MS) zSpans.push({ cls: 'is-gap', x0: fx(prev.t), x1: fx(s.t) });
    prev = s;
    const learning = !!s.det && KEYS.some(k => s.det[k] && s.det[k].state === 'learning');
    if (learning) { if (learn) learn.t1 = s.t; else learn = { t0: s.t, t1: s.t }; }
    else if (learn) { zSpans.push({ cls: 'is-learn', x0: fx(learn.t0 - 500), x1: fx(learn.t1 + 500), text: fx(learn.t1) - fx(learn.t0) > 0.08 ? 'relearning' : '' }); learn = null; }
    if (z === null) continue;
    line += (pen ? 'L' : 'M') + x + ' ' + ZY(z) + ' ';
    pen = true;
    if (z > S.zThreshold) fill += 'M' + (fx(s.t - 500) * W).toFixed(1) + ' 0H' + (fx(s.t + 500) * W).toFixed(1) + 'V' + H + 'H' + (fx(s.t - 500) * W).toFixed(1) + 'Z';
  }
  if (learn) zSpans.push({ cls: 'is-learn', x0: fx(learn.t0 - 500), x1: fx(learn.t1 + 500), text: fx(learn.t1) - fx(learn.t0) > 0.08 ? 'relearning' : '' });
  if (prev && S.lastAt && isStale()) zSpans.push({ cls: 'is-gap', x0: fx(prev.t), x1: 1 });
  L.z.line.setAttribute('d', line); L.z.fill.setAttribute('d', fill);
  L.z.th.setAttribute('d', 'M0 ' + ZY(S.zThreshold) + ' L' + W + ' ' + ZY(S.zThreshold));
  syncSpans(L.z.spans, zSpans);
  $('z-th-l').textContent = 'alarm above ' + S.zThreshold;
  $('z-th-y').textContent = String(S.zThreshold); $('z-th-y').style.top = pct(Number(ZY(S.zThreshold)) / H);
  let zh = null;
  if (hf !== null) {
    const s = nearestIn(pts, t0 + hf * span);
    if (s) {
      const z = zOf(s);
      zh = { x: fx(s.t), y: z === null ? null : clamp(Number(ZY(z)) / H, 0, 1), value: z === null ? 'No score' : 'Highest z ' + z.toFixed(1),
        mid: true, rows: KEYS.map(k => {
          const d = s.det && s.det[k];
          return { l: SPEC[k].name, v: !d ? '--' : d.state === 'learning' ? 'relearning' : d.state === 'invalid' ? 'no reading' : num(d.score) !== null ? d.score.toFixed(1) : '--', bad: !!d && d.state === 'alarm' };
        }) };
    }
  }
  drawHover(L.z.hov, zh);
  // Events lane: alarms, recoveries and commands on the same axis.
  const marks = S.alerts.filter(a => a.at >= t0).map(a => ({ cls: 'r-ev is-' + (a.level === 'recovery' ? 'rec' : 'alarm'), x: fx(a.at) }))
    .concat(S.cmds.filter(c => c.at >= t0).map(c => ({ cls: 'r-ev is-cmd', x: fx(c.at) })));
  syncList($('lane-ev').querySelector('.r-evs'), marks, spanEl(), (el, m) => { el.className = m.cls; el.style.left = pct(m.x); });
  $('d-xhair').hidden = $('d-xchip').hidden = hf === null;
  if (hf !== null) { $('d-xhair').style.left = pct(hf); $('d-xchip').style.left = pct(hf); $('d-xchip').textContent = clockText(t0 + hf * span); }
  // Round-time ticks: every 10 s over a minute, every minute over 5, every 3 minutes over 15.
  const every = (S.range <= 60 ? 10 : S.range <= 300 ? 60 : 180) * 1000, ticks = [];
  for (let t = Math.ceil(t0 / every) * every; t <= now; t += every) if (fx(t) > 0.03 && fx(t) < 0.97) ticks.push({ x: fx(t), text: clockText(t).slice(0, every >= 60000 ? 5 : 8) });
  syncList($('xax'), ticks, spanEl(), (el, x) => { el.style.left = pct(x.x); el.textContent = x.text; });
  renderLog();
  renderSignals();
  $('rows-text').textContent = S.log.length.toLocaleString('en-GB') + ' rows';
  $('csv-btn').disabled = S.log.length === 0;
  $('csv-btn').classList.toggle('is-dl-run', S.dl === 'run');
  $('csv-btn').classList.toggle('is-dl-done', S.dl === 'done');
  const saving = savingText(S.service && S.service.saving);
  $('save-line').hidden = !saving;
  $('save-line').classList.toggle('is-bad', !!saving && saving.bad);
  if (saving) $('save-line').textContent = saving.text;
}
// The laptop service writes each reading to a file itself (interface/recorder.py). The online page has no service, so no line.
function savingText(s) {
  if (!s || (!s.file && !s.error)) return null;
  if (s.error) return { bad: true, text: `This laptop can't save the readings: ${s.error}. Press CSV before you close this page.` };
  const missed = s.missed ? ` ${s.missed.toLocaleString('en-GB')} ${s.missed === 1 ? 'reading was' : 'readings were'} not saved.` : '';
  return { bad: false, text: `This laptop is saving every reading to ${s.folder}/${s.file}. ${s.rows.toLocaleString('en-GB')} ${s.rows === 1 ? 'row' : 'rows'} so far.${missed}` };
}
// One log for everything that happened: alarms and recoveries, commands and what the Nano said, and pH doses.
const ALERT_KEYS = { temperature: ['temp'], heating: ['temp'], pH: ['ph'], ph: ['ph'], stirring: ['rpm'] };
function logItems() {
  const items = [];
  for (const a of S.alerts) items.push({ key: 'a' + a.id, t: a.at, kind: a.level === 'recovery' ? 'rec' : 'alarm', title: alertTitle(a), msg: a.message, keys: ALERT_KEYS[a.subsystem] || KEYS });
  for (const c of S.cmds) items.push({ key: 'c' + c.id, t: c.at, kind: 'cmd', title: c.what, msg: c.res === 'ok' ? 'confirmed by the Nano' : c.res === 'bad' ? c.why || 'not confirmed' : 'waiting for the Nano', bad: c.res === 'bad',
    keys: c.keys && c.keys.length ? c.keys : c.target && c.target !== 'all' && SUB_KEY[c.target] ? [SUB_KEY[c.target]] : KEYS });
  for (const s of S.samples) if (s.dose) items.push({ key: 'd' + s.t, t: s.t, kind: 'dose', title: s.dose === 'acid' ? 'Acid dose' : 'Base dose', msg: '', keys: ['ph'] });
  items.sort((a, b) => b.t - a.t);
  return items;
}
function makeLogItem() {
  const li = document.createElement('li');
  li.className = 'r-log-i';
  li.innerHTML = '<span class="r-log-d"></span><span class="r-log-t"></span><span class="r-log-w"><span class="r-log-x"></span> <span class="r-log-m"></span></span>';
  return li;
}
function fillLogItem(li, e) {
  li.querySelector('.r-log-d').className = 'r-log-d is-' + e.kind;
  li.querySelector('.r-log-t').textContent = clockText(e.t);
  li.querySelector('.r-log-x').textContent = e.title;
  const m = li.querySelector('.r-log-m'); m.textContent = e.msg; m.className = 'r-log-m' + (e.bad ? ' is-bad' : '');
}
function renderLog() {
  const items = logItems();
  const f = S.logFilter;
  const list = items.filter(e => f === 'all' || (f === 'alarm' ? e.kind === 'alarm' || e.kind === 'rec' : e.kind === f));
  document.querySelectorAll('[data-logf]').forEach(b => { const on = b.dataset.logf === f; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); });
  syncKeyed($('log'), list.slice(0, 60), e => e.key, makeLogItem, fillLogItem);
  $('log-none').hidden = list.length > 0;
  $('log-c').textContent = list.length ? list.length + (list.length === 1 ? ' event' : ' events') : '';
}
// The raw signals behind each reading, for when a number looks wrong.
function signalGroups() {
  const r = S.latest, stale = isStale(), dg = (r && r.diagnostics) || {};
  const v = (x, dp, unit) => num(x) === null || stale ? '--' : x.toFixed(dp) + unit;
  const duty = x => !r || stale || num(x) === null ? '--' : Math.round(x * 100) + ' %';
  const faults = g => { const f = r ? (r.faults[g] || []) : []; return [f.length ? f.map(x => FAULT_TEXT[x] || x).join(', ') : 'None', f.length > 0]; };
  const last = [...S.samples].reverse().find(s => s.dose);
  const groups = [
    ['Heating', [['Raw sensor', v(dg.raw_temp, 2, ' °C')], ['Heater', duty(r && r.heater)], ['Faults', ...faults('heating')]]],
    ['pH', [['Probe signal', v(dg.ph_mv, 0, ' mV')], ['Mixing', !r || stale ? '--' : r.mixing ? 'Confirmed' : 'Not confirmed'], ['Last dose', last ? (last.dose === 'acid' ? 'Acid at ' : 'Base at ') + clockText(last.t) : 'None yet'], ['Faults', ...faults('ph')]]],
    ['Stirring', [['Control', !r ? '--' : r.stir_mode === 'pi' ? 'RPM PI' : 'Manual PWM'], ['Motor', duty(r && r.motor)], ['PI integral', v(dg.stir_integral_pwm, 1, ' PWM')], ['Faults', ...faults('stirring')]]],
  ];
  return groups;
}
const sigRow = ([l, val, bad]) => `<div class="r-row"><dt>${esc(l)}</dt><dd${bad ? ' class="is-bad"' : ''}>${esc(val)}</dd></div>`;
function renderSignals() {
  const html = signalGroups().map(([h, rows]) => `<dl class="r-sig-g"><div class="r-sig-h">${h}</div>` + rows.map(sigRow).join('') + '</dl>').join('');
  if ($('signals').innerHTML !== html) $('signals').innerHTML = html;
}

// ---------- Present: three readings for the back of the room, and the rig ----------
function buildBigs() {
  $('bigs').innerHTML = KEYS.map(k => `<section class="r-big" id="big-${k}" aria-label="${SPEC[k].page}"><div class="r-big-n">${SPEC[k].page}</div>` +
    `<div class="r-big-v"><span class="r-big-num" id="bval-${k}">--</span><span class="r-big-unit">${SPEC[k].unit || 'pH'}</span></div>` +
    `<div class="r-big-s"><span class="r-kvg"><span class="r-kvl">Target</span><span class="r-big-sp" id="bsp-${k}">--</span></span><span class="r-word" id="bword-${k}" hidden></span></div></section>`).join('');
}
function wordOf(k, st) {
  if (st[1] === 'bad' || st[1] === 'quiet' || st[1] === 'line') return [st[0], st[1] === 'bad' ? 'is-bad' : ''];
  if (k === 'ph' && !isStale() && (pumpOn('acid') || pumpOn('base'))) return [pumpOn('acid') ? 'Dosing acid' : 'Dosing base', ''];
  if (st[1] === 'warn') return [st[0] === 'High' ? 'Above the band' : 'Below the band', 'is-warn'];
  return ['Holding', ''];
}
function renderPresent() {
  const r = S.latest, stale = isStale();
  for (const k of KEYS) {
    const st = stateOf(k), w = wordOf(k, st);
    $('big-' + k).className = 'r-big' + (warnOf(k, st) ? ' is-warn' : '') + (st[1] === 'bad' ? ' is-bad' : '');
    $('bval-' + k).textContent = valText(k);
    $('bsp-' + k).textContent = withUnit(fmt(currentTarget(k), SPEC[k].dp), k);
    $('bword-' + k).textContent = w[0]; $('bword-' + k).className = 'r-word ' + w[1]; $('bword-' + k).hidden = !w[0];
  }
  const rpm = !r || stale ? 0 : num(r.rpm) || 0, heater = !r || stale ? 0 : num(r.heater) || 0;
  const acid = !stale && pumpOn('acid'), base = !stale && pumpOn('base');
  $('scheme').className = 'r-scheme' + (stale && S.lastAt ? ' is-stale' : '');
  $('scheme').style.setProperty('--spin', rpm > 20 ? (240 / rpm).toFixed(3) + 's' : '1s');
  $('s-spin').setAttribute('class', rpm > 20 ? 's-spin' : '');
  $('s-coil').setAttribute('class', 's-coil' + (heater > 0.08 ? ' is-hot' : ''));
  $('s-liq').setAttribute('class', 's-liq' + (acid ? ' is-acid' : base ? ' is-base' : ''));
  $('s-drop-acid').setAttribute('class', 's-drop' + (acid ? ' is-on' : ''));
  $('s-drop-base').setAttribute('class', 's-drop is-base' + (base ? ' is-on' : ''));
  $('scheme').setAttribute('aria-label', stale ? 'The rig: no fresh data' : 'The rig: heater ' + Math.round(heater * 100) + ' %, stirrer ' + Math.round(rpm) + ' rpm' + (acid ? ', dosing acid' : base ? ', dosing base' : ''));
}


// ---------- one subsystem in depth: Heating, pH or Stirring ----------
// Each page has its own address (#heating, #ph, #stirring), so a phone's back button returns to where you were.
const LOOP_HASH = { temp: 'heating', ph: 'ph', rpm: 'stirring' };
const VIEW_HASH = { operate: 'operate', diagnose: 'diagnose', connection: 'connection', present: 'present', settings: 'settings', cal: 'calibrate' };
const hashFor = (view, k) => '#' + (view === 'loop' ? LOOP_HASH[k] : VIEW_HASH[view]);
function routeOf(hash) {
  const h = hash.replace(/^#/, '');
  const k = KEYS.find(x => LOOP_HASH[x] === h);
  if (k) return ['loop', k];
  const v = Object.keys(VIEW_HASH).find(x => VIEW_HASH[x] === h);
  return v ? [v, null] : null;
}
const EXAMPLE = { temp: '30.5', ph: '5.2', rpm: '800' };
const COMMISSION = { temp: 'HEAT_COMMISSIONED', ph: 'PH_COMMISSIONED', rpm: 'STIR_COMMISSIONED' };
// Every way a typed target can be wrong, said so that the fix is obvious. A comma counts as a decimal point.
function checkTarget(k, raw) {
  const sp = SPEC[k], text = String(raw == null ? '' : raw).trim().replace(',', '.');
  const range = sp.label + ' targets are ' + sp.min + '–' + sp.max + unitText(k);
  if (text === '') return { error: 'Type a new target first. ' + range + '.' };
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text)) return { error: 'That is not a number. Use digits and a decimal point, like ' + EXAMPLE[k] + '.' };
  const v = Number(text), places = (text.split('.')[1] || '').length;
  if (places > sp.dp) return { error: sp.dp ? 'Use at most ' + sp.dp + (sp.dp === 1 ? ' decimal place.' : ' decimal places.') : 'Use a whole number.' };
  if (v < sp.min) return { error: 'Too low. ' + range + '.' };
  if (v > sp.max) return { error: 'Too high. ' + range + '.' };
  const cur = currentTarget(k);
  if (cur !== null && Math.abs(v - cur) < 1e-9) return { info: 'That is already the target, so nothing was sent.' };
  return { value: v };
}
// Why a command for this loop cannot go right now, or '' when it can.
function blockReason(k) {
  const r = S.latest;
  if (S.client?.readyState !== WebSocket.OPEN) return HOSTED ? 'The simulated rig is starting.' : 'Not connected to the dashboard service. Is py main.py still running on this laptop?';
  if (!S.service) return 'Connecting to the dashboard service.';
  if (S.service.mode === 'replay') return 'This is a replay of recorded data, so commands are off.';
  if (!S.lastAt) return 'Waiting for the first data from the Nano.';
  if (ageMs() >= CONFIG.COMMAND_FRESH_MS) return 'No fresh data from the Nano, so commands are off until it comes back.';
  if (!S.service.commands_available) return S.service.broker_connected === false ? 'The MQTT broker is not connected, so a command cannot reach the Nano.' : 'The gateway is offline, so a command cannot reach the Nano.';
  if (k === 'rpm' && r && r.stir_mode && r.stir_mode !== 'pi') return 'Stirring is in manual PWM mode, so the Nano refuses RPM targets.';
  return '';
}
const LP = {};
function buildLoop() {
  const lane = $('loop-lane'), out = $('loop-out'), z = $('loop-z');
  LP.main = { ...grabChart(lane), doses: lane.querySelector('.r-doses') };
  LP.out = { area: out.querySelector('.r-o-a'), line: out.querySelector('.r-o-l'), doses: out.querySelector('.r-doses'), runs: out.querySelector('.r-os-runs'), hov: out.querySelector('.r-hov') };
  LP.z = { spans: z.querySelector('.r-spans'), fill: z.querySelector('.r-d-zf'), th: z.querySelector('.r-d-th'), line: z.querySelector('.r-d-z'), hov: z.querySelector('.r-hov') };
}
// A line and the area under it, broken wherever data is missing.
function seriesPath(pts, pick, X, Y, H) {
  let line = '', area = '', seg = [], prev = null;
  const flush = () => {
    if (seg.length) {
      line += 'M' + seg.join(' L') + ' ';
      area += 'M' + seg[0].split(' ')[0] + ' ' + H + ' L' + seg.join(' L') + ' L' + seg[seg.length - 1].split(' ')[0] + ' ' + H + ' Z ';
    }
    seg = [];
  };
  for (const s of pts) {
    const v = pick(s);
    if (v === null || (prev && s.t - prev.t > CONFIG.GAP_AFTER_MS)) flush();
    prev = s;
    if (v !== null) seg.push(X(s.t).toFixed(1) + ' ' + Y(v).toFixed(1));
  }
  flush();
  return { line, area };
}
function renderLoop(now) {
  const k = S.loop, sp = SPEC[k], r = S.latest, stale = isStale(), st = stateOf(k);
  document.querySelectorAll('.r-lsw [data-loop]').forEach(b => { const on = b.dataset.loop === k; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); });
  $('loop-name').textContent = sp.page;
  $('loop-csv').disabled = S.log.length === 0;
  $('loop-csv').setAttribute('aria-label', 'Export the ' + sp.page.toLowerCase() + ' data as CSV, ' + S.log.length + ' rows');
  $('loop-csv-n').textContent = S.log.length.toLocaleString('en-GB') + ' rows';
  const chip = $('loop-st'); chip.textContent = st[0]; chip.className = 'r-chip ' + st[1]; chip.hidden = !st[0];
  $('loop-card').className = 'r-fp r-lcard' + (warnOf(k, st) ? ' is-warn' : '') + (st[1] === 'bad' ? ' is-bad' : '') + flashCls(k);
  const running = !!r && !!r.run[sp.sub], rk = $('loop-rk');
  rk.dataset.run = sp.sub;
  rk.className = 'r-rk remote-control' + (running ? ' is-run' : '') + (pendingFor(k) ? ' is-wait' : '');
  rk.setAttribute('aria-pressed', String(running)); rk.setAttribute('aria-label', 'Run ' + sp.page.toLowerCase());
  $('loop-val').textContent = valText(k); $('loop-unit').textContent = sp.unit || 'pH';
  const tg = fmt(currentTarget(k), sp.dp);
  setOdo($('loop-sp'), tg === '--' ? tg : tg + unitText(k));
  const d = devOf(k);
  $('loop-dev').textContent = d.text || '--'; $('loop-dev').className = d.out ? 'is-out' : '';
  const rc = runClock(sp.sub, stale);
  $('loop-run-l').textContent = rc ? rc.l : 'Running'; $('loop-run').textContent = rc ? rc.v : '--';
  const notCom = !!r && !stale && !r.configured[sp.sub];
  $('loop-ci').hidden = !notCom;
  if (notCom) $('loop-ci').textContent = 'Not commissioned: the Nano keeps this switched off until ' + COMMISSION[k] + ' = true in config.h.';
  // A hardware fault names itself and offers Reset, which the Nano accepts only while the loop is idle.
  const f = r && !stale ? (r.faults[sp.grp] || []) : [];
  $('loop-fault').hidden = !f.length;
  if (f.length) $('loop-fault').firstElementChild.textContent = f.map(x => FAULT_TEXT[x] || x).join(', ') + (running ? '. Idle ' + sp.page.toLowerCase() + ' to reset it.' : '');
  $('loop-reset').dataset.target = sp.sub;
  const m = S.msgs[k], age = m ? Date.now() - m.at : 0, msg = $('loop-msg');
  const show = !!m && (m.kind === 'wait' ? pendingFor(k) : age < (m.kind === 'ok' ? 2600 : 9000));
  msg.hidden = !show;
  if (show) { msg.className = 'r-msg is-' + m.kind; msg.firstElementChild.textContent = m.text; msg.lastElementChild.hidden = m.kind !== 'wait'; }
  renderLoopForm(k);
  renderLoopChart(k, now);
  renderLoopSide(k, stale);
}
function renderLoopForm(k) {
  const sp = SPEC[k], field = $('loop-in'), slider = $('loop-slider');
  $('loop-range').textContent = 'Allowed ' + sp.min + '–' + sp.max + unitText(k);
  $('loop-in-u').textContent = sp.unit || 'pH';
  field.setAttribute('aria-label', sp.field); slider.setAttribute('aria-label', sp.field);
  const cur = fmt(currentTarget(k), sp.dp), draft = S.drafts[k] !== undefined ? S.drafts[k] : cur === '--' ? '' : cur;
  if (document.activeElement !== field && field.value !== draft) field.value = draft;
  slider.min = sp.min; slider.max = sp.max; slider.step = sp.step;
  const sv = Number(String(draft).replace(',', '.'));
  if (document.activeElement !== slider && draft !== '' && Number.isFinite(sv)) slider.value = clamp(sv, sp.min, sp.max);
  $('loop-min').textContent = sp.min + unitText(k); $('loop-max').textContent = sp.max + unitText(k);
  const e = S.errors[k], err = e && e.from === 'loop' ? e : null, bad = !!err && err.kind === 'error';
  $('loop-err').hidden = !err; $('loop-err').textContent = err ? err.text : '';
  $('loop-err').className = 'r-err' + (err && err.kind === 'info' ? ' is-info' : '');
  field.classList.toggle('is-invalid', bad); field.setAttribute('aria-invalid', String(bad));
  const asking = S.ask === k && S.askFrom === 'loop';
  $('loop-ask').hidden = !asking;
  if (asking) $('loop-ask').querySelector('.r-ask-t').textContent = askText(k);
  const block = blockReason(k);
  $('loop-hint').textContent = block || (pendingFor(k) ? 'Waiting for the Nano to answer the last change.'
    : 'Type a value, use − and +, or drag the slider, then Send. A change bigger than ' + sp.maxStep + (unitText(k) || ' pH') + ' asks you to slide to confirm.');
  $('loop-hint').className = 'r-note' + (block ? ' is-warn' : '');
}
function renderLoopChart(k, now) {
  const sp = SPEC[k], span = S.loopRange * 1000, t0 = now - span, W = 1000, H = 100, fx = t => clamp((t - t0) / span, 0, 1), X = t => fx(t) * W;
  const hf = S.hover && S.hover.scope === 'loop' ? S.hover.f : null;
  document.querySelectorAll('[data-lrange]').forEach(b => { const on = Number(b.dataset.lrange) === S.loopRange; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); });
  $('loop-lane-n').textContent = sp.name + (sp.unit ? ' (' + sp.unit + ')' : '');
  // the reading against its target, with the same event marks as everywhere else
  const main = LP.main, c = chartOf(k, span, W, H, now), runs = runsOf(k, t0, now);
  paintChart(main, c);
  if (c) syncSpans(main.spans, eventSpans(runs, t0, span, main.plot.clientWidth));
  const pts = S.samples.filter(s => s.t >= t0 - 1500), doses = k === 'ph' ? pts.filter(s => s.dose && s.t >= t0) : [];
  syncList(main.doses, doses, spanEl(), (el, s) => { el.className = 'r-dose' + (s.dose === 'base' ? ' is-base' : ''); el.style.left = pct(fx(s.t)); });
  let hm = null;
  if (c && hf !== null) { hm = hoverAt(k, c, hf, W, H, runs, true); if (hm.t) hm.rows.unshift({ l: 'Time', v: clockText(hm.t) }); }
  drawHover(main.hov, hm);
  // what the Nano drove: heater or motor duty, or the pH doses
  const o = LP.out, near = hf === null ? null : nearestIn(pts, t0 + hf * span);
  syncList(o.runs, runBands(pts, SPEC[k].sub, t0, span, now), spanEl('r-os-run'), (el, b) => { el.style.left = pct(b.x0); el.style.width = pct(b.x1 - b.x0); });
  let ho = null;
  if (k === 'ph') {
    $('loop-out-n').textContent = 'Pump doses (acid, base)';
    o.line.setAttribute('d', ''); o.area.setAttribute('d', '');
    syncList(o.doses, doses, spanEl(), (el, s) => { el.className = 'r-dose is-tall' + (s.dose === 'base' ? ' is-base' : ''); el.style.left = pct(fx(s.t)); });
    $('loop-out-top').textContent = ''; $('loop-out-bot').textContent = '';
    if (near) ho = { x: fx(near.t), y: null, mid: true, value: near.dose ? (near.dose === 'acid' ? 'Acid dose' : 'Base dose') : 'No dose',
      rows: [{ l: 'Acid used', v: num(near.acid_ms) === null ? '--' : (near.acid_ms / 1000).toFixed(1) + ' s' }, { l: 'Base used', v: num(near.base_ms) === null ? '--' : (near.base_ms / 1000).toFixed(1) + ' s' }] };
  } else {
    const key = k === 'temp' ? 'heater' : 'motor', p = seriesPath(pts, s => num(s[key]), X, v => H - clamp(v, 0, 1) * H, H);
    $('loop-out-n').textContent = (k === 'temp' ? 'Heater' : 'Motor') + ' (% duty)';
    o.line.setAttribute('d', p.line); o.area.setAttribute('d', p.area);
    syncList(o.doses, [], spanEl(), () => {});
    $('loop-out-top').textContent = '100 %'; $('loop-out-bot').textContent = '0';
    if (near) { const v = num(near[key]); ho = { x: fx(near.t), y: v === null ? null : clamp(1 - v, 0, 1), mid: true, value: v === null ? 'No reading' : Math.round(v * 100) + ' %', rows: [] }; }
  }
  drawHover(o.hov, ho);
  // this loop's detector score against the alarm line
  const zTop = S.zThreshold * 4, ZY = z => (H - clamp(z / zTop, 0, 1) * H).toFixed(1);
  const learnSpan = l => ({ cls: 'is-learn', x0: fx(l.t0 - 500), x1: fx(l.t1 + 500), text: fx(l.t1) - fx(l.t0) > 0.08 ? 'relearning' : '' });
  let zl = '', zf = '', pen = false, prev = null, learn = null;
  const zs = [];
  for (const s of pts) {
    const dt = s.det && s.det[k], z = dt && num(dt.score) !== null ? dt.score : null;
    if (z === null || (prev && s.t - prev.t > CONFIG.GAP_AFTER_MS)) pen = false;
    if (prev && s.t - prev.t >= CONFIG.NO_DATA_GAP_MS) zs.push({ cls: 'is-gap', x0: fx(prev.t), x1: fx(s.t) });
    prev = s;
    if (dt && dt.state === 'learning') { if (learn) learn.t1 = s.t; else learn = { t0: s.t, t1: s.t }; }
    else if (learn) { zs.push(learnSpan(learn)); learn = null; }
    if (z === null) continue;
    zl += (pen ? 'L' : 'M') + X(s.t).toFixed(1) + ' ' + ZY(z) + ' ';
    pen = true;
    if (z > S.zThreshold) zf += 'M' + X(s.t - 500).toFixed(1) + ' 0H' + X(s.t + 500).toFixed(1) + 'V' + H + 'H' + X(s.t - 500).toFixed(1) + 'Z';
  }
  if (learn) zs.push(learnSpan(learn));
  if (prev && S.lastAt && isStale()) zs.push({ cls: 'is-gap', x0: fx(prev.t), x1: 1 });
  LP.z.line.setAttribute('d', zl); LP.z.fill.setAttribute('d', zf);
  LP.z.th.setAttribute('d', 'M0 ' + ZY(S.zThreshold) + ' L' + W + ' ' + ZY(S.zThreshold));
  syncSpans(LP.z.spans, zs);
  $('loop-z-l').textContent = 'alarm above ' + S.zThreshold;
  $('loop-z-y').textContent = String(S.zThreshold); $('loop-z-y').style.top = pct(Number(ZY(S.zThreshold)) / H);
  let hz = null;
  if (near) {
    const dt = near.det && near.det[k], z = dt && num(dt.score) !== null ? dt.score : null;
    hz = { x: fx(near.t), y: z === null ? null : clamp(Number(ZY(z)) / H, 0, 1), mid: true, rows: [],
      value: !dt ? 'No score' : dt.state === 'learning' ? 'Relearning' : dt.state === 'invalid' ? 'No reading' : z === null ? 'No score' : 'z ' + z.toFixed(1) + (dt.state === 'alarm' ? ', alarm' : '') };
  }
  drawHover(LP.z.hov, hz);
  $('loop-xhair').hidden = hf === null;
  if (hf !== null) $('loop-xhair').style.left = pct(hf);
  const every = (S.loopRange <= 60 ? 10 : S.loopRange <= 300 ? 60 : 180) * 1000, ticks = [];
  for (let t = Math.ceil(t0 / every) * every; t <= now; t += every) if (fx(t) > 0.03 && fx(t) < 0.97) ticks.push({ x: fx(t), text: clockText(t).slice(0, every >= 60000 ? 5 : 8) });
  syncList($('loop-xax'), ticks, spanEl(), (el, x) => { el.style.left = pct(x.x); el.textContent = x.text; });
}
function renderLoopSide(k, stale) {
  const r = S.latest, sp = SPEC[k];
  $('loop-budget').hidden = k !== 'ph';
  if (k === 'ph') {
    // Each pump's on-time since the Nano started, against its dose limit: amber past 75 %, red at the limit.
    const limit = CONFIG.DOSE_LIMIT_MS / 1000;
    const rows = ['acid', 'base'].map(p => { const ms = r ? num(r[p + '_ms']) : null; return { p, ms, frac: ms === null ? 0 : ms / CONFIG.DOSE_LIMIT_MS, on: !stale && pumpOn(p) }; });
    syncList($('loop-bud'), rows, () => {
      const row = document.createElement('div');
      row.innerHTML = '<span class="r-bud-l"></span><span class="r-bud-t"><span class="r-bud-f"></span></span><span class="r-bud-v"></span>';
      return row;
    }, (row, x) => {
      row.className = 'r-bud' + (x.frac >= 1 ? ' is-full' : x.frac >= 0.75 ? ' is-high' : '') + (x.on ? ' is-on' : '');
      row.querySelector('.r-bud-l').textContent = x.p === 'acid' ? 'Acid' : 'Base';
      row.querySelector('.r-bud-f').style.width = pct(Math.min(1, x.frac));
      row.querySelector('.r-bud-v').textContent = x.ms === null ? '--' : (x.ms / 1000).toFixed(1) + ' / ' + limit + ' s' + (x.on ? ', dosing' : '');
    });
  }
  const rows = signalGroups()[KEYS.indexOf(k)][1].concat([['Commissioned', !r ? '--' : r.configured[sp.sub] ? 'Yes' : 'No, ' + COMMISSION[k] + ' is false', !!r && !r.configured[sp.sub]]]);
  const html = '<dl class="r-sig-g">' + rows.map(sigRow).join('') + '</dl>';
  if ($('loop-sig').innerHTML !== html) $('loop-sig').innerHTML = html;
  const list = logItems().filter(e => e.keys.includes(k)).slice(0, 8);
  syncKeyed($('loop-log'), list, e => e.key, makeLogItem, fillLogItem);
  $('loop-log-none').hidden = list.length > 0;
  $('loop-note').hidden = k !== 'ph';
}
// ---------- the Connection panel: where the data comes from ----------
// One place for the real rig over MQTT or the simulated rig, the broker settings, and faults to try on the simulated
// rig. Switching changes the dashboard on this laptop for every open page and starts the charts afresh.
const MQ_DEFAULT = { host: 'engf0001.cs.ucl.ac.uk', port: '1883', root: 'group31/bioreactor' };
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const ROOT_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
// The same checks the laptop service makes, so a mistake is named before anything is sent.
function checkMqtt(host, port, root) {
  host = host.trim(); port = port.trim(); root = root.trim().replace(/^\/+|\/+$/g, '');
  if (!host) return { field: 'host', error: "Enter the broker's address, for example engf0001.cs.ucl.ac.uk." };
  if (/:\/\/|[:/]/.test(host)) return { field: 'host', error: 'Give only the broker name: no mqtt://, no slash, and the port in its own box.' };
  if (!HOST_RE.test(host)) return { field: 'host', error: 'That broker address has characters a host name cannot have. Use letters, digits, dots and dashes.' };
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return { field: 'port', error: 'The port must be a whole number from 1 to 65535. The UCL broker uses 1883.' };
  if (!root || root.length > 100 || !ROOT_RE.test(root)) return { field: 'root', error: 'The topic root is letters, digits, - and _ in parts separated by /, with no spaces, + or #. For example group31/bioreactor.' };
  return { host, port: Number(port), root };
}
function sendSource(body) {
  if (S.client?.readyState !== WebSocket.OPEN) { S.connErr = 'Not connected to the dashboard service on this laptop. Is py main.py still running?'; schedule(); return; }
  // Marked first: the in-browser service answers before send() even returns.
  S.connPending = true; S.connErr = '';
  S.client.send(JSON.stringify({ kind: 'source', ...body }));
  schedule();
}
function chooseSource(src) {
  const sv = S.service;
  if (!sv || sv.mode === 'mock') return;
  S.srcView = src; S.connErr = ''; S.connErrField = null;
  if (src === 'demo' && sv.mode === 'live') sendSource({ source: 'demo' });
  if (src === 'live' && sv.mode !== 'live') requestAnimationFrame(() => $(sv.hosted ? 'mq-url' : 'mq-host').focus());
  schedule();
}
function submitMqtt() {
  // On the website this page connects to the broker itself, over a WebSocket address; on the laptop the service does,
  // over host and port.
  const hosted = !!(S.service && S.service.hosted);
  const res = hosted ? window.checkBrokerUrl($('mq-url').value, $('mq-root-in').value) : checkMqtt($('mq-host').value, $('mq-port').value, $('mq-root-in').value);
  S.connErrField = res.error ? res.field : null;
  if (res.error) { S.connErr = res.error; schedule(); return; }
  if (hosted) sendSource({ source: 'live', url: res.url, topic_root: res.root, username: $('mq-user').value.trim(), password: $('mq-pass').value });
  else sendSource({ source: 'live', host: res.host, port: res.port, topic_root: res.root });
}
// The service switched source (from this page or another): start this page afresh so nothing from the other source
// looks like current data or answers a command.
function onSource(data) {
  S.connPending = false; S.connErr = ''; S.connErrField = null; S.mqDirty = false;
  S.srcView = data.mode === 'live' ? 'live' : data.mode === 'replay' ? 'replay' : 'demo';
  if (data.changed) {
    Object.assign(S, { latest: null, lastAt: 0, samples: [], log: [], alerts: [], active: {}, cmds: [], pending: {}, sent: {}, msgs: {}, wire: null,
      runs: {}, flash: {}, demo: { spike: false, invalid: false, paused: false }, hover: null, edit: null, ask: null, restore: null, pageStartedAt: Date.now() });
    if (data.mode === 'replay') showToast('ok', 'Replay of recorded data', data.note || 'Readings from the real rig, played at the speed they happened. Commands are off.');
    else showToast('ok', data.mode === 'live' ? 'Showing the real rig' : 'Showing the simulated rig',
      data.mode === 'live' ? 'Waiting for the Nano through the MQTT broker.' : 'Nothing here reaches the real rig.');
    if (S.view === 'connection') closeLayer(); // so the path can be watched as each part comes up
  }
  if (!data.saved) S.connErr = 'Switched, but the choice could not be saved on this laptop, so the next start may use the old one.';
  schedule();
}
function renderConnection() {
  const sv = S.service, open = S.layer === 'conn', mode = sv ? sv.mode : null, hosted = !!sv && !!sv.hosted, mock = mode === 'mock';
  const wsOpen = S.client?.readyState === WebSocket.OPEN, r = S.latest, stale = isStale();
  $('conn-panel').hidden = !open;
  $('status-btn').setAttribute('aria-expanded', String(open));
  const view = S.srcView || (mode === 'live' ? 'live' : mode === 'replay' ? 'replay' : 'demo');
  document.querySelector('.r-src').hidden = mode === 'replay';
  document.querySelectorAll('[data-source]').forEach(b => {
    const on = b.dataset.source === view;
    b.classList.toggle('is-on', on); b.setAttribute('aria-checked', String(on));
    b.disabled = !sv || mock;
  });
  const kept = !!(sv && sv.saving && sv.saving.file && !sv.saving.error && !sv.saving.missed);
  const clears = " Switching clears this page's charts, events and CSV log" + (kept ? '. The readings so far stay saved on this laptop.' : ', so download the CSV first if you need it.') + ' It switches every open page on this laptop.';
  $('src-note').textContent = !sv ? 'Connecting to the dashboard service.'
    : mode === 'replay' ? 'Playing back recorded readings at the speed they happened. Nothing here reaches the rig, and commands are off. Leave the replay below to go back.'
    : hosted && view === 'live' && mode !== 'live' ? "Enter the broker's secure WebSocket address and the topic root, then Connect. This page then reads the rig and sends commands through that broker itself. The broker must accept WebSocket connections, and anyone with this address and topic root can do the same, so keep them to the team."
    : hosted && view === 'live' ? 'Connected from this browser through the broker below: readings come in and commands go out directly, and a command counts only once the Nano answers. The address and topic root are remembered in this browser; a password never is.'
    : hosted ? 'Showing a simulated rig in your browser: nothing here reaches the real one. Choose Real rig (MQTT) to connect this page to the broker.'
    : mock ? 'This is the separate simulated rig at /mock. The main dashboard, without /mock, can show the real rig.'
    : view === 'live' && mode !== 'live' ? 'Check the broker below, then press Connect.' + clears
    : view === 'live' ? 'Showing the real rig through the MQTT broker below. To use another broker or topic root, change it and press Reconnect.'
    : 'Showing a simulated rig: nothing here reaches the real one.' + clears;
  const formOn = view === 'live' && !mock && !!sv;
  $('mq-form').hidden = !formOn;
  for (const id of ['mq-url-row', 'mq-user-row', 'mq-pass-row']) $(id).hidden = !hosted;
  for (const id of ['mq-host-row', 'mq-port-row', 'mq-defaults']) $(id).hidden = hosted;
  if (formOn && !S.mqDirty && sv.broker) {
    const fill = hosted ? [['mq-url', sv.broker.url || ''], ['mq-user', sv.broker.username || ''], ['mq-root-in', sv.topic_root]]
      : [['mq-host', sv.broker.host], ['mq-port', String(sv.broker.port)], ['mq-root-in', sv.topic_root]];
    for (const [id, v] of fill) if (document.activeElement !== $(id)) $(id).value = v;
  }
  $('mq-save').textContent = S.connPending ? 'Connecting…' : mode === 'live' ? 'Reconnect' : 'Connect to the real rig';
  $('mq-save').disabled = !!S.connPending;
  $('mq-err').hidden = !S.connErr; $('mq-err').textContent = S.connErr || '';
  for (const [id, f] of [['mq-url', 'url'], ['mq-host', 'host'], ['mq-port', 'port'], ['mq-root-in', 'root']]) {
    const bad = S.connErrField === f;
    $(id).classList.toggle('is-invalid', bad); $(id).setAttribute('aria-invalid', String(bad));
  }
  const m = sv && sv.mqtt, b = sv && sv.broker, where = b ? (b.url || b.host + ':' + b.port) : '';
  const mq = $('mq-conn');
  mq.textContent = !sv ? '--' : mode === 'replay' ? 'Not used (replay)' : mode !== 'live' ? 'Not used (simulated rig)'
    : !m ? (sv.broker_connected ? 'Connected to ' + where : 'Not connected')
    : m.state === 'connected' ? 'Connected to ' + where : m.state === 'connecting' ? 'Connecting to ' + where + '…' : m.detail || 'Cannot reach ' + where;
  mq.className = sv && mode === 'live' && m && m.state === 'failed' ? 'is-bad' : '';
  $('link-gateway').textContent = !sv ? '--' : mode === 'replay' ? (sv.replay && sv.replay.simulated ? 'Simulated' : 'Recorded') : mode !== 'live' ? 'Simulated' : sv.gateway === 'online' ? 'Online' : sv.gateway === 'offline' ? 'Offline' : 'Not heard from yet';
  const age = ageMs(), secs = age === null ? 0 : Math.floor(age / 1000);
  $('link-nano').textContent = !r ? 'No data yet' : 'Boot ' + r.boot_id + (stale ? ', no data for ' + secs + ' s' : ', last data ' + secs + ' s ago');
  const s = lastSample();
  const learning = KEYS.filter(k => s && s.det && s.det[k] && s.det[k].state === 'learning').map(k => k === 'ph' ? 'pH' : SPEC[k].name.toLowerCase());
  $('link-detector').textContent = !sv ? '--' : (sv.detector || 'running') + (learning.length ? '; relearning ' + learning.join(', ') : '');
  $('conn').textContent = hosted ? (mode === 'live' ? 'Straight to the broker from this browser' : 'Runs in this browser') : wsOpen ? '127.0.0.1:' + localWsPort + ', connected' : 'Not connected; retrying';
  $('mq-topics-box').hidden = !sv || mock;
  const html = (sv && sv.topics ? Object.entries(sv.topics) : []).map(([n, t]) => `<div class="r-row"><dt>${esc(n)}</dt><dd>${esc(t).replace(/\//g, '/<wbr>')}</dd></div>`).join('');
  if ($('mq-topics').innerHTML !== html) $('mq-topics').innerHTML = html;
  // Faults to try exist only on a simulated rig.
  $('sim-faults').hidden = !(mode === 'demo' || mock);
  renderReplay(sv);
  document.querySelectorAll('[data-demo]').forEach(bt => bt.setAttribute('aria-pressed', String(!!S.demo[{ spike: 'spike', invalid: 'invalid', pause: 'paused' }[bt.dataset.demo]])));
  $('system-status').textContent = !sv ? '' : 'Ignored duplicate or reordered packets: ' + sv.rejected_packets + (sv.error ? '. ' + sv.error : '');
}

// The replays this page can play (interface/web/replay/index.json), read once.
function loadReplays() {
  fetch('replay/index.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(idx => {
    S.replays = idx && Array.isArray(idx.replays) ? idx.replays.filter(e => e && /^[0-9A-Za-z][0-9A-Za-z_-]{0,40}$/.test(e.name)) : [];
    schedule();
  }).catch(() => { S.replays = []; schedule(); });
}
function replayHref(name) {
  const q = new URLSearchParams(location.search);
  q.delete('replay'); q.delete('browser-rig');
  if (name) q.set('replay', name);
  const qs = q.toString();
  return location.pathname + (qs ? '?' + qs : '');
}
function renderReplayList(sv) {
  const list = S.replays || [], current = sv && sv.mode === 'replay' ? new URLSearchParams(location.search).get('replay') || '' : null;
  $('replay-list').hidden = !list.length && current === null;
  // Each replay: a link that plays it, then its readings as CSV files to download.
  const files = e => (Array.isArray(e.files) ? e.files : []).filter(f => f && /^replay\/data\/[0-9A-Za-z][0-9A-Za-z_-]{0,60}\.csv$/.test(f.href));
  let html = list.map(e => `<a class="r-mi" href="${esc(replayHref(e.name))}"${current === e.name ? ' aria-current="page"' : ''}><span>${esc(e.title || e.name)}</span><span class="r-mi-t">${current === e.name ? 'Playing' : 'Play'}</span></a>`
    + (files(e).length ? `<p class="r-dl">Download CSV: ${files(e).map(f => `<a href="${esc(f.href)}" download>${esc(f.label || 'Readings')}</a>`).join(' ')}</p>` : '')).join('');
  if (current !== null) html += `<a class="r-mi" href="${esc(replayHref(null))}"><span>Leave the replay</span><span class="r-mi-t">Back to the rig</span></a>`;
  if ($('replay-links').innerHTML !== html) $('replay-links').innerHTML = html;
}
// The replay's place, pause button and moments to jump to.
function renderReplay(sv) {
  renderReplayList(sv);
  const rp = sv && sv.mode === 'replay' ? sv.replay : null;
  $('replay-box').hidden = !rp;
  if (!rp) return;
  $('replay-h').textContent = rp.title || 'Replay';
  $('replay-note').textContent = sv.error ? sv.error : !rp.loaded ? 'Loading the recording.'
    : (rp.simulated ? 'Simulated readings, scripted ' : 'Recorded ') + rp.from + ' to ' + rp.to + ' (London time). Now at ' + (rp.clock || rp.from) + ', ' + Math.floor(rp.done * 100) + ' % through'
      + (rp.ended ? ', finished' : rp.paused ? ', paused' : '') + '.'
      + (rp.simulated ? ' Nothing here came from the real rig.' : ' Pauses longer than ' + rp.gap_cap_s + ' s, while the controller was off or being uploaded, are shortened.');
  $('replay-note').className = sv.error ? 'r-err' : 'r-note';
  $('replay-pause').hidden = !rp.loaded;
  $('replay-pause').textContent = rp.ended ? 'Play again from the start' : rp.paused ? 'Play' : 'Pause';
  $('replay-jump').hidden = !rp.loaded;
  const html = rp.marks.map((m, i) => `<button type="button" class="r-mi" data-replay-mark="${i}"><span>${esc(m.label)}</span><span class="r-mi-t">${esc(m.clock)}</span></button>`).join('');
  if ($('replay-marks').innerHTML !== html) $('replay-marks').innerHTML = html;
}

// ---------- Connection: the path a message takes, and the messages themselves ----------
// Four parts in the order a reading passes them. Each part and the link before it take their state from what this page
// can really see: its own link, the service's broker state, the gateway's status message and the age of the readings.
const PARTS = [['nano', 'Controller'], ['gw', 'Gateway'], ['broker', 'MQTT broker'], ['dash', 'Dashboard']];
const LINKS = [['uart', 'Serial wires', '115,200 baud'], ['wifi', 'Wi-Fi', 'MQTT'], ['net', 'Network', 'MQTT']];
// One dot runs the length of the path for each real message: readings to the right, a command to the left, its reply back.
function beat(kind) {
  if (S.view !== 'connection' || S.service?.mode !== 'live' || document.hidden) return;
  S.beatN += 1;
  const cls = 'r-dot is-' + kind + (S.beatN % 2 ? ' runA' : ' runB');
  document.querySelectorAll('#path [data-dot="' + kind + '"]').forEach(el => { el.className = cls; });
}
function buildPath() {
  let html = '';
  PARTS.forEach(([id, name], i) => {
    if (i) {
      const [lid, a, b] = LINKS[i - 1];
      html += `<li class="r-lk" id="lk-${lid}" aria-hidden="true"><span class="r-lk-l"><span>${a}</span><span class="r-lk-m">${b}</span></span><span class="r-lk-w"><i data-dot="tele" class="r-dot"></i><i data-dot="cmd" class="r-dot"></i><i data-dot="ack" class="r-dot"></i></span></li>`;
    }
    html += `<li class="r-pt" id="pt-${id}"><span class="r-pt-d" aria-hidden="true"></span><span class="r-pt-n">${name}</span><span class="r-pt-s" id="pts-${id}"></span><span class="r-pt-w" id="ptw-${id}"></span></li>`;
  });
  $('path').innerHTML = html;
}
// What each part is doing. States: ok, wait, bad (the first thing to fix), unk (cannot be known past the break), off.
function pathState() {
  const sv = S.service, r = S.latest, live = !!sv && sv.mode === 'live', hosted = !!sv && !!sv.hosted;
  const wsOpen = S.client?.readyState === WebSocket.OPEN, stale = isStale(), age = ageMs(), secs = Math.floor((age === null ? Date.now() - S.pageStartedAt : age) / 1000);
  const b = sv && sv.broker, where = b ? (b.url || b.host + ':' + b.port) : '';
  const st = { nano: ['unk', 'Not known'], gw: ['unk', 'Not known'], broker: ['unk', 'Not known'], dash: ['ok', 'Receiving'] }, lk = { uart: 'unk', wifi: 'unk', net: 'unk' };
  const out = (title, msg, bad) => ({ st, lk, where, title, msg, bad: !!bad });
  if (!wsOpen || !sv) {
    st.dash = ['bad', 'No link to the service on this laptop'];
    return out('This page has lost the dashboard service.', 'Check that py main.py is still running on this laptop.', true);
  }
  if (!live) {
    const sim = sv.mode !== 'replay';
    st.nano = ['ok', sim ? 'Simulated on this laptop' : 'Recorded readings']; st.gw = ['off', 'Not used']; st.broker = ['off', 'Not used'];
    lk.uart = lk.wifi = lk.net = 'off';
    return out(sim ? 'Simulated rig.' : 'Replay.', sim ? 'It runs on this laptop, so nothing passes the gateway or the broker. The messages below have the same form as the real ones.' : 'These readings were recorded, so nothing passes the gateway or the broker.');
  }
  const m = sv.mqtt || {}, up = m.state ? m.state === 'connected' : !!sv.broker_connected;
  if (!up) {
    const failed = m.state === 'failed';
    st.dash = ['wait', 'Waiting'];
    st.broker = [failed ? 'bad' : 'wait', failed ? 'Cannot be reached' : 'Connecting']; lk.net = failed ? 'bad' : 'wait';
    return out(failed ? 'The laptop cannot reach the MQTT broker.' : 'Connecting to the MQTT broker.', m.detail || (failed ? 'Check the address, the port and that this laptop is on the UCL network.' : ''), failed);
  }
  st.broker = ['ok', 'Connected']; lk.net = 'ok';
  const fresh = !!r && !stale;
  if (sv.gateway === 'offline') {
    st.gw = ['bad', 'Offline']; lk.wifi = 'bad'; st.dash = ['wait', 'Waiting'];
    return out('The gateway has dropped off the broker.', 'Check its power and its Wi-Fi. The controller keeps running its loops by itself.', true);
  }
  if (!fresh && sv.gateway !== 'online') {
    st.gw = ['wait', 'Not heard from yet']; lk.wifi = 'wait'; st.dash = ['wait', 'Waiting'];
    return out('Waiting for the gateway.', 'The broker is connected. Nothing has arrived on ' + sv.topic_root + ' yet, so check that the gateway is on and uses the same topic root.');
  }
  st.gw = sv.gateway === 'online' ? ['ok', 'Online'] : ['wait', 'Status not heard yet']; lk.wifi = 'ok';
  if (!fresh) {
    st.nano = ['bad', 'Silent for ' + secs + ' s']; lk.uart = 'bad'; st.dash = ['wait', 'Waiting'];
    return out('The gateway is online, but no readings are reaching it.', 'Check the power on the controller and the wires between the boards.', true);
  }
  st.nano = ['ok', 'Sending readings']; lk.uart = 'ok';
  if (!sv.commands_available) return out('Readings are arriving.', 'Commands open once the gateway has reported that it is online.');
  return out('Connected both ways.', 'Readings arrive every second, and commands can go back.');
}
const WIRE_FIELDS = ['seq', 'uptime_ms', 'temp', 'sp_temp', 'ph', 'sp_ph', 'rpm', 'sp_rpm', 'heater', 'motor', 'acid_ms', 'base_ms'];
const wireVal = v => v === null || v === undefined ? 'null' : typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : typeof v === 'object' ? JSON.stringify(v).replace(/"/g, '').replace(/[{}]/g, '').replace(/:/g, ' ').replace(/,/g, ', ') : String(v);
const wireRow = (f, v, cls = '') => `<div class="r-wr${cls}"><dt>${esc(f)}</dt><dd>${esc(wireVal(v))}</dd></div>`;
const setHtml = (el, html) => { if (el.innerHTML !== html) el.innerHTML = html; };
function tookText(ms) { return ms < 1000 ? Math.max(1, Math.round(ms)) + ' ms' : (ms / 1000).toFixed(1) + ' s'; }
function renderPath() {
  const p = pathState(), sv = S.service, root = sv ? sv.topic_root : '', topics = (sv && sv.topics) || {};
  $('path-t').textContent = p.title; $('path-m').textContent = p.msg; $('path-say').className = 'r-path-say' + (p.bad ? ' is-bad' : '');
  for (const [id] of PARTS) { $('pt-' + id).className = 'r-pt is-' + p.st[id][0]; $('pts-' + id).textContent = p.st[id][1]; }
  for (const [id] of LINKS) $('lk-' + id).className = 'r-lk is-' + p.lk[id];
  const live = !!sv && sv.mode === 'live', hosted = !!sv && !!sv.hosted, b = sv && sv.broker;
  $('ptw-nano').textContent = S.latest ? 'boot ' + S.latest.boot_id : '';
  $('ptw-broker').textContent = live ? p.where : '';
  $('ptw-dash').textContent = hosted ? 'this browser' : 'this laptop';
  $('path-set').hidden = !live || !b;
  if (live && b) setHtml($('path-set'), (b.url ? [['Broker', b.url]] : [['Broker', b.host], ['Port', b.port]]).concat([['Topic root', root]]).map(([l, v]) => `<span class="r-kvg"><span class="r-kvl">${l}</span><span class="r-kvv">${esc(v)}</span></span>`).join(''));
  $('path-edit').textContent = live ? 'Change MQTT settings' : 'Connect to the real rig';
  // the newest reading, exactly as it came
  const w = S.wire, age = w ? Math.floor((Date.now() - w.at) / 1000) : 0;
  $('w-tele-t').textContent = topics.telemetry || ''; $('w-tele-a').textContent = !w ? '' : age < 2 ? 'now' : age + ' s ago';
  setHtml($('w-tele'), w ? WIRE_FIELDS.filter(f => f in w.raw).map(f => wireRow(f, w.raw[f])).join('') : '');
  $('w-tele-none').hidden = !!w; $('w-tele-all').hidden = !w;
  if (w && $('w-tele-all').open) { const t = JSON.stringify(w.raw, null, 1); if ($('w-tele-raw').textContent !== t) $('w-tele-raw').textContent = t; }
  // the last command and the reply that carries the same id
  const c = S.cmds[0], cmd = c && c.command, ack = c && c.ack;
  $('w-cmd-none').hidden = !!cmd; $('w-ack-none').hidden = !!ack || !cmd;
  $('w-cmd-t').textContent = cmd ? topics[cmd.action === 'setpoints' ? 'setpoints/set' : 'command'] || '' : '';
  $('w-ack-t').textContent = ack ? topics.ack || '' : '';
  $('w-cmd-a').textContent = cmd ? clockText(c.at) : '';
  $('w-ack-a').textContent = ack ? 'after ' + tookText(c.doneAt - c.at) : '';
  $('w-cmd-w').textContent = cmd ? c.what : ''; $('w-cmd-w').hidden = !cmd;
  $('w-ack-w').textContent = !ack ? '' : c.res === 'ok' ? 'Done' : 'Refused: ' + (c.why || ack.code); $('w-ack-w').hidden = !ack; $('w-ack-w').className = 'r-wv ' + (c && c.res === 'bad' ? 'is-bad' : 'is-ok');
  setHtml($('w-cmd'), !cmd ? '' : wireRow('id', cmd.id, ' is-id') + ['action', 'target', 'values', 'boot_id', 'expires_uptime_ms'].filter(f => f in cmd).map(f => wireRow(f, cmd[f])).join(''));
  const changed = !ack || !ack.applied ? null : cmd.action === 'setpoints' ? Object.fromEntries(Object.keys(cmd.values).map(k => ['sp_' + k, ack.applied['sp_' + k]])) : ack.applied.run || null;
  setHtml($('w-ack'), !ack ? '' : wireRow('id', ack.id, ' is-id') + wireRow('ok', ack.ok) + wireRow('code', ack.code) + (changed ? wireRow('applied', changed) : '') + wireRow('boot_id', ack.boot_id) + wireRow('uptime_ms', ack.uptime_ms));
  $('w-ack-none').textContent = c && c.res === 'bad' ? 'No reply came: ' + (c.why || 'it was not confirmed') : 'Waiting for the controller to answer.';
}

// ---------- header, strip, alerts and toast ----------
function renderHeader() {
  const r = S.latest, stale = isStale(), waiting = isWaiting();
  const wsOpen = S.client?.readyState === WebSocket.OPEN;
  const demo = S.service?.mode === 'demo' || S.service?.mode === 'mock';
  const age = ageMs(), secs = age === null ? Math.floor((Date.now() - S.pageStartedAt) / 1000) : Math.floor(age / 1000);
  let mode, ageText;
  if (!wsOpen) { mode = 'Offline'; ageText = 'local service not reachable'; }
  else if (stale && !waiting) { mode = 'No data'; ageText = 'for ' + secs + ' s'; }
  else if (waiting) { mode = stale ? 'No data' : 'Waiting'; ageText = stale ? 'no packet after ' + secs + ' s' : 'for the first packet'; }
  // A fresh link stays quiet; the age appears once a packet is late enough to matter.
  else { mode = S.service?.mode === 'mock' ? 'Mock rig' : demo ? 'Simulated' : 'Live'; ageText = secs >= 2 ? secs + ' s ago' : ''; }
  // A replay names the recorded time it has reached instead of the age of the last packet.
  const rp = wsOpen && S.service?.mode === 'replay' ? S.service.replay : null;
  if (rp) { mode = 'Replay'; ageText = rp.clock ? rp.clock + (rp.ended ? ', finished' : rp.paused ? ', paused' : '') : rp.loaded ? '' : 'loading'; }
  $('mode').textContent = mode; $('age').textContent = ageText; $('age').hidden = !ageText;
  $('status-btn').className = 'r-status' + (!wsOpen || stale ? ' is-bad' : waiting ? ' is-wait' : '') + (S.layer === 'conn' ? ' is-open' : '');
  $('status-btn').setAttribute('aria-label', mode + (ageText ? ', ' + ageText : '') + '. Connection: real or simulated rig, and MQTT');
  document.querySelectorAll('.r-tab').forEach(tab => {
    const on = tab.dataset.view === S.view || (S.view === 'loop' && tab.dataset.view === 'operate');
    tab.className = 'r-tab' + (on ? ' is-on' : '');
    if (on) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
  });
  const setOpen = S.view === 'settings' || S.view === 'cal';
  $('settings-btn').className = 'r-hbtn is-icon' + (setOpen ? ' is-open' : '');
  if (setOpen) $('settings-btn').setAttribute('aria-current', 'page'); else $('settings-btn').removeAttribute('aria-current');
  renderConnection();
}
// The strip shows only when a person is needed, in this order: no link, no data, a live alarm, loops left idle.
function renderStrip() {
  const r = S.latest, stale = isStale(), wsOpen = S.client?.readyState === WebSocket.OPEN;
  const live = liveFirst(S.alerts).filter(isLive);
  const idle = r && !stale ? KEYS.filter(k => r.configured[SPEC[k].sub] && !r.run[SPEC[k].sub]) : [];
  const age = ageMs(), secs = Math.floor((age === null ? Date.now() - S.pageStartedAt : age) / 1000);
  let cls = '', title = '', msg = '', time = '', go = false, ops = false;
  if (!wsOpen && Date.now() - S.pageStartedAt > 2500) { cls = 'is-stale'; title = 'Not connected'; msg = 'to the local service on this laptop. Retrying every 2 s.'; }
  else if (stale) { cls = 'is-stale'; title = 'No data from the rig'; msg = (S.lastAt ? 'for ' + secs + ' s.' : 'since this page opened.') + ' Readings are blanked and commands are off until it returns.'; }
  else if (live.length) { cls = 'is-alarm'; title = alertTitle(live[0]); msg = plainAlert(live[0]); time = clockText(live[0].at); go = S.view !== 'diagnose'; }
  else if (idle.length) {
    const names = idle.map(k => SPEC[k].page);
    title = (names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] + ' are' : names[0] + ' is') + ' idle';
    msg = S.view === 'operate' ? 'Start them with the controls below.' : 'Start them on Operate.';
    ops = S.view !== 'operate';
  }
  const strip = $('strip');
  if (S.view === 'connection' && cls !== 'is-alarm') title = ''; // the path on this page says it in place
  strip.hidden = !title;
  if (!title) return;
  strip.className = 'r-strip' + (cls ? ' ' + cls : '');
  $('strip-t').textContent = title; $('strip-m').textContent = msg;
  $('strip-time').hidden = !time; $('strip-time').textContent = time;
  $('strip-go').hidden = !go;
  $('strip-ops').hidden = !ops;
}
// An alarm is live while it is the one the detector still holds active for its code; live alarms list first.
const isLive = a => a.level !== 'recovery' && S.active[a.code] === a;
const liveFirst = list => list.filter(isLive).concat(list.filter(a => !isLive(a)));
function makeAlert() {
  const li = document.createElement('li');
  li.innerHTML = '<span class="r-al-m" aria-hidden="true"></span><span class="r-al-t"></span><span class="r-al-w"></span><span class="r-al-d"></span>';
  return li;
}
function fillAlert(li, a) {
  const fresh = a.id === S.newAlertId && Date.now() - a.at < 1500;
  li.className = 'r-al-i' + (a.level === 'recovery' ? ' is-rec' : isLive(a) ? ' is-live' : '') + (fresh ? (S.alertN % 2 ? ' dropA' : ' dropB') : '');
  li.querySelector('.r-al-t').textContent = alertTitle(a);
  li.querySelector('.r-al-w').textContent = clockText(a.at);
  li.querySelector('.r-al-d').textContent = a.message;
}
function renderAlerts() {
  const list = liveFirst(S.alerts);
  syncKeyed($('alerts'), list, a => a.id, makeAlert, fillAlert);
  $('alerts-none').hidden = list.length > 0;
  const active = Object.keys(S.active).length;
  $('bubble').hidden = !active; $('bubble').textContent = active;
  $('bubble').className = 'r-badge' + (S.bumpN ? (S.bumpN % 2 ? ' bumpA' : ' bumpB') : '');
  // The bell swings once when an alarm arrives; recoveries stay quiet.
  $('bell').querySelector('.r-bellic').setAttribute('class', 'r-ico r-bellic' + (S.bumpN ? (S.bumpN % 2 ? ' swA' : ' swB') : ''));
  $('bell').setAttribute('aria-label', active ? 'Alerts, ' + active + ' active' : 'Alerts');
  $('bell').className = 'r-hbtn is-icon' + (S.layer === 'alerts' ? ' is-open' : '');
  $('bell').setAttribute('aria-expanded', String(S.layer === 'alerts'));
  $('drawer').hidden = S.layer !== 'alerts';
  $('drawer-scrim').hidden = S.layer !== 'alerts' && S.layer !== 'conn';
}
let toastShownN = 0;
const TOAST_ICON = {
  ok: '<svg class="r-ico" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7"></path></svg>',
  bad: '<svg class="r-ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"></path></svg>',
  wait: '<svg class="r-ico" viewBox="0 0 24 24"><path d="M12 7v5l3 2M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"></path></svg>',
};
function renderToast() {
  const t = S.toast, el = $('toast');
  el.hidden = !t;
  if (!t || toastShownN === S.toastN) return;
  toastShownN = S.toastN;
  el.className = 'r-toast ' + (S.toastN % 2 ? 'inA' : 'inB');
  $('toast-ic').className = 'r-tic ' + t.kind; $('toast-ic').innerHTML = TOAST_ICON[t.kind] || '';
  $('toast-msg').textContent = t.msg; $('toast-sub').textContent = t.sub;
  const old = $('toast-bar');
  const bar = old.cloneNode(false); old.replaceWith(bar);
  bar.hidden = !!t.pinned;
  const n = S.toastN;
  bar.addEventListener('animationend', () => { if (S.toastN === n) { S.toast = null; schedule(); } });
}

// ---------- editing targets ----------
function nudgeDraft(k, dir, from = 'operate') {
  const sp = SPEC[k], field = from === 'loop' ? $('loop-in') : $('in-' + k);
  const cur = Number(field.value.trim().replace(',', '.'));
  const base = field.value.trim() !== '' && Number.isFinite(cur) ? cur : currentTarget(k) ?? sp.min;
  const v = Math.min(sp.max, Math.max(sp.min, Math.round((base + dir * sp.step) / sp.step) * sp.step)).toFixed(sp.dp);
  S.drafts[k] = v; field.value = v;
  delete S.errors[k]; S.ask = null;
  schedule();
}
function submitTarget(k, raw, force, from = 'operate') {
  const sp = SPEC[k];
  delete S.errors[k]; S.ask = null;
  const fail = (text, kind = 'error') => { S.errors[k] = { text, kind, from }; $('form-msg').textContent = text; schedule(); };
  const res = force ? { value: Number(raw) } : checkTarget(k, raw);
  if (res.error) return fail(res.error);
  if (res.info) return fail(res.info, 'info');
  const block = blockReason(k);
  if (block) return fail(block);
  if (pendingFor(k)) return fail('The Nano has not answered the last change yet. Wait a moment, then send again.');
  const v = res.value, current = currentTarget(k);
  // A big jump asks for a deliberate slide before it is sent.
  if (!force && current !== null && Math.abs(v - current) > sp.maxStep) { S.ask = k; S.askFrom = from; S.askValue = v; schedule(); return; }
  if (sendCommand({ action: 'setpoints', values: { [k]: v } })) {
    $('form-msg').textContent = 'Request sent to local bridge; awaiting the Nano acknowledgement.';
    if (from === 'operate') S.edit = null;
    delete S.drafts[k];
  }
  schedule();
}
function openEditor(k) {
  if (S.edit === k) { S.edit = null; schedule(); return; }
  S.edit = k; S.ask = null; delete S.errors[k]; closeLayer();
  $('in-' + k).value = fmt(currentTarget(k), SPEC[k].dp).replace('--', '');
  schedule();
  requestAnimationFrame(() => $('in-' + k).focus());
}

function updateControls() {
  const ready = commandsReady(), r = S.latest;
  document.querySelectorAll('.remote-control').forEach(el => { el.disabled = !ready; });
  // Reset only while a fault is reported and the loop is idle, as the Nano requires.
  for (const k of KEYS) {
    const sp = SPEC[k], f = r ? (r.faults[sp.grp] || []) : [];
    if (!f.length || (r && r.run[sp.sub])) P[k].reset.disabled = true;
  }
  // Our firmware always reports 'pi'. A controller in manual-PWM mode refuses RPM targets, so don't offer one.
  if (r && r.stir_mode && r.stir_mode !== 'pi') { $('edit-rpm').disabled = true; $('send-rpm').disabled = true; }
  // The subsystem page: the same Reset rule, and Send only when a command can really reach the Nano.
  const lsp = SPEC[S.loop], lf = r ? (r.faults[lsp.grp] || []) : [];
  if (!lf.length || (r && r.run[lsp.sub])) $('loop-reset').disabled = true;
  $('loop-send').disabled = !!blockReason(S.loop) || pendingFor(S.loop);
  $('loop-slide').disabled = !ready;
}

// ---------- layers and views ----------
function openLayer(name) {
  S.layer = S.layer === name ? null : name;
  // Phone menus sit under the header, whose height depends on how its rows wrap.
  document.documentElement.style.setProperty('--bar-bottom', Math.round(document.querySelector('.r-bar').getBoundingClientRect().bottom + 6) + 'px');
  schedule();
}
function closeLayer() { if (S.layer) openLayer(S.layer); }
function setView(view, k) {
  if (!VIEWS.includes(view)) return;
  if (view === 'loop' && !SPEC[k]) k = S.loop;
  if (view === S.view && (view !== 'loop' || k === S.loop)) return;
  if (view === 'loop') S.loop = k;
  S.view = view; S.enterN += 1; S.hover = null; S.edit = null; S.ask = null;
  for (const k of KEYS) delete S.flash[k];
  closeLayer();
  for (const v of VIEWS) {
    const el = $('view-' + v);
    el.hidden = v !== view;
    el.className = 'r-page' + (v === view ? (S.enterN % 2 ? ' fadeA' : ' fadeB') : '');
  }
  const h = hashFor(view, S.loop);
  if (location.hash !== h) location.hash = h;
  window.scrollTo({ top: 0 });
  schedule();
}

// ---------- render loop ----------
let dirty = false;
function schedule() { if (!dirty) { dirty = true; requestAnimationFrame(render); } }
function render() {
  dirty = false;
  const now = Date.now();
  renderHeader();
  renderStrip();
  if (S.view === 'operate') { for (const k of KEYS) renderPlate(k, now); renderEditors(); }
  else if (S.view === 'diagnose') renderDiagnose(now);
  else if (S.view === 'connection') renderPath();
  else if (S.view === 'present') renderPresent();
  else if (S.view === 'settings') renderSettings();
  else if (S.view === 'cal') renderCal();
  else if (S.view === 'loop') renderLoop(now);
  renderAlerts(); renderToast(); updateControls();
  if (waking()) schedule();
}

// ---------- wiring ----------
// Slide to send: a deliberate slide instead of a second click. A drag must start on the knob: a tap elsewhere on the
// track (which would make a range input jump to that spot) is undone, so one tap can never send. Let go early and it
// springs back. Keyboard: arrows move it and End sends, which is just as deliberate.
function wireSlide(input, onSend) {
  let armed = false, pointer = false, last = 0, anim = 0;
  const KNOB = 30, SEND_AT = 97;
  const paint = () => {
    input.style.setProperty('--p', input.value + '%');
    input.parentElement.classList.toggle('is-moved', Number(input.value) > 0);
  };
  const reset = () => { cancelAnimationFrame(anim); input.value = 0; last = 0; paint(); };
  const springBack = () => {
    if (Number(input.value) === 0) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { reset(); return; }
    const from = Number(input.value), t0 = performance.now();
    const step = now => {
      const p = Math.min(1, (now - t0) / 200);
      input.value = Math.round(from * (1 - (1 - Math.pow(1 - p, 3)))); last = Number(input.value); paint();
      if (p < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  };
  input.addEventListener('pointerdown', e => {
    cancelAnimationFrame(anim);
    const r = input.getBoundingClientRect();
    const knobX = r.left + KNOB / 2 + (r.width - KNOB) * Number(input.value) / 100;
    pointer = true; armed = Math.abs(e.clientX - knobX) <= KNOB / 2 + 6;
  });
  input.addEventListener('input', () => {
    const v = Number(input.value);
    if (pointer && !armed) { input.value = last; paint(); return; }
    last = v; paint();
    if (v >= SEND_AT) { pointer = armed = false; reset(); onSend(); }
  });
  const release = () => { if (!pointer) return; pointer = armed = false; springBack(); };
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  input.addEventListener('blur', () => { pointer = armed = false; springBack(); });
  paint();
}
// Hover (or touch) across a chart: remember the fraction across, so the readout follows the data as it scrolls.
function hoverOn(el, scope, ref = el) {
  const move = event => {
    const rect = ref.getBoundingClientRect();
    if (!rect.width) return;
    S.hover = { scope, f: clamp((event.clientX - rect.left) / rect.width, 0, 1) };
    schedule();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerdown', move);
  el.addEventListener('pointerleave', () => { S.hover = null; schedule(); });
}
function startAll() { if (sendCommand({ action: 'start', target: 'all' })) closeLayer(); }
function start() {
  buildPlates();
  buildLanes();
  buildBigs();
  buildPath();
  buildLoop();
  buildSettings();
  if (IS_MOCK) document.title = 'Mock data · ' + document.title;
  if (HOSTED) {
    $('set-share-h').textContent = 'This demo only';
    $('set-share-h').nextElementSibling.textContent = 'In this online demo, changes apply to this browser tab and are forgotten when you close it. On the laptop running the dashboard they are saved and shared with every open page.';
  }
  wireSettingsAndCal();
  loadReplays();
  document.addEventListener('click', event => {
    const t = event.target.closest('button');
    if (!t) return;
    if (t.dataset.source) chooseSource(t.dataset.source);
    else if (t.hasAttribute('data-open-conn')) { if (S.layer !== 'conn') openLayer('conn'); }
    else if (t.dataset.view) setView(t.dataset.view);
    else if (t.dataset.loop) setView('loop', t.dataset.loop);
    else if (t.dataset.action) {
      // Every action button names its target; a missing one never widens to all subsystems.
      if (t.dataset.target && sendCommand({ action: t.dataset.action, target: t.dataset.target })) closeLayer();
    } else if (t.dataset.run) {
      if (S.latest) sendCommand({ action: S.latest.run[t.dataset.run] ? 'idle' : 'start', target: t.dataset.run });
    } else if (t.dataset.demo) {
      if (CONFIG.FAKE_DATA && S.client?.readyState === WebSocket.OPEN) S.client.send(JSON.stringify({ kind: 'demo', action: t.dataset.demo }));
    } else if (t.dataset.replayMark || t.id === 'replay-pause') {
      if (S.service?.mode === 'replay' && S.client?.readyState === WebSocket.OPEN)
        S.client.send(JSON.stringify(t.id === 'replay-pause' ? { kind: 'replay', action: 'pause' } : { kind: 'replay', action: 'jump', mark: Number(t.dataset.replayMark) }));
    } else if (t.dataset.range) { S.range = Number(t.dataset.range); S.hover = null; schedule(); }
    else if (t.dataset.logf) { S.logFilter = t.dataset.logf; schedule(); }
    else if (t.dataset.lrange) { S.loopRange = Number(t.dataset.lrange); S.hover = null; schedule(); }
    else if (t.dataset.lnudge) nudgeDraft(S.loop, Number(t.dataset.lnudge), 'loop');
    else if (t.dataset.nudge) nudgeDraft(t.closest('form').dataset.key, Number(t.dataset.nudge));
    else if (t.hasAttribute('data-cancel')) { S.edit = null; S.ask = null; schedule(); }
    else if (t.hasAttribute('data-keep')) { S.ask = null; schedule(); }
  });
  for (const k of KEYS) {
    wireSlide($('slide-' + k), () => submitTarget(k, S.askValue, true));
    $('edit-' + k).addEventListener('click', () => openEditor(k));
    $('sheet-' + k).addEventListener('submit', e => { e.preventDefault(); submitTarget(k, $('in-' + k).value, false); });
    $('in-' + k).addEventListener('input', () => { S.drafts[k] = $('in-' + k).value; delete S.errors[k]; S.ask = null; schedule(); });
    hoverOn(P[k].c.box, k, P[k].c.plot);
  }
  wireSlide($('start-all'), startAll);
  hoverOn($('lanes'), 'diag', $('lane-z').querySelector('.r-plot'));
  // the subsystem page's target form
  $('loop-form').addEventListener('submit', e => { e.preventDefault(); submitTarget(S.loop, $('loop-in').value, false, 'loop'); });
  $('loop-in').addEventListener('input', () => { S.drafts[S.loop] = $('loop-in').value; delete S.errors[S.loop]; S.ask = null; schedule(); });
  $('loop-in').addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    delete S.drafts[S.loop]; delete S.errors[S.loop]; S.ask = null; $('loop-in').value = ''; $('loop-in').blur(); schedule();
  });
  $('loop-slider').addEventListener('input', () => {
    const k = S.loop; S.drafts[k] = Number($('loop-slider').value).toFixed(SPEC[k].dp); $('loop-in').value = S.drafts[k];
    delete S.errors[k]; S.ask = null; schedule();
  });
  wireSlide($('loop-slide'), () => submitTarget(S.loop, S.askValue, true, 'loop'));
  $('loop-keep').addEventListener('click', () => { S.ask = null; schedule(); });
  hoverOn($('loop-lanes'), 'loop', $('loop-lane').querySelector('.r-plot'));
  window.addEventListener('hashchange', () => { const route = routeOf(location.hash); if (route) setView(route[0], route[1]); });
  $('status-btn').addEventListener('click', () => openLayer('conn'));
  $('conn-close').addEventListener('click', closeLayer);
  $('mq-form').addEventListener('submit', e => { e.preventDefault(); submitMqtt(); });
  for (const id of ['mq-url', 'mq-host', 'mq-port', 'mq-root-in', 'mq-user', 'mq-pass']) $(id).addEventListener('input', () => { S.mqDirty = true; S.connErr = ''; S.connErrField = null; schedule(); });
  $('mq-defaults').addEventListener('click', () => {
    $('mq-host').value = MQ_DEFAULT.host; $('mq-port').value = MQ_DEFAULT.port; $('mq-root-in').value = MQ_DEFAULT.root;
    S.mqDirty = true; S.connErr = ''; S.connErrField = null; schedule();
  });
  $('bell').addEventListener('click', () => openLayer('alerts'));
  $('drawer-close').addEventListener('click', closeLayer);
  $('drawer-scrim').addEventListener('click', closeLayer);
  $('csv-btn').addEventListener('click', startDownload);
  $('loop-csv').addEventListener('click', () => downloadLoopCSV(S.loop));
  $('toast-close').addEventListener('click', () => { S.toast = null; schedule(); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (S.layer) closeLayer();
    else if (S.edit) { const k = S.edit; S.edit = null; S.ask = null; schedule(); $('edit-' + k).focus(); }
  });
  // Open the page the address names, so a shared link or a reload lands in the same place.
  const route = routeOf(location.hash);
  if (route) setView(route[0], route[1]);
  setInterval(schedule, 500);
  connect();
  schedule();
}
// ---------- settings: anyone can change them; the bridge saves and shares them ----------
const SETTING_GROUPS = [
  { id: 'charts', title: 'Charts', fields: [
    { key: 'chart_window_s', label: 'Time shown', choices: [30, 60, 120, 300, 600] },
  ] },
  { id: 'tol', title: 'On target', note: 'A reading that stays outside this band is marked High or Low.', fields: [
    { key: 'tol_temp', label: 'Temperature', unit: '± °C', dp: 1 },
    { key: 'tol_ph', label: 'pH', unit: '± pH', dp: 2 },
    { key: 'tol_rpm', label: 'Stirring', unit: '± rpm', dp: 0 },
  ] },
  { id: 'step', title: 'Ask before a big target change', note: 'A bigger jump asks you to slide to send it.', fields: [
    { key: 'step_temp', label: 'Temperature', unit: '°C', dp: 1 },
    { key: 'step_ph', label: 'pH', unit: 'pH', dp: 1 },
    { key: 'step_rpm', label: 'Stirring', unit: 'rpm', dp: 0 },
  ] },
  { id: 'det', title: 'Fault detector', note: 'An anomaly is raised when a reading’s robust z score stays above the threshold for the hold time.', fields: [
    { key: 'det_threshold', label: 'Alarm above', unit: 'z', dp: 1 },
    { key: 'det_sustain_s', label: 'Held for', unit: 's', dp: 0 },
    { key: 'det_window', label: 'Baseline', unit: 'samples', dp: 0 },
    { key: 'det_warmup', label: 'Warm-up', unit: 'samples', dp: 0 },
  ] },
];
const SETTING_FIELDS = Object.fromEntries(SETTING_GROUPS.flatMap(g => g.fields.map(f => [f.key, { ...f, group: g.id }])));
const windowLabel = s => s < 60 ? s + ' s' : s / 60 + ' min';
const windowText = () => windowLabel(Math.round(CONFIG.WINDOW_MS / 1000));
const decimals = step => (String(step).split('.')[1] || '').length;

function buildSettings() {
  // Static labels only, so building with innerHTML is safe.
  $('set-groups').innerHTML = SETTING_GROUPS.map(g => `
    <section class="r-panel r-pad" aria-labelledby="set-h-${g.id}">
      <h2 class="r-h2" id="set-h-${g.id}">${g.title}<span class="r-saved" id="set-saved-${g.id}" hidden>Saved</span></h2>
      ${g.note ? `<p class="r-note">${g.note}</p>` : ''}
      ${g.fields.map(f => f.choices ? `
        <div class="r-srow"><span class="r-slabel">${f.label}</span>
          <div class="r-seg" role="group" aria-label="${f.label}">
            ${f.choices.map(c => `<button type="button" class="r-seg-b" data-set="${f.key}" data-val="${c}" aria-pressed="false">${windowLabel(c)}</button>`).join('')}
          </div></div>` : `
        <div class="r-srow"><label class="r-slabel" for="set-${f.key}">${f.label}</label>
          <div class="r-stepper">
            <button type="button" class="r-step" data-nudge-set="${f.key}" data-dir="-1" aria-label="Lower ${f.label.toLowerCase()}">${MINUS}</button>
            <input class="r-field" id="set-${f.key}" data-set-field="${f.key}" type="number" inputmode="decimal">
            <button type="button" class="r-step" data-nudge-set="${f.key}" data-dir="1" aria-label="Raise ${f.label.toLowerCase()}">${PLUS}</button>
            <span class="r-sunit">${f.unit}</span>
          </div></div>`).join('')}
    </section>`).join('');
}
function onSettings(data) {
  if (!data || typeof data.values !== 'object' || !data.values) return;
  const v = data.values;
  if (num(v.chart_window_s) !== null) CONFIG.WINDOW_MS = v.chart_window_s * 1000;
  for (const k of KEYS) {
    if (num(v['tol_' + k]) !== null) SPEC[k].tol = v['tol_' + k];
    if (num(v['step_' + k]) !== null) SPEC[k].maxStep = v['step_' + k];
    const range = data.ranges && data.ranges[k];
    if (Array.isArray(range) && num(range[0]) !== null && num(range[1]) !== null) {
      SPEC[k].min = range[0]; SPEC[k].max = range[1];
      $('in-' + k).min = range[0]; $('in-' + k).max = range[1];
      $('range-' + k).textContent = range[0] + '–' + range[1] + unitText(k);
    }
  }
  if (num(v.det_threshold) !== null) S.zThreshold = v.det_threshold;
  if (S.settingsPending) {
    S.savedGroup = S.settingsPending === 'reset' ? 'all' : (SETTING_FIELDS[S.settingsPending] || {}).group;
    S.savedAt = performance.now();
    S.settingsPending = null;
  }
  S.settings = data; S.settingsError = '';
  schedule();
}
function sendSettings(changes) {
  if (S.client?.readyState !== WebSocket.OPEN) { S.settingsError = 'Not connected to the local service; nothing was saved.'; schedule(); return; }
  S.client.send(JSON.stringify(changes === 'reset' ? { kind: 'settings', reset: true } : { kind: 'settings', values: changes }));
  S.settingsPending = changes === 'reset' ? 'reset' : Object.keys(changes)[0];
  S.settingsError = '';
  schedule();
}
function submitSetting(key, raw) {
  const st = S.settings, f = SETTING_FIELDS[key];
  if (!st || !f) return;
  const [lo, hi, step] = st.bounds[key];
  let v = Number(raw);
  if (String(raw).trim() === '' || !Number.isFinite(v) || v < lo || v > hi) {
    S.settingsError = `${f.label} must be ${lo}–${hi}${f.unit ? ' ' + f.unit.replace('± ', '') : ''}.`;
    $('set-' + key) && ($('set-' + key).value = '');
    schedule();
    return;
  }
  v = Number(v.toFixed(decimals(step)));
  if (v !== st.values[key]) sendSettings({ [key]: v });
}
function renderSettings() {
  const st = S.settings;
  $('set-err').hidden = !S.settingsError; $('set-err').textContent = S.settingsError;
  if (!st) return;
  for (const f of Object.values(SETTING_FIELDS)) {
    const v = st.values[f.key];
    if (f.choices) {
      document.querySelectorAll(`[data-set="${f.key}"]`).forEach(b => {
        const on = Number(b.dataset.val) === v;
        b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on));
      });
    } else {
      const el = $('set-' + f.key), [lo, hi, step] = st.bounds[f.key];
      el.min = lo; el.max = hi; el.step = step;
      if (document.activeElement !== el) el.value = num(v) === null ? '' : v.toFixed(f.dp);
    }
  }
  const fresh = performance.now() - S.savedAt < 2200;
  for (const g of SETTING_GROUPS) $('set-saved-' + g.id).hidden = !(fresh && (S.savedGroup === g.id || S.savedGroup === 'all'));
  $('set-updated').textContent = st.updated ? new Date(st.updated).toLocaleString('en-GB', { hour12: false, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'never (defaults)';
  $('set-reset').disabled = S.client?.readyState !== WebSocket.OPEN;
}

// ---------- calibration: compare a raw sensor signal with a reference, then work out new constants ----------
// Mean and spread of one value over the last few fresh samples.
function recentAverage(pick, n = 5) {
  const now = Date.now(), vals = [];
  for (let i = S.samples.length - 1; i >= 0 && vals.length < n; i--) {
    const s = S.samples[i];
    if (now - s.t > 8000) break;
    const v = num(pick(s));
    if (v !== null) vals.push(v);
  }
  if (!vals.length) return null;
  return { mean: vals.reduce((a, b) => a + b, 0) / vals.length, spread: Math.max(...vals) - Math.min(...vals), n: vals.length };
}
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const betaCelsius = (ohm, r0, beta, t0) => 1 / (1 / t0 + Math.log(ohm / r0) / beta) - 273.15;
// The Nano's reading for a thermistor resistance: beta model plus the sliding offset (heat_control.h).
function firmwareCelsius(ohm, cal) {
  const base = betaCelsius(ohm, cal.R0, cal.BETA, cal.T0_K), span = cal.BLEND_END_C - cal.BLEND_START_C;
  const fraction = span ? Math.min(1, Math.max(0, (base - cal.BLEND_START_C) / span)) : 1;
  return base + cal.OFFSET_LOW_C + fraction * (cal.OFFSET_HIGH_C - cal.OFFSET_LOW_C);
}
// Whether a reading has settled enough to record, as its own small chip beside the value.
const steadyHtml = (avg, k) => !avg || avg.n < 3 ? '' : avg.spread <= FLOOR[k] * 2 ? ' <span class="r-chip quiet">steady</span>' : ' <span class="r-chip warn">settling</span>';
const kvHtml = pairs => '<span class="r-kvs">' + pairs.map(([l, v]) => `<span class="r-kvg"><span class="r-kvl">${esc(l)}</span><span class="r-kvv">${esc(v)}</span></span>`).join('') + '</span>';

function tempResult() {
  const pts = S.calPoints.temp, cal = S.cal;
  if (!pts.length) return { note: 'Add a point to see the new numbers.' };
  if (!cal) return { note: 'The local service could not read calibration.h.' };
  let warn = '';
  if (pts.length >= 2) {
    const refs = pts.map(p => p.ref), ohms = pts.map(p => p.ohm), mr = mean(refs), mo = mean(ohms);
    const cov = refs.reduce((a, r, i) => a + (r - mr) * (ohms[i] - mo), 0);
    if (cov > 0) warn = ' Resistance rises with temperature here, which means the divider is the other way round: flip THERMISTOR_TO_GND, upload, and start again.';
  }
  const spread = Math.max(...pts.map(p => p.ref)) - Math.min(...pts.map(p => p.ref));
  if (pts.length >= 2 && spread >= 3 && !warn) {
    // Least squares on the beta model: 1/T = a + b ln R, so BETA = 1/b and R0 = exp((1/T0 - a) * BETA).
    const xs = pts.map(p => Math.log(p.ohm)), ys = pts.map(p => 1 / (p.ref + 273.15));
    const mx = mean(xs), my = mean(ys);
    const b = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    const beta = 1 / b, r0 = Math.exp((1 / cal.T0_K - (my - b * mx)) * beta);
    if (!(beta > 2000 && beta < 6000 && r0 > 100 && r0 < 1e6)) return { note: 'These points don’t fit a thermistor curve. Check the reference readings and the probe wiring.' };
    const worst = Math.max(...pts.map(p => Math.abs(betaCelsius(p.ohm, r0, beta, cal.T0_K) - p.ref)));
    return { lines: [`constexpr float R0 = ${r0.toFixed(0)}.0f;`, `constexpr float BETA = ${beta.toFixed(0)}.0f;`,
      'constexpr float OFFSET_LOW_C = 0.0f;', 'constexpr float OFFSET_HIGH_C = 0.0f;'],
      note: `Refitted from ${pts.length} points; the largest remaining error is ${worst.toFixed(2)} °C. The offsets go to zero because the fit absorbs them.` };
  }
  // Shift both offsets by the same amount, so the slide between them (FinalPIControl.txt) survives.
  const shift = mean(pts.map(p => p.ref - firmwareCelsius(p.ohm, cal)));
  const fix = v => (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);
  return { lines: [`constexpr float OFFSET_LOW_C = ${fix(cal.OFFSET_LOW_C + shift)}f;`, `constexpr float OFFSET_HIGH_C = ${fix(cal.OFFSET_HIGH_C + shift)}f;`],
    note: `The dashboard reads ${Math.abs(shift).toFixed(2)} °C ${shift >= 0 ? 'low' : 'high'}, so both offsets move by that much. ` +
      (pts.length === 1 ? 'Add points at least 3 °C apart to refit R0 and BETA as well.' : 'The points are less than 3 °C apart, so only the offset is corrected.') + warn };
}
function phResult() {
  const cal = S.cal, got = S.calPh, buffers = [4, 7, 10];
  const recorded = buffers.filter(b => got[b]);
  if (!recorded.length) return { note: 'Record at least one buffer to see the new numbers.' };
  if (!cal) return { note: 'The local service could not read calibration.h.' };
  const mv = b => got[b] ? got[b].mv : cal['PH_MV' + b];
  const lines = buffers.map(b => `constexpr float PH_MV${b} = ${mv(b).toFixed(1)}f;` + (got[b] ? '' : '  // unchanged'));
  const rising = mv(7) > mv(4) && mv(10) > mv(7), falling = mv(7) < mv(4) && mv(10) < mv(7);
  if (!rising && !falling) return { lines, note: 'The voltages are out of order: pH 4, 7 and 10 should rise or fall steadily. Check each buffer and record it again.' };
  if (Math.min(Math.abs(mv(7) - mv(4)), Math.abs(mv(10) - mv(7))) < 30) return { lines, note: 'Two buffers read almost the same voltage. Check the probe was in the right buffer.' };
  return { lines, note: recorded.length < 3 ? 'Buffers you haven’t recorded keep their current value. Record all three for the best result.' : 'All three buffers recorded.' };
}
function rpmResult() {
  const pts = S.calPoints.rpm, cal = S.cal;
  if (!pts.length) return { note: 'Add a point to see the new pulses-per-turn value.' };
  if (!cal) return { note: 'The local service could not read calibration.h.' };
  const ratio = mean(pts.map(p => p.reads / p.ref));
  return { lines: [`constexpr float STIR_PPR = ${(cal.STIR_PPR * ratio).toFixed(1)}f;`],
    note: `On average the dashboard reads ${Math.abs((ratio - 1) * 100).toFixed(1)}% ${ratio >= 1 ? 'high' : 'low'}.` };
}
function addCalPoint(which) {
  const input = $('cal-' + which + '-in'), raw = input.value, ref = Number(raw);
  S.calErr[which] = '';
  const [lo, hi, unit] = which === 'temp' ? [0, 80, '°C'] : [10, 5000, 'rpm'];
  if (raw.trim() === '' || !Number.isFinite(ref) || ref < lo || ref > hi) S.calErr[which] = `Enter the reference reading in ${unit}.`;
  else if (isStale()) S.calErr[which] = 'No fresh reading from the Nano.';
  else if (which === 'temp') {
    const ohm = recentAverage(s => s.diag && s.diag.temp_ohm), reads = recentAverage(s => s.v.temp);
    if (!ohm) S.calErr.temp = 'The Nano isn’t reporting thermistor ohms yet. Upload the current firmware.';
    else { S.calPoints.temp.push({ ref, ohm: ohm.mean, reads: reads ? reads.mean : null }); input.value = ''; S.calV++; }
  } else {
    const reads = recentAverage(s => s.v.rpm);
    if (!reads || reads.mean < 50) S.calErr.rpm = 'Start the stirrer and let it settle first.';
    else { S.calPoints.rpm.push({ ref, reads: reads.mean }); input.value = ''; S.calV++; }
  }
  schedule();
}
function recordPh(buffer) {
  S.calErr.ph = '';
  const mv = recentAverage(s => s.diag && s.diag.ph_mv);
  if (isStale() || !mv) S.calErr.ph = 'No probe voltage from the Nano right now.';
  else { S.calPh[buffer] = { mv: mv.mean, spread: mv.spread }; S.calV++; }
  schedule();
}
const DEL = '<svg class="r-ico" viewBox="0 0 24 24" aria-hidden="true" style="width: 14px; height: 14px"><path d="M6 6l12 12M18 6L6 18"></path></svg>';
let calShownV = -1;
function renderCal() {
  const r = S.latest, stale = isStale(), d = !stale && S.samples.length ? S.samples[S.samples.length - 1].diag : null;
  const n0 = v => num(v) === null ? '--' : Math.round(v).toLocaleString('en-GB');
  $('cal-temp-mv').textContent = d && num(d.temp_mv) !== null ? n0(d.temp_mv) + ' mV' : '--';
  $('cal-temp-ohm').textContent = d && num(d.temp_ohm) !== null ? n0(d.temp_ohm) + ' Ω' : '--';
  const setHtml = (id, html) => { if ($(id).innerHTML !== html) $(id).innerHTML = html; };
  setHtml('cal-temp-read', !r || stale || r.temp === null ? '--' : r.temp.toFixed(2) + ' °C' + steadyHtml(recentAverage(s => s.v.temp), 'temp'));
  $('cal-ph-mv').textContent = d && num(d.ph_mv) !== null ? n0(d.ph_mv) + ' mV' : '--';
  setHtml('cal-ph-read', !r || stale || r.ph === null ? '--' : r.ph.toFixed(2) + steadyHtml(recentAverage(s => s.v.ph), 'ph'));
  setHtml('cal-rpm-read', !r || stale || r.rpm === null ? '--' : Math.round(r.rpm) + ' rpm' + steadyHtml(recentAverage(s => s.v.rpm), 'rpm'));
  $('cal-rpm-ppr').textContent = S.cal ? String(S.cal.STIR_PPR) : '--';
  if (calShownV !== S.calV) {
    calShownV = S.calV;
    $('cal-temp-points').innerHTML = S.calPoints.temp.map((p, i) => `<li>${kvHtml([['Thermometer', p.ref.toFixed(1) + ' °C'], ['Read', p.reads === null ? '--' : p.reads.toFixed(2) + ' °C'], ['Thermistor', n0(p.ohm) + ' Ω']])}<button type="button" class="r-x" data-cal-del="temp:${i}" aria-label="Remove point">${DEL}</button></li>`).join('');
    $('cal-ph-points').innerHTML = [4, 7, 10].filter(b => S.calPh[b]).map(b => `<li>${kvHtml([['Buffer', 'pH ' + b], ['Probe', n0(S.calPh[b].mv) + ' mV']])}<button type="button" class="r-x" data-cal-del="ph:${b}" aria-label="Remove pH ${b}">${DEL}</button></li>`).join('');
    $('cal-rpm-points').innerHTML = S.calPoints.rpm.map((p, i) => `<li>${kvHtml([['Measured', Math.round(p.ref) + ' rpm'], ['Read', Math.round(p.reads) + ' rpm']])}<button type="button" class="r-x" data-cal-del="rpm:${i}" aria-label="Remove point">${DEL}</button></li>`).join('');
  }
  for (const [which, result] of [['temp', tempResult()], ['ph', phResult()], ['rpm', rpmResult()]]) {
    const code = $('cal-' + which + '-code'), text = result.lines ? result.lines.join('\n') : '';
    if (code.textContent !== text) code.textContent = text;
    code.hidden = !text; document.querySelector(`[data-copy="${which}"]`).hidden = !text;
    $('cal-' + which + '-note').textContent = result.note || '';
    $('cal-' + which + '-err').hidden = !S.calErr[which]; $('cal-' + which + '-err').textContent = S.calErr[which] || '';
  }
}
async function copyCal(which) {
  const code = $('cal-' + which + '-code');
  try {
    await navigator.clipboard.writeText(code.textContent);
    showToast('ok', 'Lines copied', 'Paste them over the matching lines in calibration.h');
  } catch (_) {
    const range = document.createRange(); range.selectNodeContents(code);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    showToast('ok', 'Lines selected', 'Press Ctrl+C to copy them');
  }
}
function wireSettingsAndCal() {
  $('set-groups').addEventListener('change', e => { if (e.target.dataset.setField) submitSetting(e.target.dataset.setField, e.target.value); });
  $('set-groups').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || !S.settings) return;
    if (b.dataset.set) submitSetting(b.dataset.set, b.dataset.val);
    else if (b.dataset.nudgeSet) {
      const key = b.dataset.nudgeSet, [lo, hi, step] = S.settings.bounds[key];
      submitSetting(key, Math.min(hi, Math.max(lo, S.settings.values[key] + Number(b.dataset.dir) * step)));
    }
  });
  $('set-reset').addEventListener('click', () => sendSettings('reset'));
  $('cal-temp-form').addEventListener('submit', e => { e.preventDefault(); addCalPoint('temp'); });
  $('cal-rpm-form').addEventListener('submit', e => { e.preventDefault(); addCalPoint('rpm'); });
  $('view-cal').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.calPh) recordPh(Number(b.dataset.calPh));
    else if (b.dataset.copy) copyCal(b.dataset.copy);
    else if (b.dataset.calDel) {
      const [which, at] = b.dataset.calDel.split(':');
      if (which === 'ph') delete S.calPh[at]; else S.calPoints[which].splice(Number(at), 1);
      S.calV++; schedule();
    }
  });
}

document.addEventListener('DOMContentLoaded', start);
