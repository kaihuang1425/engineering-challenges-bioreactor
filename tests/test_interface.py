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


if __name__ == '__main__': unittest.main()
