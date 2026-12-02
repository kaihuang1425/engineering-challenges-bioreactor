"""Advisory fault detection. Never publishes actuator commands.

Robust residual z scores use the preceding accepted baseline, not the current
sample. Ten samples warm up; a flat baseline uses explicit sensor noise floors.
Anomalies aren't learned into the baseline. Legitimate setpoint/mode/run changes
restart the relevant baseline. Firmware faults and invalid readings are immediate.
"""
from collections import deque
from datetime import datetime, timezone
from statistics import median
import time

KEYS = ('temp', 'ph', 'rpm')
NAMES = {'temp': 'temperature', 'ph': 'pH', 'rpm': 'stirring'}
NOISE_FLOOR = {'temp': 0.10, 'ph': 0.02, 'rpm': 5.0}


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
        if self.last_packet_at is not None and now - self.last_packet_at >= 5:
            # An unobserved interval isn't evidence of a sustained anomaly.
            # Healthy channels relearn the current operating point after a gap.
            # Keep an already-alarming channel's reference until it recovers.
            self.since.clear()
            for key in KEYS:
                if 'anomaly:' + key not in self.active:
                    self.baselines[key].clear()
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
        for key in KEYS:
            subsystem = NAMES[key]
            alerts += self.transition('invalid:' + key, not data['valid'][key], subsystem, 'Sensor reading invalid')
            run_key = {'temp': 'heat', 'ph': 'ph', 'rpm': 'stir'}[key]
            # In PWM mode motor duty changes are intentional input changes.
            signature = (data['sp_' + key], data['run'][run_key],
                         data['stir_mode'] if key == 'rpm' else '',
                         round(data['motor'], 3) if key == 'rpm' and data['stir_mode'] == 'pwm' else None)
            if self.signature.get(key) != signature:
                self.baselines[key].clear()
                self.since.pop(key, None)
                self.signature[key] = signature
                alerts += self.transition('anomaly:' + key, False, subsystem, 'Operating target changed; rebuilding baseline')
            if not data['valid'][key]:
                self.since.pop(key, None)
                self.baselines[key].clear()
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
            if anomaly:
                self.since.setdefault(key, now)
                if now - self.since[key] >= self.sustain:
                    alerts += self.transition('anomaly:' + key, True, subsystem,
                                              f'Robust residual z={score:.1f} exceeds {self.threshold} for {self.sustain:g} s')
                state = 'alarm' if 'anomaly:' + key in self.active else 'suspect'
            else:
                self.since.pop(key, None)
                baseline.append(value)
                alerts += self.transition('anomaly:' + key, False, subsystem, 'Measurement returned to baseline')
                state = 'ok'
            self.assessment[key] = {'state': state, 'score': round(score, 2)}
        return alerts

    def tick(self):
        now = self.clock()
        reference = self.started if self.last_packet_at is None else self.last_packet_at
        stale = now - reference >= 5
        if stale:
            # A missing interval must not count as sustained abnormal observation.
            self.since.clear()
        return self.transition('telemetry_stale', stale, 'communications', 'No fresh controller telemetry for 5 s')
