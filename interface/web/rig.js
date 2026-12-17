/* What lets this page work without the laptop service: on a website, or opened straight from the folder. It speaks
   the same messages as interface/mqtt_bridge.py, so app.js cannot tell the difference, and does one of two things:
   - a simulated rig: copies of interface/simulator.py and the fault detector (interface/fault_detector.py);
   - the real rig: connects this page itself to an MQTT broker that accepts WebSocket connections, reads the Nano's
     telemetry and sends commands, with the laptop service's checks (a command counts only when the Nano answers).
   When the page comes from `python main.py`, app.js uses the laptop service instead and this file does nothing. */
'use strict';
(function () {
  const UINT32 = 0xffffffff;
  const RANGES = { temp: [25, 35], ph: [3, 7], rpm: [500, 1500] };
  const ROOT = 'group31/bioreactor';
  const TOPICS = Object.fromEntries(['telemetry', 'setpoints/set', 'command', 'ack', 'status', 'alerts'].map(t => [t, ROOT + '/' + t]));
  const round = (v, dp) => Math.round(v * Math.pow(10, dp)) / Math.pow(10, dp);
  const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
  const now = () => performance.now() / 1000;

  // ---------- calibration: the numbers in firmware/bioreactor_main/calibration.h ----------
  const CAL = {
    THERMISTOR_TO_GND: true, DIVIDER_SUPPLY_MV: 3300, R_SERIES: 10000, R0: 9796, BETA: 3788, T0_K: 298.15,
    OFFSET_LOW_C: -0.5, OFFSET_HIGH_C: -0.75, BLEND_START_C: 27.5, BLEND_END_C: 29.5, ADC_VALID_MIN_MV: 50, ADC_VALID_MAX_MV: 3000,
    PH_MV4: 1600, PH_MV7: 1930, PH_MV10: 2238, PH_MV_MIN: 150, PH_MV_MAX: 3000, STIR_PPR: 72,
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
    HEAT_CUTOFF: 36.5, HEAT_RESET_BELOW: 35.5, HEAT_KP: 0.22, HEAT_KI: 0.0008, HEAT_UNWIND: 3, HEAT_BAND: 1.2,
    HEAT_INTEGRAL_MAX: 0.12, HEAT_MAX_DUTY: 0.6, SPIKE_C: 2, PH_START_WAIT_S: 1, PH_PULSE_S: 1, PH_MIX_S: 10, PH_DOSE_LIMIT_MS: 60000,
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
      this.phNextAt = this.phOffAt = this.started; this.phBadSince = null;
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
      else if (target === 'ph') this.acid = this.base = 0;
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
      if ((this.acid || this.base) && t >= this.phOffAt - 1e-8) this.acid = this.base = 0;
      if (!(this.run.ph && this.valid('ph')) || this.faults.ph.size) { this.acid = this.base = 0; return; }
      if (this.acid || this.base || t < this.phNextAt - 1e-8) return;
      this.acid = this.values.ph > this.sp.ph + 0.2 ? 1 : 0;
      this.base = this.values.ph < this.sp.ph - 0.2 ? 1 : 0;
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
        this.values.temp += (this.heater * 0.12 - (this.values.temp - 25) * 0.002) * dt;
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
            if (t === 'ph') this.phNextAt = this.previous + C.PH_START_WAIT_S;
            else if (t === 'heat') this.heatIntegral = 0;
            else this.stirIntegral = 0;
          }
        } else if (action === 'idle') {
          for (const t of targets) {
            this.run[t] = false;
            if (t === 'heat') this.heatIntegral = 0;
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
  const RUN_KEY = { temp: 'heat', ph: 'ph', rpm: 'stir' };
  // The 10 Dec checks, the same numbers as fault_detector.py: an alarm whose reading holds steady at a new level
  // takes it as normal; a reading identical for 30 s is stuck; heating and dosing with no effect are reported.
  // The stuck and dosing checks skip simulated telemetry (no sensor noise, and its pH barely moves per dose).
  const ACCEPT_S = 60, STEADY_N = 20, FLAT_S = 30, HEAT_NR_S = 120, HEAT_NR_DUTY = 0.4, HEAT_NR_RISE = 0.3, HEAT_NR_GAP = 0.5;
  const DOSE_NR_COUNT = 3, DOSE_NR_MOVE = 0.03, DOSE_NR_SPAN_S = 300, DOSE_NR_CLEAR = 2, DOSE_GAP_S = 2, PH_MEDIAN_N = 5;
  // A pH move the way the latest dose pushes, within DOSE_EXPECT_S of it and no larger than DOSE_EXPECT_MAX, is the
  // loop working: learned, not alarmed (the 30 s baseline otherwise lags a dose or two behind).
  const DOSE_EXPECT_S = 30, DOSE_EXPECT_MAX = 0.2;
  // A temperature rise while the heater is on, or was on in the last HEAT_EXPECT_S, is the loop working: learned, not
  // alarmed, unless one reading jumps HEAT_EXPECT_STEP or it is already HEAT_EXPECT_OVER past the target (14 Dec).
  const HEAT_EXPECT_S = 30, HEAT_EXPECT_STEP = 0.5, HEAT_EXPECT_OVER = 1.0;
  const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const pyNum = v => Number.isInteger(v) ? v.toFixed(1) : String(v); // how Python prints a float such as 3.5 or 4.0
  class Detector {
    constructor() {
      this.window = 30; this.warmup = 10; this.threshold = 3.5; this.sustain = 3;
      this.baselines = { temp: [], ph: [], rpm: [] }; this.since = {}; this.active = new Map(); this.signature = {};
      this.boot = null; this.lastPacketAt = null; this.started = now(); this.assessment = {};
      this.held = { temp: [], ph: [], rpm: [] }; this.previous = {}; this.resetChecks();
    }
    configure(v) {
      this.threshold = v.det_threshold; this.sustain = v.det_sustain_s; this.warmup = v.det_warmup;
      if (v.det_window !== this.window) {
        this.window = v.det_window;
        for (const k of KEYS) { this.baselines[k] = this.baselines[k].slice(-this.window); this.held[k] = this.held[k].slice(-this.window); }
      }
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
        this.previous = {}; this.resetChecks();
      }
      if (this.lastPacketAt !== null && t - this.lastPacketAt >= 5) {
        // An unobserved interval isn't evidence of a sustained anomaly; healthy channels relearn after a gap.
        this.since = {};
        for (const k of KEYS) {
          this.held[k] = [];
          if (!this.active.has('anomaly:' + k)) { this.baselines[k] = []; delete this.previous[k]; }
        }
        this.resetChecks();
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
      const simulated = !!data.simulation;
      if (data.run.heat && data.heater > 0) this.heaterAt = t;
      alerts = alerts.concat(this.heating(data, t), this.dosing(data, t, simulated));
      for (const k of KEYS) {
        const sub = NAMES[k], runKey = RUN_KEY[k];
        alerts = alerts.concat(this.transition('invalid:' + k, !data.valid[k], sub, 'Sensor reading invalid'));
        alerts = alerts.concat(this.stuck(k, data, t, simulated));
        const sig = JSON.stringify([data['sp_' + k], data.run[runKey], k === 'rpm' ? data.stir_mode : '']);
        if (this.signature[k] !== sig) {
          this.baselines[k] = []; delete this.since[k]; this.signature[k] = sig; this.held[k] = []; delete this.previous[k];
          alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, 'Operating target changed; rebuilding baseline'));
        }
        if (!data.valid[k]) {
          delete this.since[k]; this.baselines[k] = []; this.held[k] = []; delete this.previous[k];
          alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, 'Statistical assessment suspended while sensor invalid'));
          this.assessment[k] = { state: 'invalid', score: null };
          continue;
        }
        const value = data[k] - (data['sp_' + k] || 0);
        let base = this.baselines[k];
        if (base.length < this.warmup) { base.push(value); if (base.length > this.window) base.shift(); this.assessment[k] = { state: 'learning', score: null }; continue; }
        const centre = median(base), mad = median(base.map(v => Math.abs(v - centre)));
        const score = Math.abs(value - centre) / Math.max(1.4826 * mad, NOISE_FLOOR[k]);
        let state, anomaly = score > this.threshold;
        if (anomaly && k in this.previous && this.fits(value, this.previous[k], k)) {
          // Back at the level from before an accepted shift: that level is normal again.
          base = this.baselines[k] = this.previous[k]; delete this.previous[k]; anomaly = false;
        }
        if (anomaly && k === 'temp' && this.heatedToward(value, centre, base[base.length - 1], t)) anomaly = false;
        if (anomaly && k === 'ph' && this.dosedToward(value - centre, t)) anomaly = false;
        if (anomaly) {
          if (!(k in this.since)) this.since[k] = t;
          const held = this.held[k]; held.push(value); if (held.length > this.window) held.shift();
          if (this.active.has('anomaly:' + k) && t - this.since[k] >= ACCEPT_S && this.steady(held, k)) {
            this.previous[k] = base.slice(); this.baselines[k] = held.slice(); this.held[k] = []; delete this.since[k];
            alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, `Reading steady at a new level for ${ACCEPT_S} s; taken as the new normal`));
            state = 'ok';
          } else {
            if (t - this.since[k] >= this.sustain)
              alerts = alerts.concat(this.transition('anomaly:' + k, true, sub, `Robust residual z=${score.toFixed(1)} exceeds ${pyNum(this.threshold)} for ${this.sustain} s`));
            state = this.active.has('anomaly:' + k) ? 'alarm' : 'suspect';
          }
        } else {
          delete this.since[k]; this.held[k] = [];
          base.push(value); if (base.length > this.window) base.shift();
          alerts = alerts.concat(this.transition('anomaly:' + k, false, sub, 'Measurement returned to baseline'));
          state = 'ok';
        }
        this.assessment[k] = { state, score: round(score, 2) };
      }
      return alerts;
    }
    heatedToward(value, centre, last, t) { // a rise while the heater works, with no jump and not far past the target; never during an alarm
      if (this.active.has('anomaly:temp') || this.heaterAt === null || t - this.heaterAt > HEAT_EXPECT_S) return false;
      return value > centre && value <= HEAT_EXPECT_OVER && value - last <= HEAT_EXPECT_STEP;
    }
    dosedToward(shift, t) { // a shift the latest dose's way, soon after it and small enough; never during an alarm
      if (this.active.has('anomaly:ph')) return false;
      let last = null;
      for (const [pump, at] of Object.entries(this.doseAt)) if (!last || at > last[0] || (at === last[0] && pump > last[1])) last = [at, pump];
      if (!last) return false;
      const push = last[1] === 'acid' ? -shift : shift;
      return t - last[0] <= DOSE_EXPECT_S && push > 0 && push <= DOSE_EXPECT_MAX;
    }
    fits(value, ref, k) { // within the threshold of a baseline's robust spread
      const c = median(ref), scale = Math.max(1.4826 * median(ref.map(v => Math.abs(v - c))), NOISE_FLOOR[k]);
      return Math.abs(value - c) / scale <= this.threshold;
    }
    steady(held, k) { // the latest STEADY_N anomalous readings sit at one level: no outliers and no ramp
      if (held.length < STEADY_N) return false;
      const recent = held.slice(-STEADY_N), half = STEADY_N >> 1;
      if (Math.abs(median(recent.slice(half)) - median(recent.slice(0, half))) > 2 * NOISE_FLOOR[k]) return false;
      return recent.every(v => this.fits(v, recent, k));
    }
    resetChecks() {
      this.flat = {}; this.heat = []; this.heatSig = null; this.phRecent = []; this.doses = []; this.doseCounters = null; this.doseAt = {};
      this.heaterAt = null;
    }
    stuck(k, data, t, simulated) { // a working sensor always varies a little; stirring is judged only while it runs
      const v = data[k];
      if (simulated || !data.valid[k] || v === null || v === undefined || (k === 'rpm' && !data.run.stir)) {
        delete this.flat[k];
        return this.transition('stuck:' + k, false, NAMES[k], 'Reading changing again');
      }
      let held = this.flat[k];
      if (!held || held[0] !== v) held = this.flat[k] = [v, t];
      return this.transition('stuck:' + k, t - held[1] >= FLAT_S, NAMES[k], `Reading has not changed for ${FLAT_S} s; a working sensor always varies a little`);
    }
    heating(data, t) { // heater averaging HEAT_NR_DUTY+ for HEAT_NR_S, HEAT_NR_GAP below target throughout, must raise it HEAT_NR_RISE
      const sig = JSON.stringify([data.sp_temp, data.run.heat]), ok = data.valid.temp && data.temp !== null;
      if (sig !== this.heatSig || !ok) { this.heat = []; this.heatSig = sig; }
      if (data.run.heat && ok) this.heat.push([t, data.temp, data.heater]);
      while (this.heat.length > 1 && this.heat[1][0] <= t - HEAT_NR_S) this.heat.shift();
      if (!this.heat.length || t - this.heat[0][0] < HEAT_NR_S - 0.5) return this.transition('no_response:temp', false, NAMES.temp, 'Heating check restarted');
      const start = this.heat[0][0], sp = data.sp_temp;
      if (sp === null || sp === undefined || Math.min(...this.heat.map(h => sp - h[1])) < HEAT_NR_GAP)
        return this.transition('no_response:temp', false, NAMES.temp, `Temperature within ${pyNum(HEAT_NR_GAP)} °C of its target`);
      const duty = this.heat.reduce((sum, h) => sum + h[2], 0) / this.heat.length;
      const before = median(this.heat.filter(h => h[0] <= start + 10).map(h => h[1])), after = median(this.heat.filter(h => h[0] >= t - 10).map(h => h[1]));
      const rise = after - before;
      if (duty < HEAT_NR_DUTY) return this.transition('no_response:temp', false, NAMES.temp, `Heater below ${(HEAT_NR_DUTY * 100).toFixed(0)} % on average`);
      if (rise >= HEAT_NR_RISE) return this.transition('no_response:temp', false, NAMES.temp, 'Temperature rising with the heater');
      return this.transition('no_response:temp', true, NAMES.temp,
        `Heater averaged ${(duty * 100).toFixed(0)} % for ${HEAT_NR_S / 60} min but the temperature only went from ${before.toFixed(2)} to ${after.toFixed(2)} °C. Check the heater and its supply`);
    }
    dosing(data, t, simulated) { // DOSE_NR_COUNT doses from one pump must move pH DOSE_NR_MOVE the way it pushes
      const ok = data.valid.ph && data.ph !== null;
      let alerts = [];
      if (simulated || !ok) { this.doses = []; alerts = this.transition('no_response:ph', false, NAMES.ph, 'Dosing check restarted'); }
      const counters = [data.acid_ms, data.base_ms];
      let pump = null;
      if (this.doseCounters) { if (counters[0] > this.doseCounters[0]) pump = 'acid'; else if (counters[1] > this.doseCounters[1]) pump = 'base'; }
      this.doseCounters = counters;
      if (pump && !simulated && ok && this.phRecent.length && t - (pump in this.doseAt ? this.doseAt[pump] : -Infinity) > DOSE_GAP_S) {
        // A target change or a loop restart doesn't refill a bottle, so neither resets the count.
        this.doses = this.doses.filter(d => d[0] === pump && t - d[2] <= DOSE_NR_SPAN_S);
        this.doses.push([pump, median(this.phRecent), t]);
        if (this.doses.length >= DOSE_NR_COUNT) {
          const first = this.doses[this.doses.length - DOSE_NR_COUNT][1], latest = this.doses[this.doses.length - 1][1];
          const moved = pump === 'acid' ? first - latest : latest - first, bad = moved < DOSE_NR_MOVE;
          alerts = alerts.concat(this.transition('no_response:ph', bad, NAMES.ph, bad
            ? `pH went from ${first.toFixed(2)} to ${latest.toFixed(2)} over the last ${DOSE_NR_COUNT} ${pump} doses; ${pump} should ${pump === 'acid' ? 'lower' : 'raise'} it by at least ${DOSE_NR_MOVE}. Check the bottle and tubing`
            : 'pH responding to doses'));
        }
      }
      if (pump) this.doseAt[pump] = t;
      if (ok) { this.phRecent.push(data.ph); if (this.phRecent.length > PH_MEDIAN_N) this.phRecent.shift(); }
      if (this.active.has('no_response:ph')) alerts = alerts.concat(this.dosingCleared(t));
      return alerts;
    }
    dosingCleared(t) { // pH moved DOSE_NR_CLEAR x DOSE_NR_MOVE the pump's way (a refilled bottle), or no dose for DOSE_NR_SPAN_S
      if (!this.doses.length) return this.transition('no_response:ph', false, NAMES.ph, 'Dosing check restarted');
      if (t - this.doses[this.doses.length - 1][2] > DOSE_NR_SPAN_S) {
        this.doses = [];
        return this.transition('no_response:ph', false, NAMES.ph, `No dose for ${DOSE_NR_SPAN_S / 60} min; dosing check restarted`);
      }
      if (!this.phRecent.length) return [];
      const pump = this.doses[this.doses.length - 1][0], first = this.doses[Math.max(0, this.doses.length - DOSE_NR_COUNT)][1];
      const latest = median(this.phRecent), moved = pump === 'acid' ? first - latest : latest - first;
      if (moved < DOSE_NR_CLEAR * DOSE_NR_MOVE) return [];
      this.doses = [];
      return this.transition('no_response:ph', false, NAMES.ph, 'pH responding to doses');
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

  // ---------- MQTT over WebSocket: how this page talks to a broker itself ----------
  // A browser cannot open plain MQTT (TCP port 1883), only WebSockets, so the broker must offer MQTT over WebSockets:
  // wss:// from an https page. This is MQTT 3.1.1 with only what the dashboard needs: connect, subscribe, publish at
  // QoS 0 or 1, and keep-alive.
  const enc = new TextEncoder(), dec = new TextDecoder();
  const mqttString = s => { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
  function mqttPacket(type, flags, body) {
    const len = [];
    let n = body.length;
    do { let byte = n % 128; n = Math.floor(n / 128); if (n > 0) byte |= 128; len.push(byte); } while (n > 0);
    return new Uint8Array([(type << 4) | flags, ...len, ...body]);
  }
  const CONNACK_TEXT = {
    1: 'The broker does not accept MQTT 3.1.1.', 2: 'The broker refused this client.', 3: 'The broker is unavailable right now.',
    4: 'Wrong username or password.', 5: 'Not authorised: this broker needs a username and password allowed to use these topics.',
  };
  class MqttWs {
    constructor(url, opts, on) {
      this.on = on; this.buf = new Uint8Array(0); this.nextId = 0; this.opened = false; this.keepalive = 30;
      try { this.ws = new WebSocket(url, ['mqtt']); } catch (e) { setTimeout(() => this.on.close('That address could not be opened: ' + e.message), 0); return; }
      this.ws.binaryType = 'arraybuffer';
      this.ws.onopen = () => {
        this.opened = true;
        let flags = 0x02; // clean session
        const payload = mqttString(opts.clientId);
        if (opts.username) { flags |= 0x80; payload.push(...mqttString(opts.username)); if (opts.password) { flags |= 0x40; payload.push(...mqttString(opts.password)); } }
        this.send(mqttPacket(1, 0, [...mqttString('MQTT'), 4, flags, this.keepalive >> 8, this.keepalive & 255, ...payload]));
      };
      this.ws.onmessage = e => this.receive(new Uint8Array(e.data));
      this.ws.onclose = e => {
        clearInterval(this.ping);
        this.on.close(this.reason || (this.opened ? 'The broker closed the connection' + (e.code && e.code !== 1000 ? ' (code ' + e.code + ').' : '.')
          : 'Could not reach that address. Check it starts wss://, the host and port, and that this broker accepts WebSocket connections.'), this.refused || 0);
      };
    }
    send(bytes) { if (this.ws && this.ws.readyState === 1) this.ws.send(bytes); }
    receive(chunk) {
      const joined = new Uint8Array(this.buf.length + chunk.length);
      joined.set(this.buf); joined.set(chunk, this.buf.length); this.buf = joined;
      for (;;) {
        if (this.buf.length < 2) return;
        let len = 0, mult = 1, i = 1, byte;
        do { if (i >= this.buf.length) return; byte = this.buf[i++]; len += (byte & 127) * mult; mult *= 128; } while ((byte & 128) && i < 5);
        if (this.buf.length < i + len) return;
        const head = this.buf[0], body = this.buf.subarray(i, i + len);
        this.buf = this.buf.slice(i + len);
        this.packet(head >> 4, head & 15, body);
      }
    }
    packet(type, flags, body) {
      if (type === 2) { // CONNACK
        if (body[1] !== 0) { this.refused = body[1]; this.reason = CONNACK_TEXT[body[1]] || 'The broker refused the connection (code ' + body[1] + ').'; this.ws.close(); return; }
        this.ping = setInterval(() => this.send(mqttPacket(12, 0, [])), this.keepalive * 750);
        this.on.connect();
      } else if (type === 3) { // PUBLISH
        const qos = (flags >> 1) & 3, tlen = (body[0] << 8) | body[1], topic = dec.decode(body.subarray(2, 2 + tlen));
        let p = 2 + tlen;
        if (qos > 0) { const id = [body[p], body[p + 1]]; p += 2; this.send(mqttPacket(qos === 1 ? 4 : 5, 0, id)); }
        this.on.message(topic, dec.decode(body.subarray(p)), !!(flags & 1));
      } else if (type === 6) this.send(mqttPacket(7, 0, [body[0], body[1]])); // QoS 2 release, completed
      else if (type === 9 && [...body.subarray(2)].includes(0x80)) this.on.warn('The broker refused a subscription. Check the topic root and that your login may read it.');
    }
    subscribe(topics) {
      const id = this.id(), body = [id >> 8, id & 255];
      for (const t of topics) body.push(...mqttString(t), 1);
      this.send(mqttPacket(8, 2, body));
    }
    publish(topic, text) {
      const id = this.id(), body = [...mqttString(topic), id >> 8, id & 255, ...enc.encode(text)];
      this.send(mqttPacket(3, 2, body)); // QoS 1, as the laptop service publishes commands
    }
    id() { this.nextId = this.nextId % 65535 + 1; return this.nextId; }
    end() {
      clearInterval(this.ping);
      this.on = { connect() {}, message() {}, close() {}, warn() {} };
      try { this.send(mqttPacket(14, 0, [])); this.ws.close(); } catch (_) { /* already gone */ }
    }
  }

  // The same rules the laptop service uses (interface/settings.py), for a WebSocket address instead of host and port.
  const ROOT_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
  function checkBrokerUrl(url, root) {
    url = String(url == null ? '' : url).trim(); root = String(root == null ? '' : root).trim().replace(/^\/+|\/+$/g, '');
    if (!url) return { field: 'url', error: "Enter the broker's WebSocket address, for example wss://broker.example.com:8884/mqtt." };
    let u;
    try { u = new URL(url); } catch (_) { return { field: 'url', error: 'That is not a web address. It looks like wss://host:port/path.' }; }
    if (u.protocol !== 'wss:' && u.protocol !== 'ws:') return { field: 'url', error: 'Use the WebSocket address, starting wss://. A browser cannot open mqtt:// or tcp:// connections.' };
    if (u.username || u.password) return { field: 'url', error: 'Leave the username and password out of the address and put them in their own boxes below, so the password is never saved.' };
    if (u.protocol === 'ws:' && location.protocol === 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname)) return { field: 'url', error: 'This page is served over https, so the browser only allows a secure wss:// address.' };
    if (!root || root.length > 100 || !ROOT_RE.test(root)) return { field: 'root', error: 'The topic root is letters, digits, - and _ in parts separated by /, with no spaces, + or #. For example group31/bioreactor.' };
    return { url: u.href, root };
  }
  window.checkBrokerUrl = checkBrokerUrl;

  // ---------- the real rig through a broker, straight from this page ----------
  // Does in the browser what the laptop service does: checks each telemetry packet, keeps order within a Nano boot,
  // sends each command with the Nano's boot and a 5 s deadline, and counts it only when the Nano's answer matches.
  const BOOT_RE = /^[0-9a-fA-F]{8}$/;
  const u32 = v => Number.isInteger(v) && v >= 0 && v <= UINT32;
  const newer = (a, b) => { const d = (a - b) >>> 0; return d > 0 && d < 0x80000000; };
  function telemetryProblem(d) {
    if (!d || d.v !== 1 || d.type !== 'telemetry') return 'not v1 telemetry';
    if (d.device_id !== 'group31-nano') return 'unknown device';
    if (typeof d.boot_id !== 'string' || !BOOT_RE.test(d.boot_id) || !u32(d.seq) || !u32(d.uptime_ms)) return 'bad boot, sequence or uptime';
    for (const g of ['valid', 'run', 'configured', 'faults']) if (!d[g] || typeof d[g] !== 'object') return 'missing ' + g;
    for (const k of ['temp', 'ph', 'rpm']) if (d.valid[k] === true ? typeof d[k] !== 'number' : d[k] !== null) return 'reading and validity disagree for ' + k;
    return '';
  }
  function checkCommand(semantic, stirMode) {
    if (!semantic || typeof semantic !== 'object') throw new Error('Expected a semantic command');
    const action = semantic.action;
    if (!['setpoints', 'start', 'idle', 'reset_faults', 'stir_pwm'].includes(action)) throw new Error('Unknown action');
    if (action === 'setpoints') {
      const values = semantic.values || {};
      if (!Object.keys(values).length) throw new Error('Missing values');
      for (const [k, v] of Object.entries(values)) if (!RANGES[k] || typeof v !== 'number' || v < RANGES[k][0] || v > RANGES[k][1]) throw new Error('Invalid setpoint: ' + k);
      if ('rpm' in values && stirMode !== 'pi') throw new Error('RPM setpoint unavailable in PWM mode');
    } else if (action === 'stir_pwm') {
      if (stirMode !== 'pwm') throw new Error('Manual PWM unavailable in PI mode');
    } else if (!['all', 'heat', 'ph', 'stir'].includes(semantic.target || 'all')) throw new Error('Invalid target or values');
  }
  const randomHex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
  class BridgeEngine {
    constructor(svc, cfg) {
      this.svc = svc; this.cfg = cfg;
      this.detector = new Detector(); this.detector.configure(svc.settings);
      this.topics = Object.fromEntries(['telemetry', 'setpoints/set', 'command', 'ack', 'status', 'alerts'].map(t => [t, cfg.root + '/' + t]));
      this.state = 'connecting'; this.detail = ''; this.gateway = 'unknown'; this.error = null;
      this.latest = null; this.lastAt = null; this.pending = new Map(); this.rejected = 0; this.seenBoots = [];
      this.connect();
      this.timer = setInterval(() => this.tick(), 500);
    }
    connect() {
      this.client = new MqttWs(this.cfg.url, { clientId: 'group31_web_' + randomHex(4), username: this.cfg.username, password: this.cfg.password }, {
        connect: () => {
          this.state = 'connected'; this.detail = '';
          this.client.subscribe([this.topics.telemetry, this.topics.ack, this.topics.status]);
          this.svc.emit(this.status());
        },
        message: (topic, text, retained) => this.message(topic, text, retained),
        warn: why => { this.detail = why; },
        close: (why, refused) => {
          if (this.stopped) return;
          this.state = 'failed'; this.gateway = 'unknown';
          // The broker answered and said no: the same login would only be refused again (and some brokers lock an
          // account that keeps trying), so wait for the person. Only "unavailable right now" (3) is worth retrying.
          const final = refused && refused !== 3;
          this.detail = why + (!final ? ' Retrying.' : refused === 4 || refused === 5 ? ' Enter the username and password, then press Reconnect.' : ' Check the address, then press Reconnect.');
          this.svc.emit(this.status());
          if (!final) this.retryTimer = setTimeout(() => { if (!this.stopped) { this.state = 'connecting'; this.connect(); } }, 4000);
        },
      });
    }
    message(topic, text, retained) {
      let d;
      try { d = JSON.parse(text); } catch (_) { this.rejected += 1; return; }
      if (topic === this.topics.telemetry) {
        if (retained) return; // an old reading must never look like a new one
        const bad = telemetryProblem(d);
        if (bad) { this.rejected += 1; this.error = 'Ignored a bad packet: ' + bad; return; }
        const old = this.latest;
        if (old && old.boot_id === d.boot_id) { if (!newer(d.seq, old.seq)) { this.rejected += 1; return; } }
        else if (old) {
          if (this.seenBoots.includes(d.boot_id)) { this.rejected += 1; return; }
          for (const id of [...this.pending.keys()]) this.finish(id, 'interrupted', 'controller_reboot', 'Controller rebooted before confirmation');
        }
        if (!this.seenBoots.includes(d.boot_id)) this.seenBoots = this.seenBoots.concat(d.boot_id).slice(-16);
        this.latest = d; this.lastAt = now(); this.error = null;
        this.svc.emit({ kind: 'mqtt', topic: this.topics.telemetry, text });
        this.svc.alerts(this.detector.consume(d), this.topics.alerts);
        this.svc.emit({ kind: 'detector', boot_id: d.boot_id, seq: d.seq, channels: this.detector.assessment });
      } else if (topic === this.topics.ack) {
        if (!retained) this.ack(d);
      } else if (topic === this.topics.status) {
        if (d && d.v === 1 && d.type === 'status' && d.source === 'gateway' && typeof d.online === 'boolean') this.gateway = d.online ? 'online' : 'offline';
      }
    }
    fresh(seconds) { return this.lastAt !== null && now() - this.lastAt < seconds; }
    status() {
      return { kind: 'status', mode: 'live', hosted: true, broker_connected: this.state === 'connected', gateway: this.gateway,
        controller_fresh: this.fresh(5), age_s: this.lastAt === null ? null : now() - this.lastAt,
        commands_available: this.fresh(2) && this.state === 'connected' && this.gateway === 'online',
        broker: { url: this.cfg.url, username: this.cfg.username || '' }, topic_root: this.cfg.root, mqtt: { state: this.state, detail: this.detail },
        detector: 'running in this browser (advisory)', error: this.error, rejected_packets: this.rejected, topics: this.topics };
    }
    handle(request) {
      if (request.kind === 'demo') throw new Error('The fault switches are only for the simulated rig.');
      if (request.kind !== 'command') throw new Error('Expected a semantic command');
      const latest = this.latest;
      if (!this.fresh(2) || !latest) throw new Error('Fresh controller telemetry is required before sending commands');
      if (this.state !== 'connected' || this.gateway !== 'online') throw new Error('Broker and gateway must be online before sending commands');
      if (this.pending.size >= 32) throw new Error('Too many unconfirmed commands');
      checkCommand(request.command, latest.stir_mode);
      const command = { v: 1, type: 'command', id: randomHex(16), boot_id: latest.boot_id, expires_uptime_ms: (latest.uptime_ms + 5000) >>> 0, ...request.command };
      this.pending.set(command.id, { command, at: now() });
      this.svc.emit({ kind: 'command', state: 'pending', command, id: command.id });
      this.client.publish(this.topics[command.action === 'setpoints' ? 'setpoints/set' : 'command'], JSON.stringify(command));
    }
    // Only the Nano's own matching answer confirms a command; a gateway receipt never does.
    ack(d) {
      if (!d || d.v !== 1 || d.type !== 'ack' || typeof d.id !== 'string') return;
      const p = this.pending.get(d.id);
      if (!p || d.boot_id !== p.command.boot_id || !this.latest || d.boot_id !== this.latest.boot_id) return;
      if (d.source === 'gateway' && d.ok) return;
      if (d.ok) {
        const remaining = (p.command.expires_uptime_ms - d.uptime_ms) >>> 0;
        if (!(remaining > 0 && remaining <= 5000)) return this.finish(d.id, 'unconfirmed', 'ack_time_mismatch', 'Nano acknowledgement execution time is outside this request window', d);
        if (p.command.action === 'setpoints') {
          const off = Object.entries(p.command.values).filter(([k, v]) => !d.applied || typeof d.applied['sp_' + k] !== 'number' || Math.abs(d.applied['sp_' + k] - v) > 1e-4).map(([k]) => k);
          if (off.length) return this.finish(d.id, 'unconfirmed', 'ack_value_mismatch', 'Nano reported different applied values for ' + off.join(', ') + '; check telemetry', d);
        }
      }
      this.finish(d.id, d.ok ? 'applied' : 'rejected', String(d.code || ''), String(d.message || ''), d);
    }
    finish(id, state, code, message, ack) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      const event = { kind: 'command', id, state, code, message, command: p.command };
      if (ack) event.ack = ack;
      this.svc.emit(event);
    }
    tick() {
      const t = now();
      for (const [id, p] of [...this.pending]) if (t - p.at > 6) this.finish(id, 'unconfirmed', 'timeout', 'No Nano acknowledgement within 6 s; check telemetry before retrying');
      if (this.state === 'connected') this.svc.alerts(this.detector.tick(), this.topics.alerts);
      this.svc.emit(this.status());
    }
    stop() { this.stopped = true; clearInterval(this.timer); clearTimeout(this.retryTimer); if (this.client) this.client.end(); }
  }

  // ---------- the simulated rig in this page ----------
  class RigEngine {
    constructor(svc) {
      this.svc = svc; this.plant = new Plant(); this.detector = new Detector(); this.detector.configure(svc.settings);
      this.pending = new Map(); this.lastSample = null; this.n = 0;
      this.timer = setInterval(() => this.tick(), 250);
    }
    fresh(seconds) { return this.lastSample !== null && now() - this.lastSample < seconds; }
    status() {
      return { kind: 'status', mode: 'demo', hosted: true, broker_connected: true, gateway: 'online', controller_fresh: this.fresh(5),
        age_s: this.lastSample === null ? null : now() - this.lastSample, commands_available: this.fresh(2),
        broker: { url: this.svc.saved.url || '', username: this.svc.saved.username || '' }, topic_root: this.svc.saved.root || ROOT, mqtt: { state: 'off', detail: '' },
        detector: 'running (advisory)', error: null, rejected_packets: 0, topics: TOPICS };
    }
    tick() {
      const t = now();
      if (this.lastSample === null || t - (this.lastTick || 0) >= 1) {
        this.lastTick = t;
        if (!this.plant.pause) {
          const data = this.plant.sample();
          this.lastSample = t;
          this.svc.emit({ kind: 'mqtt', topic: TOPICS.telemetry, text: JSON.stringify(data) });
          this.svc.alerts(this.detector.consume(data), TOPICS.alerts);
          this.svc.emit({ kind: 'detector', boot_id: data.boot_id, seq: data.seq, channels: this.detector.assessment });
        }
      }
      this.svc.alerts(this.detector.tick(), TOPICS.alerts);
      // A command the simulated Nano has not answered in 6 s is marked unconfirmed, as the laptop service does.
      for (const [id, p] of this.pending) if (t - p.at > 6) { this.pending.delete(id); this.svc.emit({ kind: 'command', id, state: 'unconfirmed', code: 'timeout', message: 'No Nano acknowledgement in time', command: p.command }); }
      this.svc.emit(this.status());
    }
    handle(request) {
      if (request.kind === 'demo') return this.demo(request.action);
      if (request.kind !== 'command') throw new Error('Expected a semantic command');
      checkCommand(request.command, 'pi');
      if (!this.fresh(2)) throw new Error('Fresh controller telemetry is required.');
      this.n += 1;
      const command = { v: 1, type: 'command', id: 'web-' + Date.now().toString(36) + '-' + this.n, boot_id: this.plant.bootId,
        expires_uptime_ms: (this.plant.uptime() + 5000) >>> 0, ...request.command };
      this.pending.set(command.id, { command, at: now() });
      this.svc.emit({ kind: 'command', state: 'pending', command, id: command.id });
      // The round trip to the Nano takes a moment; the dashboard shows it waiting meanwhile.
      setTimeout(() => {
        if (this.stopped || !this.pending.has(command.id)) return;
        this.pending.delete(command.id);
        const ack = this.plant.apply(command);
        this.svc.emit({ kind: 'command', id: command.id, state: ack.ok ? 'applied' : 'rejected', code: ack.code, message: ack.message, command, ack });
      }, 450);
    }
    demo(action) {
      const p = this.plant;
      if (action === 'spike') p.setSpike(!p.tempSpike);
      else if (action === 'invalid') p.setInvalid(p.invalidSensor ? null : 'ph');
      else if (action === 'pause') p.pause = !p.pause;
      else throw new Error('Unknown demo action');
      this.svc.emit({ kind: 'demo_state', spike: p.tempSpike, invalid: p.invalidSensor, paused: p.pause });
    }
    stop() { this.stopped = true; clearInterval(this.timer); }
  }

  // ---------- a replay of recorded real-rig data, at the speed it happened ----------
  // Plays a file that tools/build_replay.py wrote from the dashboard's CSV log. It reaches nothing: commands are off,
  // and the fault detector runs on the recorded readings as it would have live. Pauses longer than the file's gap cap
  // (the controller off or being uploaded) were shortened when the file was built.
  const REPLAY_NAME = /^[0-9A-Za-z][0-9A-Za-z_-]{0,40}$/;
  const LEAD_MS = 20000; // a jump starts this long before the moment, so the change is seen happening
  const londonClock = ms => new Date(ms).toLocaleTimeString('en-GB', { hour12: false, timeZone: 'Europe/London' });
  class ReplayEngine {
    constructor(svc, name) {
      this.svc = svc; this.detector = new Detector(); this.detector.configure(svc.settings);
      this.doc = null; this.i = 0; this.base = 0; this.at = null; this.paused = false; this.pausedAt = 0; this.ended = false;
      this.error = null; this.lastSample = null; this.marks = []; this.shift = null;
      this.load(name);
      this.timer = setInterval(() => this.tick(), 200);
    }
    async load(name) {
      try {
        if (!name) {
          const res = await fetch('replay/index.json', { cache: 'no-store' });
          if (!res.ok) throw new Error('no replay files are listed (replay/index.json)');
          name = (await res.json()).latest;
        }
        if (!REPLAY_NAME.test(name || '')) throw new Error('no replay is called that');
        const res = await fetch('replay/' + name + '.json', { cache: 'no-store' });
        if (!res.ok) throw new Error('replay/' + name + '.json was not found');
        const doc = await res.json();
        if (doc.v !== 1 || !Array.isArray(doc.rows) || !doc.rows.length || !Array.isArray(doc.marks)) throw new Error('that file is not a replay');
        if (this.stopped) return;
        this.doc = doc;
        const start = Date.parse(doc.start_utc);
        this.marks = doc.marks.filter(m => doc.rows[m.i]).map(m => ({ label: String(m.label), clock: londonClock(start + doc.rows[m.i][1]) }));
        this.restart(0, '');
      } catch (e) {
        // fetch() of a local file fails when the page is opened straight from the folder.
        this.error = 'The replay could not load: ' + (location.protocol === 'file:' ? 'open the dashboard through python main.py, not from the folder' : e.message) + '.';
      }
      this.svc.emit(this.status());
    }
    fresh(seconds) { return this.lastSample !== null && now() - this.lastSample < seconds; }
    status() {
      const d = this.doc;
      return { kind: 'status', mode: 'replay', hosted: true, broker_connected: false, gateway: 'online', controller_fresh: this.fresh(5),
        age_s: this.lastSample === null ? null : now() - this.lastSample, commands_available: false,
        broker: { url: '', username: '' }, topic_root: ROOT, mqtt: { state: 'off', detail: '' },
        detector: 'running (advisory)', error: this.error, rejected_packets: 0, topics: TOPICS,
        replay: { loaded: !!d, title: d ? String(d.title || d.name) : '', simulated: !!(d && d.simulated), from: d ? londonClock(Date.parse(d.start_utc)) : null,
          to: d ? londonClock(Date.parse(d.end_utc)) : null, gap_cap_s: d ? d.gap_cap_s : null,
          clock: d && this.at !== null ? londonClock(Date.parse(d.start_utc) + this.at) : null,
          done: d ? this.i / d.rows.length : 0, paused: this.paused, ended: this.ended, marks: this.marks, shift_ms: this.shift } };
    }
    tick() {
      const d = this.doc;
      if (d && !this.paused && !this.ended) {
        const played = Date.now() - this.base;
        while (this.i < d.rows.length && d.rows[this.i][0] <= played) {
          const [, at, fields] = d.rows[this.i];
          const data = { v: 1, type: 'telemetry', device_id: 'group31-nano', simulation: false, ...fields };
          this.at = at; this.lastSample = now(); this.i += 1;
          this.shift = Date.parse(d.start_utc) + at - Date.now(); // how far the recording is behind the clock now
          this.svc.emit({ kind: 'mqtt', topic: TOPICS.telemetry, text: JSON.stringify(data) });
          this.svc.alerts(this.detector.consume(data), TOPICS.alerts);
          this.svc.emit({ kind: 'detector', boot_id: data.boot_id, seq: data.seq, channels: this.detector.assessment });
        }
        if (this.i >= d.rows.length) this.ended = true;
      }
      this.svc.alerts(this.detector.tick(), TOPICS.alerts);
      this.svc.emit(this.status());
    }
    // Start playing from row i with a cleared page, as if the dashboard had just been opened then.
    restart(i, note) {
      this.detector = new Detector(); this.detector.configure(this.svc.settings);
      this.svc.emit({ kind: 'source', mode: 'replay', changed: true, saved: true, note });
      this.i = i; this.at = null; this.lastSample = null; this.paused = false; this.ended = false;
      this.base = Date.now() - this.doc.rows[i][0];
    }
    handle(request) {
      if (request.kind !== 'replay') throw new Error('This is a replay of recorded data, so commands are off.');
      const d = this.doc;
      if (!d) return;
      if (request.action === 'pause') {
        if (this.ended) return this.restart(0, 'Playing again from the start.');
        if (this.paused) { this.base += Date.now() - this.pausedAt; this.paused = false; }
        else { this.pausedAt = Date.now(); this.paused = true; }
      } else if (request.action === 'jump') {
        const m = d.marks[request.mark];
        if (!m || !d.rows[m.i]) throw new Error('No such moment in the replay.');
        const from = d.rows[m.i][0] - LEAD_MS;
        let i = m.i;
        while (i > 0 && d.rows[i - 1][0] >= from) i -= 1;
        this.restart(i, 'From ' + londonClock(Date.parse(d.start_utc) + d.rows[i][1]) + ', just before: ' + m.label + ' (' + this.marks[request.mark].clock + ').');
      } else throw new Error('Unknown replay action');
      this.svc.emit(this.status());
    }
    stop() { this.stopped = true; clearInterval(this.timer); }
  }

  // ---------- the stand-in for the laptop service ----------
  // The Connection panel's choice (and the broker address, topic root and username) is remembered in this browser.
  // A password is never stored: it stays in this tab until it closes.
  const STORE = 'group31.connection';
  class BrowserService {
    constructor() {
      this.readyState = 0; // CONNECTING, as a WebSocket starts
      this.settings = defaults(); this.updated = null;
      try { this.saved = JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch (_) { this.saved = {}; }
      setTimeout(() => {
        this.readyState = 1; // OPEN
        if (this.onopen) this.onopen({});
        this.emit(this.settingsMessage());
        this.emit({ kind: 'calibration', values: { ...CAL }, file: 'calibration.h (built into this page)' });
        const s = this.saved;
        const replay = new URLSearchParams(location.search);
        this.start(replay.has('replay') ? { source: 'replay', name: replay.get('replay') || '' }
          : s.source === 'live' && s.url ? { source: 'live', url: s.url, root: s.root || ROOT, username: s.username || '', password: '' } : { source: 'demo' });
        this.emit(this.engine.status());
      }, 60);
    }
    emit(event) { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(event) }); }
    alerts(list, topic) { for (const a of list) this.emit({ kind: 'mqtt', topic, text: JSON.stringify(a) }); }
    start(cfg) {
      if (this.engine) this.engine.stop();
      this.engine = cfg.source === 'live' ? new BridgeEngine(this, cfg) : cfg.source === 'replay' ? new ReplayEngine(this, cfg.name) : new RigEngine(this);
    }
    settingsMessage() {
      return { kind: 'settings', values: { ...this.settings }, updated: this.updated, defaults: defaults(),
        bounds: Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.slice(1)])), ranges: RANGES };
    }
    send(text) {
      let request;
      try { request = JSON.parse(text); } catch (_) { return; }
      try {
        if (request.kind === 'settings') this.changeSettings(request);
        else if (request.kind === 'source') this.setSource(request);
        else if (this.engine) this.engine.handle(request);
      } catch (e) { this.emit({ kind: 'error', message: e.message }); }
    }
    setSource(request) {
      if (request.source !== 'live' && request.source !== 'demo') throw new Error('Choose the real rig or the simulated rig.');
      let cfg = { source: 'demo' };
      if (request.source === 'live') {
        const res = checkBrokerUrl(request.url, request.topic_root);
        if (res.error) throw new Error(res.error);
        cfg = { source: 'live', url: res.url, root: res.root, username: String(request.username || '').trim(), password: String(request.password || '') };
        this.saved = { source: 'live', url: cfg.url, root: cfg.root, username: cfg.username };
      } else this.saved = { ...this.saved, source: 'demo' };
      let saved = true;
      try { localStorage.setItem(STORE, JSON.stringify(this.saved)); } catch (_) { saved = false; }
      this.start(cfg);
      this.emit({ kind: 'source', mode: cfg.source, changed: true, saved });
      this.emit(this.engine.status());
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
      if (this.engine) this.engine.detector.configure(this.settings);
      this.emit(this.settingsMessage());
    }
    close() { if (this.engine) this.engine.stop(); this.readyState = 3; }
  }
  window.BrowserRig = BrowserService;
})();
