"""Demo acceptance scenarios with virtual time; no external broker or hardware."""
import unittest

from interface.fault_detector import FaultDetector
from interface.protocol import validate_telemetry
from interface.simulator import DemoBioreactor


class Clock:
    def __init__(self): self.now = 0.0
    def __call__(self): return self.now
    def advance(self, seconds=1.0): self.now += seconds


class DemoReadinessTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.demo = DemoBioreactor(self.clock)
        self.detector = FaultDetector(self.clock)
        self.command_counter = 0

    def command(self, action, target=None, values=None, demo=None):
        demo = demo or self.demo
        self.command_counter += 1
        message = {'v': 1, 'type': 'command', 'id': 'demo-' + str(self.command_counter),
                   'boot_id': demo.boot_id, 'expires_uptime_ms': (demo.uptime() + 5000) & 0xFFFFFFFF,
                   'action': action}
        if target is not None: message['target'] = target
        if values is not None: message['values'] = values
        return demo.apply(message)

    def sample(self, seconds=1):
        self.clock.advance(seconds)
        packet = self.demo.sample()
        validate_telemetry(packet)
        return packet, self.detector.consume(packet)

    def start_all(self, demo=None):
        self.assertTrue(self.command('start', target='all', demo=demo)['ok'])  # stirring runs to its 800 rpm target

    def test_stirring_pi_holds_each_target_within_brief(self):
        self.assertTrue(self.command('start', target='stir')['ok'])
        for _ in range(20): packet, _ = self.sample()
        self.assertEqual(packet['stir_mode'], 'pi')
        self.assertLess(abs(packet['rpm'] - 800), 20)
        self.assertTrue(self.command('setpoints', values={'rpm': 1200})['ok'])
        for _ in range(20): packet, _ = self.sample()
        self.assertEqual(packet['sp_rpm'], 1200)
        self.assertLess(abs(packet['rpm'] - 1200), 20)
        self.assertFalse(self.command('stir_pwm', values={'motor': .5})['ok'])

    def test_healthy_five_minute_run_has_no_spurious_alarm(self):
        self.start_all()
        alerts = []
        for _ in range(300):
            packet, events = self.sample()
            alerts.extend(events)
        self.assertEqual(alerts, [])
        self.assertLess(abs(packet['temp'] - packet['sp_temp']), .5)
        self.assertGreater(packet['rpm'], 700)
        self.assertGreater(packet['acid_ms'], 0)
        self.assertEqual(packet['faults'], {k: [] for k in ('heating','ph','stirring','system')})

    def test_temperature_spike_alarm_and_recovery_after_warmup(self):
        for _ in range(11): self.sample()
        self.demo.temp_spike = True
        alerts = []
        for _ in range(4): alerts.extend(self.sample()[1])
        self.assertEqual([(a['code'],a['level']) for a in alerts], [('anomaly:temp','alarm')])
        self.assertEqual(self.sample()[1], [])
        self.demo.temp_spike = False
        recovered = self.sample()[1]
        self.assertEqual([(a['code'],a['level']) for a in recovered], [('anomaly:temp','recovery')])
        self.assertFalse(self.demo.run['heat'])

    def test_invalid_ph_stops_active_dose_then_latches_until_reset(self):
        self.start_all()
        for _ in range(400):
            packet, _ = self.sample(.05)
            if packet['acid']:
                break
        self.assertEqual(packet['acid'], 1)
        self.demo.invalid_sensor = 'ph'
        packet = self.demo.sample()
        self.assertIsNone(packet['ph'])
        self.assertEqual((packet['acid'], packet['base']), (0, 0))
        used = packet['acid_ms']
        self.clock.advance(3.1)
        packet = self.demo.sample()
        self.assertIn('sensor_invalid', packet['faults']['ph'])
        self.assertFalse(packet['run']['ph'])
        self.assertEqual(packet['acid_ms'], used)
        self.demo.invalid_sensor = None
        self.assertFalse(self.command('start', target='ph')['ok'])
        self.assertTrue(self.command('reset_faults', target='ph')['ok'])
        packet = self.demo.sample()
        self.assertTrue(packet['valid']['ph'])
        self.assertEqual(packet['faults']['ph'], [])
        self.assertFalse(packet['run']['ph'])
        self.assertEqual(packet['acid_ms'], used)
        self.assertTrue(self.command('start', target='ph')['ok'])
        self.clock.advance(0.9)  # a restart waits the 1 s start wait again
        self.assertEqual(self.demo.sample()['acid_ms'], used)

    def test_pulses_do_not_wait_for_mixing_and_preserve_actual_on_time(self):
        self.assertTrue(self.command('start', target='ph')['ok'])
        self.clock.advance(0.9)
        self.assertEqual(self.demo.sample()['acid_ms'], 0)  # still in the 1 s start wait
        self.clock.advance(1.1)  # first pulse runs 1.0-2.0 s
        packet = self.demo.sample()
        self.assertFalse(packet['mixing'])  # the stirrer was never started
        self.assertEqual(packet['acid_ms'], 1000)
        self.assertEqual(packet['acid'], 0)
        self.clock.advance(9)
        self.assertEqual(self.demo.sample()['acid_ms'], 1000)  # 10 s idle after the pulse (next at 12 s)
        self.clock.advance(2)
        self.assertEqual(self.demo.sample()['acid_ms'], 2000)
        self.assertTrue(self.command('idle', target='all')['ok'])
        self.assertTrue(self.command('reset_faults', target='all')['ok'])
        self.assertEqual(self.demo.sample()['acid_ms'], 2000)

    def test_invalid_ph_does_not_block_unrelated_heating_start(self):
        self.demo.invalid_sensor = 'ph'
        self.assertTrue(self.command('start', target='heat')['ok'])
        self.assertFalse(self.command('start', target='ph')['ok'])
        packet = self.demo.sample()
        self.assertTrue(packet['run']['heat'])
        self.assertFalse(packet['run']['ph'])

    def test_overtemperature_stops_heater_and_reset_does_not_restart(self):
        self.assertTrue(self.command('start', target='heat')['ok'])
        # 35.0 C plus the 2 C demo spike reads 37 C: over the 36.5 C cutoff.
        # Without the spike 35.0 C is under the 35.5 C reset level.
        self.demo.values['temp'] = 35.0
        self.demo.temp_spike = True
        packet = self.demo.sample()
        self.assertIn('over_temperature', packet['faults']['heating'])
        self.assertEqual(packet['heater'], 0)
        self.assertFalse(packet['run']['heat'])
        self.assertFalse(self.command('reset_faults', target='heat')['ok'])
        self.demo.temp_spike = False
        self.assertFalse(self.command('start', target='heat')['ok'])
        self.assertTrue(self.command('reset_faults', target='heat')['ok'])
        self.assertFalse(self.demo.sample()['run']['heat'])
        self.assertTrue(self.command('start', target='heat')['ok'])

    def test_heating_follows_final_pi_control(self):
        # Gains and clamp from the heating team's FinalPIControl.txt; the cutoff matches config.h.
        self.assertEqual((self.demo.HEAT_CUTOFF, self.demo.sp['temp']), (36.5, 30.0))
        self.assertTrue(self.command('start', target='heat')['ok'])
        for _ in range(240):
            packet, _ = self.sample()
            self.assertLessEqual(packet['heater'], 0.6)
            self.assertLessEqual(self.demo.heat_integral, 0.12 + 1e-9)
        self.assertAlmostEqual(packet['temp'], 30.0, delta=0.3)
        self.assertEqual(packet['faults']['heating'], [])
        self.demo.values['temp'] = 31.5   # more than 1.2 C above target: integral dropped, heater rests
        packet, _ = self.sample()
        self.assertEqual((self.demo.heat_integral, packet['heater']), (0.0, 0))

    def test_top_of_the_range_is_held_without_tripping_the_cutoff(self):
        # The module asks for any target from 25 to 35 C, held within 0.5 C.
        self.assertFalse(self.command('setpoints', values={'temp': 35.1})['ok'])
        self.assertTrue(self.command('setpoints', values={'temp': 35})['ok'])
        self.assertTrue(self.command('start', target='heat')['ok'])
        for second in range(900):
            packet, _ = self.sample()
            self.assertEqual(packet['faults']['heating'], [])
            if second >= 600:
                self.assertAlmostEqual(packet['temp'], 35.0, delta=0.5)

    def test_raw_sensor_signals_follow_calibration_file(self):
        from interface.calibration import celsius_from_ohms, load
        cal, _ = load()
        diagnostics = self.sample()[0]['diagnostics']
        self.assertAlmostEqual(celsius_from_ohms(diagnostics['temp_ohm'], cal), self.demo.raw_temp(), delta=0.01)
        self.assertGreater(diagnostics['ph_mv'], cal['PH_MV4'])

    def test_pause_does_not_freeze_local_model_or_create_false_transition(self):
        other = DemoBioreactor(self.clock)
        self.start_all()
        self.start_all(other)
        for _ in range(11):
            self.sample(); other.sample()
        self.demo.pause = True
        self.clock.advance(6)
        alerts = self.detector.tick()
        self.assertEqual([(a['code'],a['level']) for a in alerts], [('telemetry_stale','alarm')])
        for _ in range(14):
            self.clock.advance(1)
            other.sample()
        resumed = self.demo.sample()
        reference = other.sample()
        self.assertAlmostEqual(resumed['temp'], reference['temp'], places=2)
        self.assertEqual(resumed['acid_ms'], reference['acid_ms'])
        events = self.detector.consume(resumed)
        self.assertEqual([(a['code'],a['level']) for a in events], [('telemetry_stale','recovery')])
        self.assertEqual(len(self.detector.baselines['temp']), 1)
        self.demo.pause = False
        for _ in range(15):
            self.assertEqual(self.sample()[1], [])

    def test_gap_without_housekeeping_does_not_fake_sustained_anomaly(self):
        for _ in range(11): self.sample()
        self.demo.temp_spike = True
        self.sample()
        self.clock.advance(6)
        events = self.detector.consume(self.demo.sample())
        self.assertFalse(any(a['code']=='anomaly:temp' and a['active'] for a in events))

    def test_pause_preserves_existing_alarm_until_fresh_recovery_evidence(self):
        for _ in range(11): self.sample()
        self.demo.temp_spike = True
        for _ in range(4): self.sample()
        self.assertIn('anomaly:temp', self.detector.active)
        self.clock.advance(6); self.detector.tick()
        events = self.detector.consume(self.demo.sample())
        self.assertFalse(any(a['code']=='anomaly:temp' and not a['active'] for a in events))
        self.demo.temp_spike = False
        events = self.sample()[1]
        self.assertTrue(any(a['code']=='anomaly:temp' and not a['active'] for a in events))


if __name__ == '__main__': unittest.main()
