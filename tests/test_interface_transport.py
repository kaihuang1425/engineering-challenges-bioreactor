"""Real local WebSocket integration checks, with no UCL network or hardware."""
import asyncio
import json
import logging
from pathlib import Path
import tempfile
import unittest
from websockets.asyncio.server import serve
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus
from interface.mqtt_bridge import DashboardService
from interface.settings import Settings


async def recv_kind(ws, kind, timeout=2):
    """Next message of one kind; connection-time extras (settings, calibration, alerts) are skipped."""
    while True:
        message = json.loads(await asyncio.wait_for(ws.recv(), timeout))
        if message.get('kind') == kind:
            return message


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.service = DashboardService(demo=True, settings=Settings(path=None))
        await self.service.tick()
        await self.service.mock.tick()
        logger = logging.getLogger('group31.test.websocket')
        logger.addHandler(logging.NullHandler())
        logger.propagate = False
        self.server = await serve(self.service.route, '127.0.0.1', 0,
                                  origins=['http://127.0.0.1:8000'], max_size=512, logger=logger)
        self.url = 'ws://127.0.0.1:' + str(self.server.sockets[0].getsockname()[1])

    async def asyncTearDown(self):
        self.server.close(); await self.server.wait_closed()

    async def test_browser_command_reaches_demo_nano_and_ack(self):
        async with connect(self.url, origin='http://127.0.0.1:8000') as ws:
            status = json.loads(await ws.recv())
            self.assertEqual(status['mode'], 'demo')
            snapshot = json.loads(await ws.recv())
            self.assertEqual(snapshot['kind'], 'snapshot')
            await recv_kind(ws, 'calibration')
            await ws.send(json.dumps({'kind':'command','command':{'action':'setpoints','values':{'temp':31}}}))
            pending = await recv_kind(ws, 'command')
            confirmed = await recv_kind(ws, 'command')
            self.assertEqual(pending['state'], 'pending')
            self.assertEqual(confirmed['state'], 'applied')
            self.assertEqual(confirmed['ack']['source'], 'nano')
            self.assertEqual(self.service.simulator.sp['temp'], 31)

    async def test_connection_panel_switches_source_and_checks_broker_settings(self):
        async with connect(self.url, origin='http://127.0.0.1:8000') as ws:
            await recv_kind(ws, 'calibration')
            for bad, words in (({'host': 'mqtt://engf0001.cs.ucl.ac.uk'}, 'broker name'), ({'port': 70000}, 'port'),
                               ({'topic_root': 'group31/#'}, 'topic root'), ({'host': ''}, "broker's address")):
                await ws.send(json.dumps({'kind': 'source', 'source': 'live', **bad}))
                self.assertIn(words, (await recv_kind(ws, 'error'))['message'])
            self.assertEqual(self.service.mode, 'demo')
            # .invalid never resolves, so this exercises a failing broker without contacting anyone.
            await ws.send(json.dumps({'kind': 'source', 'source': 'live', 'host': 'broker.invalid', 'port': 1883, 'topic_root': '/lab/rig/'}))
            switched = await recv_kind(ws, 'source')
            self.assertEqual((switched['mode'], switched['changed']), ('live', True))
            self.assertEqual(self.service.topics['telemetry'], 'lab/rig/telemetry')
            self.assertEqual(self.service.settings.mqtt, {'source': 'live', 'host': 'broker.invalid', 'port': 1883, 'topic_root': 'lab/rig'})
            await ws.send(json.dumps({'kind': 'source', 'source': 'demo'}))
            # Switching away first stops the old link, which may still be waiting on the name lookup (about 11 s on
            # some networks before it fails), so this answer can take that long.
            back = await recv_kind(ws, 'source', timeout=30)
            self.assertEqual((back['mode'], self.service.demo, self.service.client), ('demo', True, None))
        async with connect(self.url + '/mock', origin='http://127.0.0.1:8000') as mock:
            await recv_kind(mock, 'calibration')
            await mock.send(json.dumps({'kind': 'source', 'source': 'live'}))
            self.assertIn('separate simulated rig', (await recv_kind(mock, 'error'))['message'])

    async def test_untrusted_origin_rejected(self):
        with self.assertRaises(InvalidStatus) as error:
            async with connect(self.url, origin='https://untrusted.example'): pass
        self.assertEqual(error.exception.response.status_code, 403)

    async def test_browser_cannot_choose_envelope_or_topic(self):
        async with connect(self.url, origin='http://127.0.0.1:8000') as ws:
            await recv_kind(ws, 'calibration')
            await ws.send(json.dumps({'kind':'command','command':{'action':'idle','boot_id':'deadbeef'}}))
            error = await recv_kind(ws, 'error')
            self.assertEqual(error['kind'], 'error')
            self.assertEqual(len(self.service.model.pending), 0)

    async def test_temperature_targets_stop_below_heater_cutoff(self):
        async with connect(self.url, origin='http://127.0.0.1:8000') as ws:
            settings = await recv_kind(ws, 'settings')
            self.assertEqual(settings['ranges']['temp'], [25, 32.5])
            await ws.send(json.dumps({'kind':'command','command':{'action':'setpoints','values':{'temp':33}}}))
            self.assertIn('Invalid setpoint', (await recv_kind(ws, 'error'))['message'])

    async def test_settings_change_reaches_every_page_and_detector(self):
        async with connect(self.url, origin='http://127.0.0.1:8000') as live, \
                   connect(self.url + '/mock', origin='http://127.0.0.1:8000') as mock:
            await recv_kind(live, 'calibration'); await recv_kind(mock, 'calibration')
            await live.send(json.dumps({'kind':'settings','values':{'chart_window_s':120,'det_threshold':5}}))
            for ws in (live, mock):
                message = await recv_kind(ws, 'settings')
                self.assertEqual((message['values']['chart_window_s'], message['values']['det_threshold']), (120, 5))
            self.assertEqual((self.service.detector.threshold, self.service.mock.detector.threshold), (5.0, 5.0))
            await live.send(json.dumps({'kind':'settings','values':{'det_threshold':99}}))
            self.assertIn('det_threshold', (await recv_kind(live, 'error'))['message'])
            self.assertEqual(self.service.settings.values['det_threshold'], 5)
            await mock.send(json.dumps({'kind':'settings','reset':True}))
            self.assertEqual((await recv_kind(live, 'settings'))['values']['chart_window_s'], 60)

    async def test_mock_link_is_a_separate_simulated_rig(self):
        async with connect(self.url + '/mock?ws=1', origin='http://127.0.0.1:8000') as ws:
            self.assertEqual(json.loads(await ws.recv())['mode'], 'mock')
            await recv_kind(ws, 'calibration')
            await ws.send(json.dumps({'kind':'command','command':{'action':'setpoints','values':{'temp':26}}}))
            self.assertEqual((await recv_kind(ws, 'command'))['state'], 'pending')
            self.assertEqual(self.service.mock.simulator.sp['temp'], 26)
            self.assertEqual(self.service.simulator.sp['temp'], 30.0)

    async def test_calibration_numbers_come_from_the_firmware_file(self):
        async with connect(self.url, origin='http://127.0.0.1:8000') as ws:
            message = await recv_kind(ws, 'calibration')
            self.assertEqual(message['file'], 'calibration.h')
            self.assertEqual((message['values']['R0'], message['values']['BETA']), (9796.0, 3788.0))


class SettingsFileTests(unittest.TestCase):
    def test_saved_settings_survive_a_restart_and_bad_entries_fall_back(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'settings.json'
            Settings(path).update({'tol_temp': 0.3, 'det_window': 60})
            self.assertEqual(Settings(path).values['tol_temp'], 0.3)
            path.write_text(json.dumps({'values': {'tol_temp': 'hot', 'det_window': 60}}))
            restored = Settings(path).values
            self.assertEqual((restored['tol_temp'], restored['det_window']), (0.5, 60))

    def test_warmup_cannot_exceed_window(self):
        with self.assertRaises(ValueError):
            Settings(None).update({'det_window': 10, 'det_warmup': 20})


if __name__ == '__main__': unittest.main()
