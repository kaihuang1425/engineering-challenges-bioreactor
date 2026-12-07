"""Broker-free demo Nano with synthetic plant dynamics and local interlocks.

The timing/state behaviour mirrors the demo-relevant firmware: targets don't
start outputs, pH waits for mixing, doses are 500 ms with 10 s between doses,
sensor/temperature faults latch, and resets don't restart anything. Heating
uses the PI and cutoff from the heating team's FinalPIControl.txt. Stirring
uses the firmware's RPM loop: feedforward plus PI, integral clamped and held
while the output saturates. Raw sensor signals (thermistor mV/ohms, pH probe
mV) come from firmware/bioreactor_main/calibration.h, so the Calibrate page
works on mock data. The plant model is illustrative; it doesn't calibrate or
validate real hardware.
"""
import math
import time
from copy import deepcopy
from collections import OrderedDict

from interface import calibration
from interface.protocol import UINT32, validate_semantic_command

GROUP = {'heat': 'heating', 'ph': 'ph', 'stir': 'stirring'}
SENSOR = {'heat': 'temp', 'ph': 'ph', 'stir': 'rpm'}


class DemoBioreactor:
    # Heating constants match firmware/bioreactor_main/config.h (FinalPIControl.txt).
    HEAT_CUTOFF = 33.5
    HEAT_RESET_BELOW = 32.5
    HEAT_KP = 0.22            # duty per degree C (22 %/C)
    HEAT_KI = 0.0008          # duty per degree C second (0.08 %/(C s))
    HEAT_UNWIND = 3.0
    HEAT_BAND = 1.2
    HEAT_INTEGRAL_MAX = 0.12
    HEAT_MAX_DUTY = 0.6
    SPIKE_C = 2.0             # demo sensor spike: clearly anomalous, still under the cutoff
    PH_SETTLE_S = 15.0
    PH_PULSE_S = 0.5
    PH_MIX_S = 10.0
    PH_DOSE_LIMIT_MS = 60000
    # Stirring constants match firmware/bioreactor_main/config.h.
    STIR_FF_INTERCEPT = 21.5
    STIR_FF_SLOPE = 0.1
    STIR_KP = 0.035
    STIR_KI = 0.12
    STIR_MAX_INTEGRAL = 120.0
    STIR_MIN_RUN_PWM = 32
    STIR_RPM_PER_DUTY = 1600.0  # Illustrative plant gain, not a measured motor curve.

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.started = clock()
        self.previous = self.started
        self.boot_id = 'de000001'
        self.seq = 0
        self.sp = {'temp': 30.0, 'ph': 5.0, 'rpm': 800.0}
        self.values = {'temp': 28.5, 'ph': 5.3, 'rpm': 0.0}
        self.cal, _ = calibration.load()
        self.run = {'heat': False, 'ph': False, 'stir': False}
        self.motor = 0.0  # Actual motor duty, 0..1, from the RPM loop.
        self.stir_integral = 0.0
        self.heater = 0.0
        self.heat_integral = 0.0
        self.acid = self.base = 0
        self._acid_ms = self._base_ms = 0.0
        self.ph_next_at = self.started
        self.ph_off_at = self.started
        self.ph_was_mixing = False
        self.ph_bad_since = None
        self.faults = {k: set() for k in ('heating', 'ph', 'stirring', 'system')}
        self.cache = OrderedDict()
        self._invalid_sensor = None
        self._temp_spike = False
        self.pause = False  # Suppresses transport only; local evolution catches up.

    @property
    def acid_ms(self):
        return int(round(self._acid_ms)) & UINT32

    @property
    def base_ms(self):
        return int(round(self._base_ms)) & UINT32

    @property
    def invalid_sensor(self):
        return self._invalid_sensor

    @invalid_sensor.setter
    def invalid_sensor(self, sensor):
        if sensor not in (None, 'temp', 'ph', 'rpm'):
            raise ValueError('Unknown simulated sensor')
        self._advance()
        self._invalid_sensor = sensor
        self._update_outputs(self.previous)

    @property
    def temp_spike(self):
        return self._temp_spike

    @temp_spike.setter
    def temp_spike(self, enabled):
        self._advance()
        self._temp_spike = bool(enabled)
        self._update_outputs(self.previous)

    def uptime(self):
        return int((self.clock() - self.started) * 1000) & UINT32

    def raw_temp(self):
        return self.values['temp'] + (self.SPIKE_C if self._temp_spike else 0.0)

    def valid(self, sensor):
        return sensor != self._invalid_sensor and math.isfinite(self.values[sensor])

    def mixing(self):
        return (self.run['stir'] and self.valid('rpm') and
                not self.faults['stirring'] and self.values['rpm'] > 1.0)

    def _trip(self, target, code):
        self.faults[GROUP[target]].add(code)
        self.run[target] = False
        if target == 'heat':
            self.heater = self.heat_integral = 0.0
        elif target == 'ph':
            self.acid = self.base = 0
            self.ph_was_mixing = False

    def _update_outputs(self, now):
        # Fault checks still run while subsystems are idle.
        if not self.valid('temp'):
            self._trip('heat', 'sensor_invalid')
        elif self.raw_temp() >= self.HEAT_CUTOFF:
            self._trip('heat', 'over_temperature')
        if not self.valid('ph'):
            self.acid = self.base = 0
            if self.ph_bad_since is None:
                self.ph_bad_since = now
            if now - self.ph_bad_since >= 3.0 - 1e-8:
                self._trip('ph', 'sensor_invalid')
        else:
            self.ph_bad_since = None
        if self.acid_ms >= self.PH_DOSE_LIMIT_MS or self.base_ms >= self.PH_DOSE_LIMIT_MS:
            self._trip('ph', 'dose_limit')

        if not self.run['heat'] or self.faults['heating'] or not self.valid('temp'):
            self.heater = 0.0
        else:
            error = self.sp['temp'] - self.raw_temp()
            self.heater = min(self.HEAT_MAX_DUTY, max(0.0, self.HEAT_KP * error + self.heat_integral))

        mixing = self.mixing()
        if self.run['ph'] and mixing:
            if not self.ph_was_mixing:
                self.ph_next_at = max(self.ph_next_at, now + self.PH_SETTLE_S)
            self.ph_was_mixing = True
        else:
            self.ph_was_mixing = False
        if self.acid or self.base:
            if now >= self.ph_off_at - 1e-8:
                self.acid = self.base = 0
        if not (self.run['ph'] and mixing and self.valid('ph')) or self.faults['ph']:
            self.acid = self.base = 0
            return
        if self.acid or self.base or now < self.ph_next_at - 1e-8:
            return
        self.acid = int(self.values['ph'] > self.sp['ph'] + 0.2)
        self.base = int(self.values['ph'] < self.sp['ph'] - 0.2)
        if self.acid or self.base:
            used = self.acid_ms if self.acid else self.base_ms
            duration = min(self.PH_PULSE_S, (self.PH_DOSE_LIMIT_MS - used) / 1000)
            self.ph_off_at = now + duration
            self.ph_next_at = self.ph_off_at + self.PH_MIX_S

    def _stir_control(self, dt):
        """Feedforward plus PI on measured RPM, as in firmware stirControl()."""
        if not self.run['stir'] or self.faults['stirring']:
            self.motor = 0.0
            return
        target = self.sp['rpm']
        error = target - self.values['rpm']
        feedforward = min(255.0, self.STIR_FF_INTERCEPT + self.STIR_FF_SLOPE * target)
        proportional = self.STIR_KP * error
        tentative = feedforward + proportional + self.stir_integral
        saturating_high = tentative >= 255 and error > 0
        saturating_low = tentative <= self.STIR_MIN_RUN_PWM and error < 0
        if not (saturating_high or saturating_low):
            self.stir_integral = max(-self.STIR_MAX_INTEGRAL, min(self.STIR_MAX_INTEGRAL,
                                     self.stir_integral + self.STIR_KI * error * dt))
        pwm = max(self.STIR_MIN_RUN_PWM, min(255, round(feedforward + proportional + self.stir_integral)))
        self.motor = pwm / 255

    def _advance(self):
        """Evolve in small steps, including elapsed time with telemetry paused."""
        now = self.clock()
        self._update_outputs(self.previous)
        while now - self.previous > 1e-8:
            dt = min(0.05, now - self.previous)
            self._stir_control(dt)
            self.values['temp'] += (self.heater * 0.12 - (self.values['temp'] - 25) * 0.003) * dt
            self.values['rpm'] += (self.motor * self.STIR_RPM_PER_DUTY - self.values['rpm']) * (1 - math.exp(-dt / 1.5))
            self.values['ph'] += (self.base - self.acid) * 0.005 * dt
            self._acid_ms += self.acid * dt * 1000
            self._base_ms += self.base * dt * 1000
            if self.run['heat'] and not self.faults['heating']:
                # Anti-windup from FinalPIControl.txt: integrate near the target, unwind
                # three times faster above it, drop the integral once well above it.
                error = self.sp['temp'] - self.raw_temp()
                if abs(error) <= self.HEAT_BAND:
                    gain = self.HEAT_KI if error >= 0 else self.HEAT_KI * self.HEAT_UNWIND
                    self.heat_integral = min(self.HEAT_INTEGRAL_MAX, max(0.0, self.heat_integral + gain * error * dt))
                elif error < -self.HEAT_BAND:
                    self.heat_integral = 0.0
            self.previous += dt
            self._update_outputs(self.previous)

    def sample(self):
        self._advance()
        self.seq = (self.seq + 1) & UINT32
        readings = {k: round(v, 3) for k, v in self.values.items()}
        readings['temp'] = round(self.raw_temp(), 3)
        valid = {k: self.valid(k) for k in self.values}
        for key in valid:
            if not valid[key]:
                readings[key] = None
        motor = self.motor if self.run['stir'] and not self.faults['stirring'] else 0.0
        return {'v': 1, 'type': 'telemetry', 'device_id': 'group31-nano',
                'boot_id': self.boot_id, 'seq': self.seq, 'uptime_ms': self.uptime(),
                **readings, 'valid': valid, 'sp_temp': self.sp['temp'], 'sp_ph': self.sp['ph'], 'sp_rpm': self.sp['rpm'],
                'heater': round(self.heater, 4), 'motor': round(motor, 4), 'acid': self.acid, 'base': self.base,
                'acid_ms': self.acid_ms, 'base_ms': self.base_ms,
                'run': self.run.copy(), 'mixing': self.mixing(), 'stir_mode': 'pi', 'simulation': True,
                'configured': {'heat': True, 'ph': True, 'stir': True},
                'faults': {k: sorted(v) for k, v in self.faults.items()},
                'diagnostics': self.diagnostics(valid)}

    def diagnostics(self, valid):
        """Raw sensor signals as the Nano reports them, for the Calibrate page."""
        out = {'raw_temp': None, 'temp_mv': None, 'temp_ohm': None, 'ph_mv': None,
               'stir_integral_pwm': round(self.stir_integral, 3)}
        if valid['temp']:
            ohms = calibration.ohms_for_celsius(self.raw_temp(), self.cal)
            out.update(raw_temp=round(self.raw_temp(), 3), temp_ohm=round(ohms, 1),
                       temp_mv=round(calibration.divider_mv(ohms, self.cal), 1))
        if valid['ph']:
            out['ph_mv'] = round(calibration.ph_mv(self.values['ph'], self.cal), 1)
        return out

    def _can_start(self, target):
        return (not self.faults[GROUP[target]] and self.valid(SENSOR[target]) and
                (target != 'heat' or self.raw_temp() < self.HEAT_CUTOFF) and
                (target != 'ph' or max(self.acid_ms, self.base_ms) < self.PH_DOSE_LIMIT_MS))

    def _can_reset(self, target):
        return (not self.run[target] and self.valid(SENSOR[target]) and
                (target != 'heat' or 'over_temperature' not in self.faults['heating'] or self.raw_temp() < self.HEAT_RESET_BELOW) and
                (target != 'ph' or max(self.acid_ms, self.base_ms) < self.PH_DOSE_LIMIT_MS))

    def apply(self, command):
        self._advance()
        cached = self.cache.get(command['id'])
        if command['boot_id'] == self.boot_id and cached and cached[0] == command:
            return deepcopy(cached[1])
        ok, code, message = True, 'applied', 'Applied by simulated Nano'
        try:
            if command['boot_id'] != self.boot_id:
                raise ValueError('Controller boot changed')
            if cached:
                raise ValueError('Duplicate command ID with changed body')
            remaining = (command['expires_uptime_ms'] - self.uptime()) & UINT32
            if not 0 < remaining <= 10000:
                raise ValueError('Command expired')
            semantic = {k: command[k] for k in ('action', 'target', 'values') if k in command}
            validate_semantic_command(semantic, 'pi')
            action = command['action']
            targets = ('heat', 'ph', 'stir') if command.get('target', 'all') == 'all' else (command['target'],)
            if action == 'setpoints':
                # A running loop keeps its integral term, as in the firmware.
                self.sp.update(command['values'])
            elif action == 'start':
                if not all(self._can_start(target) for target in targets):
                    raise ValueError('Target has invalid inputs or a latched fault; restore, idle and reset first')
                for target in targets:
                    if not self.run[target]:
                        self.run[target] = True
                        if target == 'ph':
                            self.ph_next_at = self.previous + self.PH_SETTLE_S
                            self.ph_was_mixing = False
                        elif target == 'heat':
                            self.heat_integral = 0.0
                        elif target == 'stir':
                            self.stir_integral = 0.0
            elif action == 'idle':
                for target in targets:
                    self.run[target] = False
                    if target == 'heat':
                        self.heat_integral = 0.0
                    if target == 'ph':
                        self.ph_was_mixing = False
                    if target == 'stir':
                        self.stir_integral = 0.0
                        self.motor = 0.0
            elif action == 'reset_faults':
                if not all(self._can_reset(target) for target in targets):
                    raise ValueError('Idle each target and resolve its underlying fault before resetting')
                for target in targets:
                    self.faults[GROUP[target]].clear()
            self._update_outputs(self.previous)
        except ValueError as exc:
            ok, code, message = False, 'rejected', str(exc)
        ack = {'v': 1, 'type': 'ack', 'source': 'nano', 'device_id': 'group31-nano',
               'boot_id': self.boot_id, 'id': command['id'], 'ok': ok, 'code': code,
               'message': message, 'uptime_ms': self.uptime(),
               'applied': {'sp_temp': self.sp['temp'], 'sp_ph': self.sp['ph'], 'sp_rpm': self.sp['rpm'],
                           'motor': round(self.motor, 4)}}
        if not cached:
            self.cache[command['id']] = (deepcopy(command), deepcopy(ack))
            if len(self.cache) > 16:
                self.cache.popitem(last=False)
        return ack
