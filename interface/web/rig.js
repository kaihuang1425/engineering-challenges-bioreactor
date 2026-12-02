/* Simulated rig that runs inside the browser, for the hosted demo (a copy of this page on a website, or opened
   straight from the folder). There is no laptop service or board there, so this file stands in for both: it speaks
   the same messages as interface/mqtt_bridge.py and copies its simulator (interface/simulator.py) and advisory fault
   detector (interface/fault_detector.py). When the page comes from `python main.py`, app.js uses the real WebSocket
   instead and this file does nothing. Nothing here can reach real hardware. */
'use strict';
(function () {
  const UINT32 = 0xffffffff;
  const RANGES = { temp: [25, 32.5], ph: [3, 7], rpm: [500, 1500] };
  const ROOT = 'group31/bioreactor';
  const TOPICS = Object.fromEntries(['telemetry', 'setpoints/set', 'command', 'ack', 'status', 'alerts'].map(t => [t, ROOT + '/' + t]));
  const round = (v, dp) => Math.round(v * Math.pow(10, dp)) / Math.pow(10, dp);
  const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
  const now = () => performance.now() / 1000;

  // ---------- calibration: the numbers in firmware/bioreactor_main/calibration.h ----------
  const CAL = {
    THERMISTOR_TO_GND: true, DIVIDER_SUPPLY_MV: 3300, R_SERIES: 10000, R0: 9796, BETA: 3788, T0_K: 298.15,
    OFFSET_LOW_C: 0, OFFSET_HIGH_C: -0.75, BLEND_START_C: 27.5, BLEND_END_C: 29.5, ADC_VALID_MIN_MV: 50, ADC_VALID_MAX_MV: 3000,
    PH_MV4: 1600, PH_MV7: 1925, PH_MV10: 2238, PH_MV_MIN: 150, PH_MV_MAX: 3000, STIR_PPR: 72,
  };
  function celsiusFromOhms(ohms) {
    const base = 1 / (1 / CAL.T0_K + Math.log(ohms / CAL.R0) / CAL.BETA) - 273.15, span = CAL.BLEND_END_C - CAL.BLEND_START_C;
    const fraction = span ? clampN((base - CAL.BLEND_START_C) / span, 0, 1) : 1;
    return base + CAL.OFFSET_LOW_C + fraction * (CAL.OFFSET_HIGH_C - CAL.OFFSET_LOW_C);
  }
  function ohmsForCelsius(celsius) {
    const ohms = base => CAL.R0 * Math.exp(CAL.BETA * (1 / (base + 273.15) - 1 / CAL.T0_K));
    let lo = celsius - 5, hi = celsius + 5;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (celsiusFromOhms(ohms(mid)) < celsius) lo = mid; else hi = mid; }
    return ohms((lo + hi) / 2);
  }
  const dividerMv = ohms => CAL.DIVIDER_SUPPLY_MV * (CAL.THERMISTOR_TO_GND ? ohms : CAL.R_SERIES) / (CAL.R_SERIES + ohms);
  const phMv = ph => ph >= 7 ? CAL.PH_MV7 + (ph - 7) * (CAL.PH_MV10 - CAL.PH_MV7) / 3 : CAL.PH_MV7 + (ph - 7) * (CAL.PH_MV7 - CAL.PH_MV4) / 3;

  // ---------- the simulated Nano and plant (interface/simulator.py) ----------
  const GROUP = { heat: 'heating', ph: 'ph', stir: 'stirring' };
  const SENSOR = { heat: 'temp', ph: 'ph', stir: 'rpm' };
  const C = {
    HEAT_CUTOFF: 33.5, HEAT_RESET_BELOW: 32.5, HEAT_KP: 0.22, HEAT_KI: 0.0008, HEAT_UNWIND: 3, HEAT_BAND: 1.2,
    HEAT_INTEGRAL_MAX: 0.12, HEAT_MAX_DUTY: 0.6, SPIKE_C: 2, PH_SETTLE_S: 15, PH_PULSE_S: 0.5, PH_MIX_S: 10, PH_DOSE_LIMIT_MS: 60000,
    STIR_FF_INTERCEPT: 21.5, STIR_FF_SLOPE: 0.1, STIR_KP: 0.035, STIR_KI: 0.12, STIR_MAX_INTEGRAL: 120, STIR_MIN_RUN_PWM: 32,
    STIR_RPM_PER_DUTY: 1600,
  };
  class Plant {
    constructor() {
      this.started = this.previous = now();
      this.bootId = 'b' + Math.floor(Math.random() * 0xfffffff).toString(16).padStart(7, '0');
      this.seq = 0;
      this.sp = { temp: 30, ph: 5, rpm: 800 };
      this.values = { temp: 28.5, ph: 5.3, rpm: 0 };
      this.run = { heat: false, ph: false, stir: false };
      this.motor = this.stirIntegral = this.heater = this.heatIntegral = 0;
      this.acid = this.base = 0; this.acidF = this.baseF = 0;
      this.phNextAt = this.phOffAt = this.started; this.phWasMixing = false; this.phBadSince = null;
      this.faults = { heating: new Set(), ph: new Set(), stirring: new Set(), system: new Set() };
      this.cache = new Map(); this.invalidSensor = null; this.tempSpike = false; this.pause = false;
    }
    get acidMs() { return Math.round(this.acidF) >>> 0; }
    get baseMs() { return Math.round(this.baseF) >>> 0; }
    uptime() { return Math.floor((now() - this.started) * 1000) >>> 0; }
    rawTemp() { return this.values.temp + (this.tempSpike ? C.SPIKE_C : 0); }
    valid(s) { return s !== this.invalidSensor && Number.isFinite(this.values[s]); }
    mixing() { return this.run.stir && this.valid('rpm') && !this.faults.stirring.size && this.values.rpm > 1; }
    setSpike(on) { this.advance(); this.tempSpike = on; this.updateOutputs(this.previous); }
    setInvalid(sensor) { this.advance(); this.invalidSensor = sensor; this.updateOutputs(this.previous); }
    trip(target, code) {
      this.faults[GROUP[target]].add(code); this.run[target] = false;
      if (target === 'heat') this.heater = this.heatIntegral = 0;
      else if (target === 'ph') { this.acid = this.base = 0; this.phWasMixing = false; }
    }
    updateOutputs(t) {
      // Fault checks still run while subsystems are idle.
      if (!this.valid('temp')) this.trip('heat', 'sensor_invalid');
      else if (this.rawTemp() >= C.HEAT_CUTOFF) this.trip('heat', 'over_temperature');
      if (!this.valid('ph')) {
        this.acid = this.base = 0;
        if (this.phBadSince === null) this.phBadSince = t;
        if (t - this.phBadSince >= 3 - 1e-8) this.trip('ph', 'sensor_invalid');
      } else this.phBadSince = null;
      if (this.acidMs >= C.PH_DOSE_LIMIT_MS || this.baseMs >= C.PH_DOSE_LIMIT_MS) this.trip('ph', 'dose_limit');
      if (!this.run.heat || this.faults.heating.size || !this.valid('temp')) this.heater = 0;
      else this.heater = Math.min(C.HEAT_MAX_DUTY, Math.max(0, C.HEAT_KP * (this.sp.temp - this.rawTemp()) + this.heatIntegral));
      const mixing = this.mixing();
      if (this.run.ph && mixing) {
        if (!this.phWasMixing) this.phNextAt = Math.max(this.phNextAt, t + C.PH_SETTLE_S);
        this.phWasMixing = true;
      } else this.phWasMixing = false;
      if ((this.acid || this.base) && t >= this.phOffAt - 1e-8) this.acid = this.base = 0;
      if (!(this.run.ph && mixing && this.valid('ph')) || this.faults.ph.size) { this.acid = this.base = 0; return; }
      if (this.acid || this.base || t < this.phNextAt - 1e-8) return;
      this.acid = this.values.ph > this.sp.ph + 0.1 ? 1 : 0;
      this.base = this.values.ph < this.sp.ph - 0.1 ? 1 : 0;
      if (this.acid || this.base) {
        const used = this.acid ? this.acidMs : this.baseMs;
        this.phOffAt = t + Math.min(C.PH_PULSE_S, (C.PH_DOSE_LIMIT_MS - used) / 1000);
        this.phNextAt = this.phOffAt + C.PH_MIX_S;
      }
    }
    // Feedforward plus PI on measured RPM, as in firmware stirControl().
    stirControl(dt) {
      if (!this.run.stir || this.faults.stirring.size) { this.motor = 0; return; }
      const target = this.sp.rpm, error = target - this.values.rpm;
      const ff = Math.min(255, C.STIR_FF_INTERCEPT + C.STIR_FF_SLOPE * target), p = C.STIR_KP * error;
      const tentative = ff + p + this.stirIntegral;
      if (!((tentative >= 255 && error > 0) || (tentative <= C.STIR_MIN_RUN_PWM && error < 0)))
        this.stirIntegral = clampN(this.stirIntegral + C.STIR_KI * error * dt, -C.STIR_MAX_INTEGRAL, C.STIR_MAX_INTEGRAL);
      this.motor = Math.max(C.STIR_MIN_RUN_PWM, Math.min(255, Math.round(ff + p + this.stirIntegral))) / 255;
    }
    // Evolve in small steps, including time that passed with telemetry paused.
    advance() {
      const t = now();
      this.updateOutputs(this.previous);
      while (t - this.previous > 1e-8) {
        const dt = Math.min(0.05, t - this.previous);
        this.stirControl(dt);
        this.values.temp += (this.heater * 0.12 - (this.values.temp - 25) * 0.003) * dt;
        this.values.rpm += (this.motor * C.STIR_RPM_PER_DUTY - this.values.rpm) * (1 - Math.exp(-dt / 1.5));
        this.values.ph += (this.base - this.acid) * 0.005 * dt;
        this.acidF += this.acid * dt * 1000; this.baseF += this.base * dt * 1000;
        if (this.run.heat && !this.faults.heating.size) {
          const error = this.sp.temp - this.rawTemp();
          if (Math.abs(error) <= C.HEAT_BAND) {
            const gain = error >= 0 ? C.HEAT_KI : C.HEAT_KI * C.HEAT_UNWIND;
            this.heatIntegral = clampN(this.heatIntegral + gain * error * dt, 0, C.HEAT_INTEGRAL_MAX);
          } else if (error < -C.HEAT_BAND) this.heatIntegral = 0;
        }
        this.previous += dt;
        this.updateOutputs(this.previous);
      }
    }
    sample() {
      this.advance();
      this.seq = (this.seq + 1) >>> 0;
      const valid = { temp: this.valid('temp'), ph: this.valid('ph'), rpm: this.valid('rpm') };
      const read = { temp: round(this.rawTemp(), 3), ph: round(this.values.ph, 3), rpm: round(this.values.rpm, 3) };
      for (const k of Object.keys(valid)) if (!valid[k]) read[k] = null;
      const diag = { raw_temp: null, temp_mv: null, temp_ohm: null, ph_mv: null, stir_integral_pwm: round(this.stirIntegral, 3) };
      if (valid.temp) { const ohms = ohmsForCelsius(this.rawTemp()); Object.assign(diag, { raw_temp: round(this.rawTemp(), 3), temp_ohm: round(ohms, 1), temp_mv: round(dividerMv(ohms), 1) }); }
      if (valid.ph) diag.ph_mv = round(phMv(this.values.ph), 1);
      const faults = {};
      for (const [k, v] of Object.entries(this.faults)) faults[k] = [...v].sort();
      return {
        v: 1, type: 'telemetry', device_id: 'group31-nano', boot_id: this.bootId, seq: this.seq, uptime_ms: this.uptime(),
        ...read, valid, sp_temp: this.sp.temp, sp_ph: this.sp.ph, sp_rpm: this.sp.rpm,
        heater: round(this.heater, 4), motor: round(this.run.stir && !this.faults.stirring.size ? this.motor : 0, 4),
        acid: this.acid, base: this.base, acid_ms: this.acidMs, base_ms: this.baseMs,
        run: { ...this.run }, mixing: this.mixing(), stir_mode: 'pi', simulation: true,
        configured: { heat: true, ph: true, stir: true }, faults, diagnostics: diag,
      };
    }
    canStart(target) {
      return !this.faults[GROUP[target]].size && this.valid(SENSOR[target]) && (target !== 'heat' || this.rawTemp() < C.HEAT_CUTOFF) &&
        (target !== 'ph' || Math.max(this.acidMs, this.baseMs) < C.PH_DOSE_LIMIT_MS);
    }
    canReset(target) {
      return !this.run[target] && this.valid(SENSOR[target]) &&
        (target !== 'heat' || !this.faults.heating.has('over_temperature') || this.rawTemp() < C.HEAT_RESET_BELOW) &&
        (target !== 'ph' || Math.max(this.acidMs, this.baseMs) < C.PH_DOSE_LIMIT_MS);
    }
    apply(command) {
      this.advance();
      let ok = true, code = 'applied', message = 'Applied by simulated Nano';
      try {
        if (command.boot_id !== this.bootId) throw new Error('Controller boot changed');
        if (this.cache.has(command.id)) throw new Error('Duplicate command ID with changed body');
        const remaining = (command.expires_uptime_ms - this.uptime()) >>> 0;
        if (!(remaining > 0 && remaining <= 10000)) throw new Error('Command expired');
        const action = command.action, targets = (command.target || 'all') === 'all' ? ['heat', 'ph', 'stir'] : [command.target];
        if (action === 'setpoints') Object.assign(this.sp, command.values);
        else if (action === 'start') {
          if (!targets.every(t => this.canStart(t))) throw new Error('Target has invalid inputs or a latched fault; restore, idle and reset first');
          for (const t of targets) {
            if (this.run[t]) continue;
            this.run[t] = true;
            if (t === 'ph') { this.phNextAt = this.previous + C.PH_SETTLE_S; this.phWasMixing = false; }
            else if (t === 'heat') this.heatIntegral = 0;
            else this.stirIntegral = 0;
          }
        } else if (action === 'idle') {
          for (const t of targets) {
            this.run[t] = false;
            if (t === 'heat') this.heatIntegral = 0;
            if (t === 'ph') this.phWasMixing = false;
            if (t === 'stir') { this.stirIntegral = 0; this.motor = 0; }
          }
        } else if (action === 'reset_faults') {
          if (!targets.every(t => this.canReset(t))) throw new Error('Idle each target and resolve its underlying fault before resetting');
          for (const t of targets) this.faults[GROUP[t]].clear();
        }
        this.updateOutputs(this.previous);
      } catch (e) { ok = false; code = 'rejected'; message = e.message; }
      this.cache.set(command.id, true);
      if (this.cache.size > 16) this.cache.delete(this.cache.keys().next().value);
      return {
        v: 1, type: 'ack', source: 'nano', device_id: 'group31-nano', boot_id: this.bootId, id: command.id, ok, code, message,
        uptime_ms: this.uptime(), applied: { sp_temp: this.sp.temp, sp_ph: this.sp.ph, sp_rpm: this.sp.rpm, motor: round(this.motor, 4) },
      };
    }
  }

  // ---------- the advisory fault detector (interface/fault_detector.py) ----------
  const KEYS = ['temp', 'ph', 'rpm'];
  const NAMES = { temp: 'temperature', ph: 'pH', rpm: 'stirring' };
  const NOISE_FLOOR = { temp: 0.10, ph: 0.02, rpm: 5.0 };
  const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const pyNum = v => Number.isInteger(v) ? v.toFixed(1) : String(v); // how Python prints a float such as 3.5 or 4.0
  class Detector {
    constructor() {
      this.window = 30; this.warmup = 10; this.threshold = 3.5; this.sustain = 3;
      this.baselines = { temp: [], ph: [], rpm: [] }; this.since = {}; this.active = new Map(); this.signature = {};
      this.boot = null; this.lastPacketAt = null; this.started = now(); this.assessment = {};
    }
    configure(v) {
      this.threshold = v.det_threshold; this.sustain = v.det_sustain_s; this.warmup = v.det_warmup;
      if (v.det_window !== this.window) { this.window = v.det_window; for (const k of KEYS) this.baselines[k] = this.baselines[k].slice(-this.window); }
    }
    transition(code, active, subsystem, message) {
      if (active === this.active.has(code)) return [];
      if (active) this.active.set(code, subsystem); else this.active.delete(code);
      return [{ v: 1, type: 'alert', time: new Date().toISOString(), source: 'pc_detector', subsystem, code,
        level: active ? 'alarm' : 'recovery', active, message: active ? message : 'Recovered: ' + message }];
    }
    consume(data) {
      const t = now();
      let alerts = [];
      this.assessment = {};
      if (this.boot !== data.boot_id) {
        for (const [code, sub] of [...this.active]) alerts = alerts.concat(this.transition(code, false, sub, 'Previous boot observation ended; assessing new boot'));
        this.boot = data.boot_id; this.baselines = { temp: [], ph: [], rpm: [] }; this.signature = {}; this.since = {};
      }
      if (this.lastPacketAt !== null && t - this.lastPacketAt >= 5) {
        // An unobserved interval isn't evidence of a sustained anomaly; healthy channels relearn after a gap.
        this.since = {};
        for (const k of KEYS) if (!this.active.has('anomaly:' + k)) this.baselines[k] = [];
      }
      this.lastPacketAt = t;
      alerts = alerts.concat(this.transition('telemetry_stale', false, 'communications', 'Fresh telemetry received'));
      const hardware = new Set();
      for (const [sub, codes] of Object.entries(data.faults)) for (const f of codes) {
        const code = 'hardware:' + sub + ':' + f;
        hardware.add(code);
        alerts = alerts.concat(this.transition(code, true, sub, 'Nano reports ' + f));
      }
      for (const [code, sub] of [...this.active]) if (code.startsWith('hardware:') && !hardware.has(code)) alerts = alerts.concat(this.transition(code, false, sub, 'Nano fault cleared'));
      for (const k of KEYS) {
        const sub = NAMES[k], runKey = { temp: 'heat', ph: 'ph', rpm: 'stir' }[k];
        alerts = alerts.concat(this.transition('invalid:' + k, !data.valid[k], sub, 'Sensor reading invalid'));
        const sig = JSON.stringify([data['sp_' + k], data.run[runKey], k === 'rpm' ? data.stir_mode : '']);
        if (this.signature[k] !== sig) {
          this.baselines[k] = []; delete this.since[k]; this.signature[k] = sig;
          alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, 'Operating target changed; rebuilding baseline'));
        }
        if (!data.valid[k]) {
          delete this.since[k]; this.baselines[k] = [];
          alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, 'Statistical assessment suspended while sensor invalid'));
          this.assessment[k] = { state: 'invalid', score: null };
          continue;
        }
        const value = data[k] - (data['sp_' + k] || 0), base = this.baselines[k];
        if (base.length < this.warmup) { base.push(value); if (base.length > this.window) base.shift(); this.assessment[k] = { state: 'learning', score: null }; continue; }
        const centre = median(base), mad = median(base.map(v => Math.abs(v - centre)));
        const score = Math.abs(value - centre) / Math.max(1.4826 * mad, NOISE_FLOOR[k]);
        let state;
        if (score > this.threshold) {
          if (!(k in this.since)) this.since[k] = t;
          if (t - this.since[k] >= this.sustain)
            alerts = alerts.concat(this.transition('anomaly:' + k, true, sub, `Robust residual z=${score.toFixed(1)} exceeds ${pyNum(this.threshold)} for ${this.sustain} s`));
          state = this.active.has('anomaly:' + k) ? 'alarm' : 'suspect';
        } else {
          delete this.since[k];
          base.push(value); if (base.length > this.window) base.shift();
          alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, 'Measurement returned to baseline'));
          state = 'ok';
        }
        this.assessment[k] = { state, score: round(score, 2) };
      }
      return alerts;
    }
    tick() {
      const t = now(), stale = t - (this.lastPacketAt === null ? this.started : this.lastPacketAt) >= 5;
      if (stale) this.since = {};
      return this.transition('telemetry_stale', stale, 'communications', 'No fresh controller telemetry for 5 s');
    }
  }

  // ---------- settings for this tab (interface/settings.py) ----------
  const FIELDS = {
    chart_window_s: [60, 30, 600, 30], tol_temp: [0.5, 0.1, 2.0, 0.1], tol_ph: [0.1, 0.02, 0.5, 0.01], tol_rpm: [20, 5, 200, 5],
    step_temp: [3.0, 0.5, 7.5, 0.5], step_ph: [1.0, 0.2, 4.0, 0.1], step_rpm: [300, 50, 1000, 50],
    det_threshold: [3.5, 2.0, 8.0, 0.5], det_sustain_s: [3, 1, 15, 1], det_window: [30, 10, 120, 5], det_warmup: [10, 5, 30, 1],
  };
  const INTEGER = new Set(['chart_window_s', 'tol_rpm', 'step_rpm', 'det_sustain_s', 'det_window', 'det_warmup']);
  const defaults = () => Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f[0]]));

  // ---------- the stand-in for the WebSocket to the laptop service ----------
  class BrowserRig {
    constructor() {
      this.readyState = 0; // CONNECTING, as a WebSocket starts
      this.plant = new Plant(); this.detector = new Detector();
      this.settings = defaults(); this.updated = null;
      this.pending = new Map(); this.lastSample = null; this.n = 0;
      setTimeout(() => {
        this.readyState = 1; // OPEN
        if (this.onopen) this.onopen({});
        this.emit(this.status());
        this.emit(this.settingsMessage());
        this.emit({ kind: 'calibration', values: { ...CAL }, file: 'calibration.h (built into this demo)' });
        this.timer = setInterval(() => this.tick(), 250);
      }, 60);
    }
    emit(event) { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(event) }); }
    fresh(seconds) { return this.lastSample !== null && now() - this.lastSample < seconds; }
    status() {
      return { kind: 'status', mode: 'demo', hosted: true, broker_connected: true, gateway: 'online', controller_fresh: this.fresh(5),
        broker: { host: 'engf0001.cs.ucl.ac.uk', port: 1883 }, topic_root: ROOT, mqtt: { state: 'off', detail: '' },
        age_s: this.lastSample === null ? null : now() - this.lastSample, commands_available: this.fresh(2),
        detector: 'running (advisory)', error: null, rejected_packets: 0, topics: TOPICS };
    }
    settingsMessage() {
      return { kind: 'settings', values: { ...this.settings }, updated: this.updated, defaults: defaults(),
        bounds: Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.slice(1)])), ranges: RANGES };
    }
    alerts(list) { for (const a of list) this.emit({ kind: 'mqtt', topic: TOPICS.alerts, text: JSON.stringify(a) }); }
    tick() {
      const t = now();
      if (this.lastSample === null || t - (this.lastTick || 0) >= 1) {
        this.lastTick = t;
        if (!this.plant.pause) {
          const data = this.plant.sample();
          this.lastSample = t;
          this.emit({ kind: 'mqtt', topic: TOPICS.telemetry, text: JSON.stringify(data) });
          this.alerts(this.detector.consume(data));
          this.emit({ kind: 'detector', boot_id: data.boot_id, seq: data.seq, channels: this.detector.assessment });
        }
      }
      this.alerts(this.detector.tick());
      // A command the simulated Nano has not answered in 6 s is marked unconfirmed, as the laptop service does.
      for (const [id, p] of this.pending) if (t - p.at > 6) { this.pending.delete(id); this.emit({ kind: 'command', id, state: 'unconfirmed', code: 'timeout', message: 'No Nano acknowledgement in time', command: p.command }); }
      this.emit(this.status());
    }
    send(text) {
      let request;
      try { request = JSON.parse(text); } catch (_) { return; }
      try {
        if (request.kind === 'demo') this.demo(request.action);
        else if (request.kind === 'settings') this.changeSettings(request);
        else if (request.kind === 'command') this.command(request.command);
        else if (request.kind === 'source') throw new Error('This online copy cannot reach the real rig. Run py main.py on the laptop at the rig.');
        else throw new Error('Expected a semantic command');
      } catch (e) { this.emit({ kind: 'error', message: e.message }); }
    }
    demo(action) {
      const p = this.plant;
      if (action === 'spike') p.setSpike(!p.tempSpike);
      else if (action === 'invalid') p.setInvalid(p.invalidSensor ? null : 'ph');
      else if (action === 'pause') p.pause = !p.pause;
      else throw new Error('Unknown demo action');
      this.emit({ kind: 'demo_state', spike: p.tempSpike, invalid: p.invalidSensor, paused: p.pause });
    }
    changeSettings(request) {
      if (request.reset === true) this.settings = defaults();
      else {
        const merged = { ...this.settings };
        for (const [k, v] of Object.entries(request.values || {})) {
          const f = FIELDS[k];
          if (!f) throw new Error('Unknown setting: ' + k);
          if (typeof v !== 'number' || !Number.isFinite(v) || v < f[1] || v > f[2]) throw new Error(`${k} must be ${f[1]}..${f[2]}`);
          if (INTEGER.has(k) && v !== Math.round(v)) throw new Error(k + ' must be a whole number');
          merged[k] = v;
        }
        if (merged.det_warmup > merged.det_window) throw new Error('Detector warm-up cannot be longer than its baseline window');
        this.settings = merged;
      }
      this.updated = new Date().toISOString();
      this.detector.configure(this.settings);
      this.emit(this.settingsMessage());
    }
    command(semantic) {
      if (!semantic || typeof semantic !== 'object') throw new Error('Expected a semantic command');
      const action = semantic.action;
      if (!['setpoints', 'start', 'idle', 'reset_faults', 'stir_pwm'].includes(action)) throw new Error('Unknown action');
      if (action === 'setpoints') {
        const values = semantic.values || {};
        if (!Object.keys(values).length) throw new Error('Missing values');
        for (const [k, v] of Object.entries(values)) if (!RANGES[k] || typeof v !== 'number' || v < RANGES[k][0] || v > RANGES[k][1]) throw new Error('Invalid setpoint: ' + k);
      } else if (action === 'stir_pwm') throw new Error('Manual PWM unavailable in PI mode');
      else if (!['all', 'heat', 'ph', 'stir'].includes(semantic.target || 'all')) throw new Error('Invalid target or values');
      if (!this.fresh(2)) throw new Error('Fresh controller telemetry is required.');
      this.n += 1;
      const command = { v: 1, type: 'command', id: 'web-' + Date.now().toString(36) + '-' + this.n, boot_id: this.plant.bootId,
        expires_uptime_ms: (this.plant.uptime() + 5000) >>> 0, ...semantic };
      this.pending.set(command.id, { command, at: now() });
      this.emit({ kind: 'command', state: 'pending', command, id: command.id });
      // The round trip to the Nano takes a moment; the dashboard shows it waiting meanwhile.
      setTimeout(() => {
        if (!this.pending.has(command.id)) return;
        this.pending.delete(command.id);
        const ack = this.plant.apply(command);
        this.emit({ kind: 'command', id: command.id, state: ack.ok ? 'applied' : 'rejected', code: ack.code, message: ack.message, command, ack });
      }, 450);
    }
    close() { clearInterval(this.timer); this.readyState = 3; }
  }
  window.BrowserRig = BrowserRig;
})();
