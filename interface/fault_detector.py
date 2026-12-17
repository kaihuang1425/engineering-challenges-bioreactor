"""Advisory fault detection. Never publishes actuator commands.

Robust residual z scores use the preceding accepted baseline, not the current
sample. Ten samples warm up; a flat baseline uses explicit sensor noise floors.
Anomalies aren't learned into the baseline. Legitimate setpoint/mode/run changes
restart the relevant baseline. Firmware faults and invalid readings are immediate.

Added on 10 Dec 2026 after scoring the detector (tools/evaluate_fault_detector.py):
- An alarm whose reading has held steady at a new level for ACCEPT_S takes that level
  as the new normal, so a harmless step no longer keeps an alarm on until the next
  target change. A reading that later returns to the earlier level is normal again.
- A temperature rise while the heater works, up to just past the target, is the loop
  working and is learned, not alarmed (14 Dec, from the first heating start of the demo).
  A jump, a fall, a rise with the heater off and a rise well past the target still alarm.
- A pH move the way the latest dose pushes, soon after it and no larger than
  DOSE_EXPECT_MAX, is the loop working and is learned, not alarmed.
- A reading that has not changed at all for FLAT_S is reported as stuck.
- Heating and dosing that have no effect are reported ('no_response').
The stuck and dosing checks skip simulated telemetry: the simulator has no sensor noise,
and its pH barely moves per dose, so both would alarm in every demo.
interface/web/rig.js holds the same code for the online dashboard; keep the two in step.
"""
from collections import deque
from datetime import datetime, timezone
from statistics import median
import time

KEYS = ('temp', 'ph', 'rpm')
NAMES = {'temp': 'temperature', 'ph': 'pH', 'rpm': 'stirring'}
NOISE_FLOOR = {'temp': 0.10, 'ph': 0.02, 'rpm': 5.0}
RUN_KEY = {'temp': 'heat', 'ph': 'ph', 'rpm': 'stir'}
ACCEPT_S = 60         # an alarm whose reading has held steady this long takes the new level as normal
STEADY_N = 20         # ...judged on the latest 20 readings: each within the threshold of their median,
                      # and the newest 10 no more than two noise floors from the 10 before (not a ramp)
FLAT_S = 30           # a reading identical for 30 s is stuck (9 Dec: at most 7 s for temperature, 4 s for pH)
HEAT_NR_S = 120       # heater averaging at least 40 % for 2 min must raise the temperature 0.3 C
HEAT_NR_DUTY = 0.4    # (9 Dec: 46-60 % for 2 min raised it 3-4.5 C)
HEAT_NR_RISE = 0.3
HEAT_NR_GAP = 0.5     # judged only while the temperature stays this far below target: holding at target can take a
                      # steady duty with no rise, and the real rig's holding duty isn't measured yet
DOSE_NR_COUNT = 3     # three doses from one pump within 5 min must move pH at least 0.03 the way it pushes
DOSE_NR_MOVE = 0.03   # (9 Dec, empty bottles: 7.01, 7.05, 7.04 before each acid dose; 0.05 gave 7 false
                      # alarms in 20 simulated hours against 1 at 0.03, with real pH noise and 0.05 pH per dose)
DOSE_NR_SPAN_S = 300
DOSE_NR_CLEAR = 2     # the alarm clears once pH has moved this many times DOSE_NR_MOVE the pump's way, or after
                      # DOSE_NR_SPAN_S with no dose (the loop stopped dosing)
DOSE_EXPECT_S = 30     # a pH move the way the latest dose pushes, within this long of it (3 x PH_MIX_MS, for slow
DOSE_EXPECT_MAX = 0.2  # mixing) and no larger than this, is the loop working: learned, not alarmed. All 28 false
                       # alarms in 20 simulated hours came 3-9 s after a dose, the dose's way, while the 30 s baseline
                       # lagged behind; this removed all 28 with no loss of recall (a 0.3 cap missed 1-3 faults that
                       # began just after a dose), and left none on simulated rigs that mix a dose in over 8 or 20 s.
                       # The real dose response isn't measured: if each dose moves pH more than about 0.1, raise the cap.
HEAT_EXPECT_S = 30     # a rise with the heater on in the last 30 s is expected (heat keeps arriving after it switches off)
HEAT_EXPECT_STEP = 0.5 # ...unless one reading jumps this far (14 Dec: heating moved it at most about 0.1 C a second)
HEAT_EXPECT_OVER = 1.0 # ...or it is already this far over the target
DOSE_GAP_S = 2        # a 0.5 s dose can span two packets; increases this close together are one dose
PH_MEDIAN_N = 5       # pH before a dose: median of this many readings


class FaultDetector:
    def __init__(self, clock=time.monotonic, window=30, warmup=10, threshold=3.5, sustain=3.0):
        self.clock = clock
        self.window, self.warmup, self.threshold, self.sustain = window, warmup, threshold, sustain
        self.baselines = {k: deque(maxlen=window) for k in KEYS}
        self.since = {}
        self.active = {}
        self.signature = {}
        self.boot = None
        self.last_packet_at = None
        self.started = clock()
        self.held = {k: deque(maxlen=window) for k in KEYS}   # readings of the current anomaly
        self.previous = {}                                    # baseline before an accepted new level
        self.flat = {}                                        # key -> (value, since)
        self.heat = deque()                                   # (time, temp, heater) under one heating target
        self.heat_signature = None
        self.ph_recent = deque(maxlen=PH_MEDIAN_N)
        self.doses = []                                       # (pump, pH before, time) of one pump's doses
        self.dose_counters = None
        self.dose_at = {}
        self.heater_at = None                                 # when the heater was last on
        # Per-channel result of the latest consume(): state learning|ok|suspect|alarm|invalid,
        # with the robust score once the baseline exists. The dashboard draws it; it never acts on it.
        self.assessment = {}

    def configure(self, threshold=None, sustain=None, window=None, warmup=None):
        """Apply dashboard settings while running. A new window keeps the newest samples."""
        if threshold is not None:
            self.threshold = float(threshold)
        if sustain is not None:
            self.sustain = float(sustain)
        if warmup is not None:
            self.warmup = int(warmup)
        if window is not None and int(window) != self.window:
            self.window = int(window)
            self.baselines = {k: deque(list(b)[-self.window:], maxlen=self.window) for k, b in self.baselines.items()}
            self.held = {k: deque(list(b)[-self.window:], maxlen=self.window) for k, b in self.held.items()}

    def transition(self, code, active, subsystem, message):
        was_active = code in self.active
        if active == was_active:
            return []
        if active:
            self.active[code] = (subsystem, message)
        else:
            self.active.pop(code, None)
        return [{'v': 1, 'type': 'alert', 'time': datetime.now(timezone.utc).isoformat(),
                 'source': 'pc_detector', 'subsystem': subsystem, 'code': code,
                 'level': 'alarm' if active else 'recovery', 'active': active,
                 'message': message if active else 'Recovered: ' + message}]

    def consume(self, data):
        now = self.clock()
        alerts = []
        self.assessment = {}
        if self.boot != data['boot_id']:
            for code, (subsystem, _) in list(self.active.items()):
                alerts += self.transition(code, False, subsystem, 'Previous boot observation ended; assessing new boot')
            self.boot = data['boot_id']
            self.baselines = {k: deque(maxlen=self.window) for k in KEYS}
            self.signature.clear()
            self.since.clear()
            self.previous.clear()
            self._reset_checks()
        if self.last_packet_at is not None and now - self.last_packet_at >= 5:
            # An unobserved interval isn't evidence of a sustained anomaly.
            # Healthy channels relearn the current operating point after a gap.
            # Keep an already-alarming channel's reference until it recovers.
            self.since.clear()
            for key in KEYS:
                self.held[key].clear()
                if 'anomaly:' + key not in self.active:
                    self.baselines[key].clear()
                    self.previous.pop(key, None)
            self._reset_checks()
        self.last_packet_at = now
        alerts += self.transition('telemetry_stale', False, 'communications', 'Fresh telemetry received')
        current_hardware = set()
        for subsystem, codes in data['faults'].items():
            for fault in codes:
                code = 'hardware:' + subsystem + ':' + fault
                current_hardware.add(code)
                alerts += self.transition(code, True, subsystem, 'Nano reports ' + fault)
        for code, (subsystem, _) in list(self.active.items()):
            if code.startswith('hardware:') and code not in current_hardware:
                alerts += self.transition(code, False, subsystem, 'Nano fault cleared')
        simulated = bool(data.get('simulation'))
        if data['run']['heat'] and data['heater'] > 0:
            self.heater_at = now
        alerts += self._heating(data, now)
        alerts += self._dosing(data, now, simulated)
        for key in KEYS:
            subsystem = NAMES[key]
            alerts += self.transition('invalid:' + key, not data['valid'][key], subsystem, 'Sensor reading invalid')
            alerts += self._stuck(key, data, now, simulated)
            run_key = RUN_KEY[key]
            # In PWM mode motor duty changes are intentional input changes.
            signature = (data['sp_' + key], data['run'][run_key],
                         data['stir_mode'] if key == 'rpm' else '',
                         round(data['motor'], 3) if key == 'rpm' and data['stir_mode'] == 'pwm' else None)
            if self.signature.get(key) != signature:
                self.baselines[key].clear()
                self.since.pop(key, None)
                self.held[key].clear()
                self.previous.pop(key, None)
                self.signature[key] = signature
                alerts += self.transition('anomaly:' + key, False, subsystem, 'Operating target changed; rebuilding baseline')
            if not data['valid'][key]:
                self.since.pop(key, None)
                self.baselines[key].clear()
                self.held[key].clear()
                self.previous.pop(key, None)
                alerts += self.transition('anomaly:' + key, False, subsystem, 'Statistical assessment suspended while sensor invalid')
                self.assessment[key] = {'state': 'invalid', 'score': None}
                continue
            value = data[key] - (data['sp_' + key] or 0)
            baseline = self.baselines[key]
            if len(baseline) < self.warmup:
                baseline.append(value)
                self.assessment[key] = {'state': 'learning', 'score': None}
                continue
            centre = median(baseline)
            mad = median(abs(v - centre) for v in baseline)
            scale = max(1.4826 * mad, NOISE_FLOOR[key])
            score = abs(value - centre) / scale
            anomaly = score > self.threshold
            if anomaly and key in self.previous and self._fits(value, self.previous[key], key):
                # Back at the level from before an accepted shift: that level is normal again.
                baseline = self.baselines[key] = deque(self.previous.pop(key), maxlen=self.window)
                anomaly = False
            if anomaly and key == 'temp' and self._heated_toward(value, centre, baseline[-1], now):
                anomaly = False
            if anomaly and key == 'ph' and self._dosed_toward(value - centre, now):
                anomaly = False
            if anomaly:
                self.since.setdefault(key, now)
                self.held[key].append(value)
                if ('anomaly:' + key in self.active and now - self.since[key] >= ACCEPT_S
                        and self._steady(self.held[key], key)):
                    self.previous[key] = list(baseline)
                    self.baselines[key] = deque(self.held[key], maxlen=self.window)
                    self.held[key].clear()
                    self.since.pop(key)
                    alerts += self.transition('anomaly:' + key, False, subsystem,
                                              f'Reading steady at a new level for {ACCEPT_S} s; taken as the new normal')
                    state = 'ok'
                else:
                    if now - self.since[key] >= self.sustain:
                        alerts += self.transition('anomaly:' + key, True, subsystem,
                                                  f'Robust residual z={score:.1f} exceeds {self.threshold} for {self.sustain:g} s')
                    state = 'alarm' if 'anomaly:' + key in self.active else 'suspect'
            else:
                self.since.pop(key, None)
                self.held[key].clear()
                baseline.append(value)
                alerts += self.transition('anomaly:' + key, False, subsystem, 'Measurement returned to baseline')
                state = 'ok'
            self.assessment[key] = {'state': state, 'score': round(score, 2)}
        return alerts

    def _heated_toward(self, value, centre, last, now):
        """A rise while the heater works, without a jump and no more than HEAT_EXPECT_OVER past the target.
        Values are relative to the target. A rise during an alarm is still judged."""
        if 'anomaly:temp' in self.active or self.heater_at is None or now - self.heater_at > HEAT_EXPECT_S:
            return False
        return value > centre and value <= HEAT_EXPECT_OVER and value - last <= HEAT_EXPECT_STEP

    def _dosed_toward(self, shift, now):
        """A pH shift from the baseline the way the latest dose pushes, within DOSE_EXPECT_S of that dose and no larger
        than DOSE_EXPECT_MAX. A move the other way, a larger one, or one during an alarm is still judged."""
        if 'anomaly:ph' in self.active or not self.dose_at:
            return False
        at, pump = max((at, pump) for pump, at in self.dose_at.items())
        push = -shift if pump == 'acid' else shift
        return now - at <= DOSE_EXPECT_S and 0 < push <= DOSE_EXPECT_MAX

    def _fits(self, value, reference, key):
        """True when value is within the threshold of a baseline's robust spread."""
        centre = median(reference)
        scale = max(1.4826 * median(abs(v - centre) for v in reference), NOISE_FLOOR[key])
        return abs(value - centre) / scale <= self.threshold

    def _steady(self, held, key):
        """The latest STEADY_N anomalous readings sit at one level: no outliers and no ramp."""
        if len(held) < STEADY_N:
            return False
        recent = list(held)[-STEADY_N:]
        half = STEADY_N // 2
        if abs(median(recent[half:]) - median(recent[:half])) > 2 * NOISE_FLOOR[key]:
            return False
        return all(self._fits(v, recent, key) for v in recent)

    def _reset_checks(self):
        self.flat.clear()
        self.heat.clear()
        self.heat_signature = None
        self.ph_recent.clear()
        self.doses.clear()
        self.dose_counters = None
        self.dose_at.clear()
        self.heater_at = None

    def _stuck(self, key, data, now, simulated):
        """A working sensor always varies a little; an identical reading for FLAT_S is stuck.
        Stirring is judged only while the stirrer runs (it reads 0 when stopped)."""
        value = data[key]
        if simulated or not data['valid'][key] or value is None or (key == 'rpm' and not data['run']['stir']):
            self.flat.pop(key, None)
            return self.transition('stuck:' + key, False, NAMES[key], 'Reading changing again')
        held = self.flat.get(key)
        if held is None or held[0] != value:
            self.flat[key] = held = (value, now)
        return self.transition('stuck:' + key, now - held[1] >= FLAT_S, NAMES[key],
                               f'Reading has not changed for {FLAT_S} s; a working sensor always varies a little')

    def _heating(self, data, now):
        """Heater averaging HEAT_NR_DUTY or more for HEAT_NR_S, with the temperature at least HEAT_NR_GAP below target
        throughout, must raise the temperature HEAT_NR_RISE."""
        signature = (data['sp_temp'], data['run']['heat'])
        if signature != self.heat_signature or not data['valid']['temp'] or data['temp'] is None:
            self.heat.clear()
            self.heat_signature = signature
        if data['run']['heat'] and data['valid']['temp'] and data['temp'] is not None:
            self.heat.append((now, data['temp'], data['heater']))
        while len(self.heat) > 1 and self.heat[1][0] <= now - HEAT_NR_S:
            self.heat.popleft()
        if not self.heat or now - self.heat[0][0] < HEAT_NR_S - 0.5:
            return self.transition('no_response:temp', False, NAMES['temp'], 'Heating check restarted')
        start = self.heat[0][0]
        if self.heat_signature[0] is None or min(self.heat_signature[0] - t for _, t, _ in self.heat) < HEAT_NR_GAP:
            return self.transition('no_response:temp', False, NAMES['temp'], f'Temperature within {HEAT_NR_GAP} °C of its target')
        duty = sum(h for _, _, h in self.heat) / len(self.heat)
        before = median(t for at, t, _ in self.heat if at <= start + 10)
        after = median(t for at, t, _ in self.heat if at >= now - 10)
        rise = after - before
        if duty < HEAT_NR_DUTY:
            return self.transition('no_response:temp', False, NAMES['temp'], f'Heater below {HEAT_NR_DUTY * 100:.0f} % on average')
        if rise >= HEAT_NR_RISE:
            return self.transition('no_response:temp', False, NAMES['temp'], 'Temperature rising with the heater')
        return self.transition('no_response:temp', True, NAMES['temp'],
                               f'Heater averaged {duty * 100:.0f} % for {HEAT_NR_S // 60} min but the temperature only '
                               f'went from {before:.2f} to {after:.2f} °C. Check the heater and its supply')

    def _dosing(self, data, now, simulated):
        """DOSE_NR_COUNT doses from one pump within DOSE_NR_SPAN_S must move pH DOSE_NR_MOVE the way that pump
        pushes it. A target change or a loop restart doesn't refill a bottle, so neither resets the count."""
        valid = data['valid']['ph'] and data['ph'] is not None
        alerts = []
        if simulated or not valid:
            self.doses.clear()
            alerts += self.transition('no_response:ph', False, NAMES['ph'], 'Dosing check restarted')
        counters = (data['acid_ms'], data['base_ms'])
        pump = None
        if self.dose_counters is not None:
            if counters[0] > self.dose_counters[0]:
                pump = 'acid'
            elif counters[1] > self.dose_counters[1]:
                pump = 'base'
        self.dose_counters = counters
        if pump and not simulated and valid and self.ph_recent and now - self.dose_at.get(pump, float('-inf')) > DOSE_GAP_S:
            self.doses = [d for d in self.doses if d[0] == pump and now - d[2] <= DOSE_NR_SPAN_S]
            self.doses.append((pump, median(self.ph_recent), now))
            if len(self.doses) >= DOSE_NR_COUNT:
                first, latest = self.doses[-DOSE_NR_COUNT][1], self.doses[-1][1]
                moved = first - latest if pump == 'acid' else latest - first
                way = 'lower' if pump == 'acid' else 'raise'
                alerts += self.transition('no_response:ph', moved < DOSE_NR_MOVE, NAMES['ph'],
                                          f'pH went from {first:.2f} to {latest:.2f} over the last {DOSE_NR_COUNT} {pump} '
                                          f'doses; {pump} should {way} it by at least {DOSE_NR_MOVE}. Check the bottle and tubing'
                                          if moved < DOSE_NR_MOVE else 'pH responding to doses')
        if pump:
            self.dose_at[pump] = now
        if valid:
            self.ph_recent.append(data['ph'])
        if 'no_response:ph' in self.active:
            alerts += self._dosing_cleared(now)
        return alerts

    def _dosing_cleared(self, now):
        """An active no-response alarm clears once pH has moved DOSE_NR_CLEAR times DOSE_NR_MOVE the pump's way since
        the first of the doses it judged (a refilled bottle), or when no dose has come for DOSE_NR_SPAN_S."""
        if not self.doses:
            return self.transition('no_response:ph', False, NAMES['ph'], 'Dosing check restarted')
        if now - self.doses[-1][2] > DOSE_NR_SPAN_S:
            self.doses.clear()
            return self.transition('no_response:ph', False, NAMES['ph'],
                                   f'No dose for {DOSE_NR_SPAN_S // 60} min; dosing check restarted')
        if not self.ph_recent:
            return []
        pump, first = self.doses[-1][0], self.doses[max(0, len(self.doses) - DOSE_NR_COUNT)][1]
        latest = median(self.ph_recent)
        moved = first - latest if pump == 'acid' else latest - first
        if moved < DOSE_NR_CLEAR * DOSE_NR_MOVE:
            return []
        self.doses.clear()
        return self.transition('no_response:ph', False, NAMES['ph'], 'pH responding to doses')

    def tick(self):
        now = self.clock()
        reference = self.started if self.last_packet_at is None else self.last_packet_at
        stale = now - reference >= 5
        if stale:
            # A missing interval must not count as sustained abnormal observation.
            self.since.clear()
        return self.transition('telemetry_stale', stale, 'communications', 'No fresh controller telemetry for 5 s')
