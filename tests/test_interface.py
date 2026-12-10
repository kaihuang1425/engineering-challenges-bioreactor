"""Protocol, liveness, acknowledgement and detector tests; no broker required."""
from copy import deepcopy
import json
import unittest

from interface.protocol import parse_json, validate_telemetry, validate_semantic_command, UINT32
from interface.model import BioreactorModel, Packet
from interface.fault_detector import FaultDetector
from interface.simulator import DemoBioreactor


class Clock:
    def __init__(self): self.now = 0.0
    def __call__(self): return self.now
    def advance(self, seconds=1): self.now += seconds


class InterfaceTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.demo = DemoBioreactor(self.clock)
        self.model = BioreactorModel(self.clock)
        self.model.broker_connected = True
        self.model.gateway_status = 'online'
        self.packet = self.demo.sample()
        self.model.append(self.packet)

    def test_schema_requires_validity_and_never_coerces(self):
        for invalid in (True, '30', float('nan'), float('inf'), 10**400):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                data = deepcopy(self.packet); data['temp'] = invalid
                validate_telemetry(data)
        data = deepcopy(self.packet); data['valid']['temp'] = False
        with self.assertRaises(ValueError): validate_telemetry(data)
        data['temp'] = None
        self.assertIsNone(validate_telemetry(data)['temp'])
        data['acid'] = True
        with self.assertRaises(ValueError): validate_telemetry(data)
        for text in ('{"v":1,"v":1}', '{"temp":NaN}', '[]', '{"temp":Infinity}'):
            with self.assertRaises(ValueError): parse_json(text)

    def test_setpoints_atomic_validation_and_pwm_mode(self):
        bad = [
            {'temp': True}, {'temp': '30'}, {'temp': None}, {'temp': 30, 'ph': 8},
            {'rpm': 1000}, {'unknown': 3}, {}, {'temp': float('nan')}
        ]
        for values in bad:
            with self.subTest(values=values), self.assertRaises(ValueError):
                validate_semantic_command({'action':'setpoints','values':values}, 'pwm')
        validate_semantic_command({'action':'setpoints','values':{'temp':31,'ph':5}}, 'pwm')

    def test_duplicates_and_reorder_do_not_refresh_liveness(self):
        self.clock.advance(3)
        self.assertFalse(self.model.append(deepcopy(self.packet)))
        old = deepcopy(self.packet); old['seq'] = 0
        self.assertFalse(self.model.append(old))
        self.assertEqual(self.model.age(), 3)
        self.clock.advance(3)
        self.assertFalse(self.model.fresh())

    def test_uint32_wrap_and_reboot(self):
        self.model = BioreactorModel(self.clock)
        old = deepcopy(self.packet); old['seq'] = UINT32; old['uptime_ms'] = UINT32 - 500
        self.model.append(old)
        new = deepcopy(old); new['seq'] = 0; new['uptime_ms'] = 499
        self.assertTrue(self.model.append(new))
        reboot = deepcopy(new); reboot['boot_id'] = 'de000002'; reboot['seq'] = 0
        self.assertTrue(self.model.append(reboot))
        self.assertEqual(len(self.model.history), 1)
        delayed = deepcopy(old); delayed['seq'] = 1
        self.assertFalse(self.model.append(delayed))

    def test_command_boot_expiry_and_nano_ack(self):
        command = self.model.build_command({'action':'setpoints','values':{'temp':31}})
        self.assertEqual(command['boot_id'], self.packet['boot_id'])
        self.assertEqual(command['expires_uptime_ms'], (self.packet['uptime_ms']+5000)&UINT32)
        ack = self.demo.apply(command)
        gateway = deepcopy(ack); gateway['source'] = 'gateway'
        self.assertFalse(self.model.receive_ack(gateway))
        wrong_boot = deepcopy(ack); wrong_boot['boot_id'] = 'deadbeef'
        self.assertFalse(self.model.receive_ack(wrong_boot))
        self.assertTrue(self.model.receive_ack(ack))
        event = self.model.drain_events()[0]
        self.assertEqual(event['state'], 'applied')
        self.assertFalse(self.model.receive_ack(ack))

    def test_ack_applied_values_and_execution_time_checked(self):
        command = self.model.build_command({'action':'setpoints','values':{'temp':31}})
        ack = self.demo.apply(command); ack['applied']['sp_temp'] = 32
        self.assertTrue(self.model.receive_ack(ack))
        self.assertEqual(self.model.drain_events()[0]['code'], 'ack_value_mismatch')
        command = self.model.build_command({'action':'idle'})
        ack = self.demo.apply(command); ack['uptime_ms'] = command['expires_uptime_ms']
        self.assertTrue(self.model.receive_ack(ack))
        self.assertEqual(self.model.drain_events()[0]['code'], 'ack_time_mismatch')

    def test_rpm_target_ack_matches_applied_value_while_idle(self):
        command = self.model.build_command({'action':'setpoints','values':{'rpm':1000}})
        ack = self.demo.apply(command)
        self.assertEqual(ack['applied']['sp_rpm'], 1000)
        self.assertEqual(self.demo.sample()['motor'], 0)  # a target never starts the motor
        self.assertTrue(self.model.receive_ack(ack))
        self.assertEqual(self.model.drain_events()[0]['state'], 'applied')

    def test_manual_pwm_is_refused_in_pi_mode(self):
        with self.assertRaises(ValueError):
            self.model.build_command({'action':'stir_pwm','values':{'motor':.5}})

    def test_late_ack_and_empty_rejection_cannot_confirm(self):
        command = self.model.build_command({'action':'idle'})
        ack = self.demo.apply(command)
        self.clock.advance(6)
        self.assertFalse(self.model.receive_ack(ack))
        self.assertEqual(self.model.drain_events()[0]['state'], 'unconfirmed')
        ack['id'] = ''; ack['ok'] = False
        self.assertFalse(self.model.receive_ack(ack))
        ack['source'] = 'gateway'; ack['boot_id'] = ''
        self.assertFalse(self.model.receive_ack(ack))

    def test_matching_sp_echo_does_not_confirm(self):
        command = self.model.build_command({'action':'setpoints','values':{'temp':self.packet['sp_temp']}})
        self.clock.advance()
        self.model.append(self.demo.sample())
        self.assertIn(command['id'], self.model.pending)
        self.clock.advance(6)
        self.model.expire_commands()
        self.assertEqual(self.model.drain_events()[0]['state'], 'unconfirmed')

    def test_expired_command_and_reboot_interrupt(self):
        command = self.model.build_command({'action':'start','target':'heat'})
        self.clock.advance(6)
        self.assertFalse(self.demo.apply(command)['ok'])
        with self.assertRaises(ValueError): self.model.build_command({'action':'idle'})
        reboot = deepcopy(self.packet); reboot['boot_id'] = 'de000002'
        self.model.append(reboot)
        self.assertEqual(self.model.drain_events()[0]['state'], 'interrupted')

    def test_demo_invalid_setpoint_does_not_partially_apply(self):
        command = self.model.build_command({'action':'setpoints','values':{'temp':31}})
        command['values']['ph'] = 8
        self.assertFalse(self.demo.apply(command)['ok'])
        self.assertEqual(self.demo.sp['temp'], 30.0)

    def test_demo_replay_does_not_repeat(self):
        command = self.model.build_command({'action':'setpoints','values':{'rpm':1000}})
        first = self.demo.apply(command)
        self.assertEqual(first, self.demo.apply(command))
        command['values']['rpm'] = 1200
        self.assertFalse(self.demo.apply(command)['ok'])
        self.assertEqual(self.demo.sp['rpm'], 1000)


class DetectorTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.detector = FaultDetector(self.clock)
        self.data = DemoBioreactor(self.clock).sample()
        self.data.update(temp=30, ph=5, rpm=0)

    def sample(self, **changes):
        self.clock.advance()
        self.data.update(changes)
        self.data['seq'] += 1
        return self.detector.consume(deepcopy(self.data))

    def warmup(self):
        for _ in range(10): self.assertFalse(self.sample())

    def test_constant_baseline_sustained_alarm_and_recovery(self):
        self.warmup()
        self.assertFalse(self.sample(temp=34))
        self.assertFalse(self.sample())
        self.assertFalse(self.sample())
        alarms = self.sample()
        self.assertEqual(len(alarms), 1)
        self.assertEqual(alarms[0]['code'], 'anomaly:temp')
        self.assertTrue(alarms[0]['active'])
        self.assertFalse(self.sample())  # no repeated alarm spam
        recovered = self.sample(temp=30)
        self.assertEqual(recovered[0]['level'], 'recovery')

    def test_target_change_restarts_baseline(self):
        self.warmup()
        for _ in range(4): self.sample(temp=34)
        events = self.sample(sp_temp=34)
        self.assertEqual(events[0]['level'], 'recovery')
        self.assertEqual(len(self.detector.baselines['temp']), 1)

    def test_invalid_and_hardware_transitions(self):
        self.data['valid']['ph'] = False; self.data['ph'] = None
        self.data['faults']['heating'] = ['OVERTEMP']
        events = self.sample()
        self.assertEqual({e['code'] for e in events}, {'invalid:ph','hardware:heating:OVERTEMP'})
        self.assertFalse(self.sample())
        self.data['valid']['ph'] = True; self.data['ph'] = 5
        self.data['faults']['heating'] = []
        self.assertTrue(all(e['level']=='recovery' for e in self.sample()))

    def test_missing_samples_do_not_count_toward_sustain(self):
        self.warmup(); self.sample(temp=34)
        self.clock.advance(6)
        self.assertEqual(self.detector.tick()[0]['code'], 'telemetry_stale')
        events = self.sample()
        self.assertEqual([e['code'] for e in events], ['telemetry_stale'])
        self.assertFalse(self.sample())

    def test_assessment_reports_what_the_detector_decided(self):
        self.sample()
        self.assertEqual(self.detector.assessment['temp'], {'state': 'learning', 'score': None})
        for _ in range(9): self.sample()
        self.sample()
        self.assertEqual(self.detector.assessment['temp']['state'], 'ok')
        self.sample(temp=34)
        self.assertEqual(self.detector.assessment['temp']['state'], 'suspect')
        self.assertGreater(self.detector.assessment['temp']['score'], 3.5)
        self.sample(); self.sample(); self.sample()
        self.assertEqual(self.detector.assessment['temp']['state'], 'alarm')
        self.data['valid']['ph'] = False; self.data['ph'] = None
        self.sample()
        self.assertEqual(self.detector.assessment['ph'], {'state': 'invalid', 'score': None})

    def test_no_first_packet_stales(self):
        self.clock.advance(5)
        self.assertEqual(self.detector.tick()[0]['level'], 'alarm')
        self.assertFalse(self.detector.tick())
        self.assertEqual(self.sample()[0]['level'], 'recovery')



class DetectorCheckTests(unittest.TestCase):
    """The 10 Dec additions: a steady new level clears an alarm, stuck readings, heating and dosing with no effect."""
    def setUp(self):
        self.clock = Clock()
        self.detector = FaultDetector(self.clock)
        self.data = DemoBioreactor(self.clock).sample()
        self.data.pop('simulation')  # the stuck and dosing checks skip simulated telemetry
        self.data.update(temp=30, ph=5, rpm=0)
        self.n = 0

    def sample(self, **changes):
        self.clock.advance()
        self.n += 1
        self.data.update(changes)
        self.data['seq'] += 1
        return self.detector.consume(deepcopy(self.data))

    def codes(self, events, active=True):
        return [e['code'] for e in events if e['active'] == active]

    def jitter(self, base, size=0.002):
        return base + (size if self.n % 2 else 0)

    def test_steady_new_level_becomes_normal_and_old_level_is_normal_again(self):
        for _ in range(10): self.sample(temp=self.jitter(30))
        raised, cleared = [], []
        for _ in range(80):
            events = self.sample(temp=self.jitter(31))
            raised += self.codes(events); cleared += [e for e in events if e['code'] == 'anomaly:temp' and not e['active']]
        self.assertIn('anomaly:temp', raised)
        self.assertEqual(len(cleared), 1)
        self.assertIn('taken as the new normal', cleared[0]['message'])
        for _ in range(10): self.assertNotIn('anomaly:temp', self.codes(self.sample(temp=self.jitter(30))))
        self.assertNotIn('anomaly:temp', self.detector.active)

    def test_ramp_is_not_taken_as_a_steady_level(self):
        for _ in range(10): self.sample(temp=self.jitter(30))
        for i in range(90): self.sample(temp=31 + 0.03 * i)
        self.assertIn('anomaly:temp', self.detector.active)

    def test_stuck_reading_alarms_after_30_s_and_clears_when_it_moves(self):
        events = []
        for _ in range(29): events += self.sample()
        self.assertNotIn('stuck:temp', self.codes(events))
        events = self.sample() + self.sample()
        self.assertIn('stuck:temp', self.codes(events))
        self.assertIn('stuck:ph', self.codes(events))
        self.assertNotIn('stuck:rpm', self.codes(events))  # the stirrer is stopped, so 0 rpm is expected
        self.assertIn('stuck:temp', self.codes(self.sample(temp=30.01), active=False))

    def test_simulated_telemetry_skips_stuck_and_dosing_checks(self):
        self.data['simulation'] = True
        events = []
        for i in range(60): events += self.sample(acid_ms=500 * (i // 20) + (500 if i % 20 else 0))
        self.assertFalse([c for c in self.codes(events) if c.startswith(('stuck', 'no_response:ph'))])

    def heat(self, rise_per_s):
        self.data['run'] = dict(self.data['run'], heat=True)
        events = []
        for i in range(130): events += self.sample(temp=self.jitter(25 + rise_per_s * i, 0.01), heater=0.6, sp_temp=30)
        return events

    def test_heater_with_no_temperature_rise_alarms_after_2_min(self):
        self.assertIn('no_response:temp', self.codes(self.heat(0.0)))

    def test_heater_that_warms_the_water_does_not_alarm(self):
        self.assertNotIn('no_response:temp', self.codes(self.heat(0.03)))

    def dose(self, ph_after_each, restart_between=False):
        self.data['run'] = dict(self.data['run'], ph=True, stir=True)
        self.data.update(rpm=500, sp_ph=5.0, ph=7.0)
        events, acid = [], 0
        for n in range(3):
            for _ in range(8): events += self.sample(ph=self.jitter(self.data['ph'], 0.004))
            acid += 489; events += self.sample(acid_ms=acid)
            acid += 11; events += self.sample(acid_ms=acid)  # one 0.5 s dose seen in two packets
            if restart_between and n == 0:
                self.data['run'] = dict(self.data['run'], ph=False); events += self.sample()
                self.data['run'] = dict(self.data['run'], ph=True); events += self.sample()
            self.data['ph'] = ph_after_each(self.data['ph'])
        return events

    def test_three_doses_with_no_ph_change_alarm_even_after_a_loop_restart(self):
        events = self.dose(lambda ph: ph, restart_between=True)
        alarms = [e for e in events if e['code'] == 'no_response:ph' and e['active']]
        self.assertEqual(len(alarms), 1)
        self.assertIn('acid doses', alarms[0]['message'])

    def test_doses_that_move_ph_do_not_alarm(self):
        self.assertNotIn('no_response:ph', self.codes(self.dose(lambda ph: ph - 0.05)))

    def test_dose_alarm_clears_when_the_loop_stops_dosing(self):
        self.dose(lambda ph: ph)
        self.assertIn('no_response:ph', self.detector.active)
        events = []
        for _ in range(240): events += self.sample(ph=self.jitter(7.0, 0.004))
        self.assertIn('no_response:ph', self.detector.active)  # 4 min without a dose: still judged
        for _ in range(70): events += self.sample(ph=self.jitter(7.0, 0.004))
        cleared = [e for e in events if e['code'] == 'no_response:ph' and not e['active']]
        self.assertEqual(len(cleared), 1)
        self.assertIn('No dose for 5 min', cleared[0]['message'])

    def test_dose_alarm_clears_when_ph_moves_after_a_refill(self):
        self.dose(lambda ph: ph)
        self.assertIn('no_response:ph', self.detector.active)
        events = []
        for _ in range(4): events += self.sample(ph=self.jitter(6.97, 0.004))  # 0.03: not yet twice the limit
        self.assertIn('no_response:ph', self.detector.active)
        for _ in range(4): events += self.sample(ph=self.jitter(6.9, 0.004))
        cleared = [e for e in events if e['code'] == 'no_response:ph' and not e['active']]
        self.assertEqual([e['message'] for e in cleared], ['Recovered: pH responding to doses'])

    def ph_after_dose(self, shift, wait=0, pump='acid'):
        """Steady pH 7.0 while dosing toward 5.0, one dose, `wait` s later a step of `shift`; returns the pH alarms."""
        self.data['run'] = dict(self.data['run'], ph=True, stir=True)
        self.data.update(rpm=500, sp_ph=5.0)
        for _ in range(15): self.sample(ph=self.jitter(7.0, 0.004))
        self.sample(**{pump + '_ms': self.data[pump + '_ms'] + 500})
        for _ in range(wait): self.sample(ph=self.jitter(7.0, 0.004))
        events = []
        for _ in range(10): events += self.sample(ph=self.jitter(7.0 + shift, 0.004))
        return [c for c in self.codes(events) if c == 'anomaly:ph']

    def test_ph_moving_the_way_a_dose_pushes_does_not_alarm(self):
        self.assertEqual(self.ph_after_dose(-0.1), [])
        self.assertNotIn('anomaly:ph', self.detector.active)

    def test_base_dose_allows_a_rise_not_a_fall(self):
        self.assertEqual(self.ph_after_dose(+0.1, pump='base'), [])
        self.setUp()
        self.assertEqual(self.ph_after_dose(-0.1, pump='base'), ['anomaly:ph'])

    def test_ph_moving_against_a_dose_still_alarms(self):
        self.assertEqual(self.ph_after_dose(+0.1), ['anomaly:ph'])

    def test_ph_moving_more_than_a_dose_could_still_alarms(self):
        self.assertEqual(self.ph_after_dose(-0.5), ['anomaly:ph'])

    def test_ph_moving_long_after_the_last_dose_still_alarms(self):
        self.assertEqual(self.ph_after_dose(-0.1, wait=40), ['anomaly:ph'])

    def test_heater_holding_the_target_does_not_alarm(self):
        self.data['run'] = dict(self.data['run'], heat=True)
        events = []
        for _ in range(200): events += self.sample(temp=self.jitter(29.8, 0.01), heater=0.45, sp_temp=30)
        self.assertNotIn('no_response:temp', self.codes(events))

if __name__ == '__main__': unittest.main()
