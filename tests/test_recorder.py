import asyncio
import csv
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from interface.model import Packet
from interface.mqtt_bridge import DashboardService
from interface.recorder import COLUMNS, RETRY_S, Recorder
from interface.settings import Settings
from interface.simulator import DemoBioreactor

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    with open(path, newline='', encoding='utf-8') as fh:
        return list(csv.DictReader(fh))


class RecorderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name) / 'readings'
        self.now = 0.0
        self.recorder = Recorder(self.folder, clock=lambda: self.now)
        self.rig = DemoBioreactor()

    def tearDown(self):
        self.recorder.close()
        self.tmp.cleanup()

    def files(self):
        return sorted(self.folder.glob('*.csv'))

    def test_each_reading_is_on_disk_before_the_file_is_closed(self):
        sample = self.rig.sample()
        self.recorder.save(Packet(sample))
        rows = read(self.files()[0])  # still open in the recorder
        self.assertEqual((len(rows), rows[0]['seq'], rows[0]['boot_id']), (1, str(sample['seq']), sample['boot_id']))
        self.assertEqual(float(rows[0]['temp_C']), sample['temp'])
        self.assertTrue(rows[0]['received_utc'].endswith('Z'))

    def test_the_name_follows_the_readings_not_the_connection(self):
        self.recorder.save(Packet(self.rig.sample()))  # a practice rig can also arrive over MQTT
        nano = json.loads((ROOT / 'protocol/telemetry.example.json').read_text(encoding='utf-8'))
        self.recorder.save(Packet(nano))
        self.assertEqual(sorted(f.stem.split('_')[2] for f in self.files()), ['real-rig', 'simulated'])
        real = read(next(f for f in self.files() if 'real-rig' in f.name))[0]
        self.assertEqual((real['simulation'], real['mixing'], real['acid_ms']), ('false', 'true', '1500'))

    def test_an_invalid_reading_is_empty_and_not_zero(self):
        self.rig.invalid_sensor = 'ph'
        self.recorder.save(Packet(self.rig.sample()))
        saved = read(self.files()[0])[0]
        self.assertEqual((saved['pH'], saved['ph_valid']), ('', 'false'))
        self.assertIn('simulated', self.files()[0].name)

    def test_the_columns_match_the_csv_button_and_the_replay_tool(self):
        self.assertIn("'" + ','.join(COLUMNS) + "'", (ROOT / 'interface/web/app.js').read_text(encoding='utf-8'))
        for _ in range(3):
            self.recorder.save(Packet(self.rig.sample()))
        check = 'import sys; sys.path.insert(0, "tools"); import build_replay as b; ' \
                'print(len([b.telemetry(r, b.OFF, None) for r in b.read_log(sys.argv[1])]))'
        out = subprocess.run([sys.executable, '-c', check, str(self.files()[0])], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(out.stdout.strip(), '3', out.stderr)

    def test_a_new_start_never_overwrites_an_older_file(self):
        other = Recorder(self.folder)
        self.recorder.save(Packet(self.rig.sample()))
        other.save(Packet(self.rig.sample()))
        other.close()
        self.assertEqual([len(read(f)) for f in self.files()], [1, 1])

    def test_a_disk_error_is_reported_counted_and_retried(self):
        self.folder.write_text('a file where the folder should be')
        self.recorder.save(Packet(self.rig.sample()))
        self.recorder.save(Packet(self.rig.sample()))  # still inside the retry wait
        self.assertTrue(self.recorder.error)
        self.assertEqual((self.recorder.rows, self.recorder.missed), (0, 2))
        self.folder.unlink()
        self.now += RETRY_S
        self.recorder.save(Packet(self.rig.sample()))
        self.assertEqual((self.recorder.error, self.recorder.rows, self.recorder.missed), (None, 1, 2))


class ServiceSavesTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        self.recorder = Recorder(self.folder)
        self.service = DashboardService(demo=True, settings=Settings(path=None), recorder=self.recorder)
        self.service.loop = asyncio.get_running_loop()

    async def asyncTearDown(self):
        self.recorder.close()
        self.tmp.cleanup()

    async def feed(self, sample, retained=False):
        await self.service.ingest(self.service.topics['telemetry'], json.dumps(sample), retained)

    async def test_saves_with_no_page_open_and_skips_what_the_dashboard_refuses(self):
        self.assertEqual(len(self.service.clients), 0)
        rig = self.service.simulator
        sample = rig.sample()
        await self.feed(sample)
        await self.feed(sample)                   # a repeat
        await self.feed({**rig.sample(), 'sp_ph': 99})  # not a target the rig can have
        await self.feed(rig.sample(), retained=True)
        files = list(self.folder.glob('*.csv'))
        self.assertEqual([len(read(f)) for f in files], [1])
        self.assertEqual(self.service.status()['saving']['rows'], 1)

    async def test_a_broken_recorder_never_stops_the_readings(self):
        def broken(*_):
            raise RuntimeError('disk gone')
        self.recorder.open = broken
        await self.feed(self.service.simulator.sample())
        self.assertIsNotNone(self.service.model.latest)
        self.assertIsNone(self.service.last_error)
        self.assertEqual(self.service.status()['saving']['error'], 'disk gone')

    async def test_mock_is_never_saved_and_a_new_source_gets_its_own_file(self):
        self.assertIsNone(self.service.mock.recorder)
        self.assertIsNone(DashboardService(demo=True, settings=Settings(path=None)).status()['saving'])
        await self.feed(self.service.simulator.sample())
        first = self.recorder.name
        self.service.start_mqtt = lambda: None
        await self.service.switch('live', 'broker.invalid', 1883, 'lab/rig')
        await self.feed({**DemoBioreactor().sample(), 'simulation': False})
        self.assertNotEqual(self.recorder.name, first)
        self.assertIn('real-rig', self.recorder.name)
        self.assertEqual(len(list(self.folder.glob('*.csv'))), 2)


if __name__ == '__main__': unittest.main()
