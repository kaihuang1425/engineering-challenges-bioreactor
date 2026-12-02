"""Loopback browser bridge and UCL MQTT client, with a broker-free demo mode.

Browser traffic uses native WebSockets. MQTT stays between Python and UCL.
Nothing in this file is a physical safety interlock: the Nano owns control.

Two dashboards are served side by side: / shows the real rig (or the demo
simulator with --demo), and /mock always shows a separate simulated rig, so
anyone can see how the visuals behave without touching the real one. Settings
changed on either page are shared by both and saved in interface/settings.json.
"""
import asyncio
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
import time
import uuid

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed
from interface.controller.DashboardController import DashboardController
from interface.model import BioreactorModel, Packet
from interface import calibration
from interface.protocol import RANGES, parse_json
from interface.fault_detector import FaultDetector
from interface.settings import Settings
from interface.simulator import DemoBioreactor

WEB_ROOT = Path(__file__).parent / 'web'


class LocalHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        allowed = {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}
        if self.headers.get('Host') not in allowed:
            self.send_error(403, 'Local dashboard only')
            return
        path, _, query = self.path.partition('?')
        if path == '/mock/':
            self.send_response(301)
            self.send_header('Location', '/mock' + ('?' + query if query else ''))
            self.end_headers()
            return
        if path == '/mock':
            # Same page; it sees /mock and connects to the simulated rig.
            self.path = '/index.html' + ('?' + query if query else '')
        super().do_GET()

    def end_headers(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, *_):
        pass


class DashboardService:
    def __init__(self, demo=False, host='engf0001.cs.ucl.ac.uk', port=1883, topic_root='group31/bioreactor',
                 settings=None, mode=None, peers=None):
        self.demo = demo
        self.mode = mode or ('demo' if demo else 'live')
        self.settings = settings if settings is not None else Settings()
        # Every service sharing these settings, so a change reaches all open pages.
        self.peers = peers if peers is not None else []
        self.peers.append(self)
        self.host, self.port = host, port
        self.root = topic_root.rstrip('/')
        self.topics = {suffix: self.root + '/' + suffix for suffix in ('telemetry', 'setpoints/set', 'command', 'ack', 'status', 'alerts')}
        self.model = BioreactorModel()
        self.controller = DashboardController(self.model)
        self.detector = FaultDetector(**self.settings.detector_kwargs())
        self.detector_id = uuid.uuid4().hex[:12]
        self.simulator = DemoBioreactor() if demo else None
        self.clients = set()
        self.client = None
        self.loop = None
        self.last_error = None
        self.alert_history = []
        self.ingest_lock = asyncio.Lock()
        self.last_demo_sample = None
        self.model.broker_connected = demo
        self.model.gateway_status = 'online' if demo else 'unknown'
        # The separate simulated rig behind /mock (never connected to MQTT or hardware).
        self.mock = None if self.mode == 'mock' else DashboardService(
            demo=True, topic_root=topic_root, settings=self.settings, mode='mock', peers=self.peers)

    def status(self):
        return {'kind': 'status', 'mode': self.mode,
                'broker_connected': self.model.broker_connected,
                'gateway': self.model.gateway_status,
                'controller_fresh': self.model.fresh(), 'age_s': self.model.age(),
                'commands_available': self.model.fresh(2) and self.model.broker_connected and self.model.gateway_status == 'online',
                'detector': 'running (advisory)', 'error': self.last_error,
                'rejected_packets': self.model.rejected_packets, 'topics': self.topics}

    async def broadcast(self, event):
        if not self.clients:
            return
        text = json.dumps(event, allow_nan=False)
        async def send_one(ws):
            try:
                await asyncio.wait_for(ws.send(text), 0.5)
            except (ConnectionClosed, TimeoutError):
                self.clients.discard(ws)
                await ws.close()
        await asyncio.gather(*(send_one(ws) for ws in list(self.clients)))

    async def send_mqtt_to_ui(self, topic, data):
        await self.broadcast({'kind': 'mqtt', 'topic': topic, 'text': json.dumps(data, allow_nan=False)})

    async def alerts(self, alerts):
        for alert in alerts:
            alert['detector_id'] = self.detector_id
            self.alert_history = (self.alert_history + [alert])[-50:]
            await self.send_mqtt_to_ui(self.topics['alerts'], alert)
            if self.client and self.model.broker_connected:
                self.client.publish(self.topics['alerts'], json.dumps(alert), qos=1, retain=False)

    async def ingest(self, topic, text, retained=False):
        # Serialise arrivals from the MQTT thread so detector/history order agrees.
        async with self.ingest_lock:
            await self._ingest(topic, text, retained)

    async def _ingest(self, topic, text, retained=False):
        try:
            data = parse_json(text, 2048)
            if topic == self.topics['telemetry']:
                if retained:
                    raise ValueError('Retained telemetry ignored; wait for a fresh packet')
                if not self.model.append(Packet(data)):
                    return
                self.last_error = None
                await self.send_mqtt_to_ui(topic, data)
                await self.alerts(self.detector.consume(data))
                # The detector's own per-channel result for this packet, so charts mark exactly what it decided.
                await self.broadcast({'kind': 'detector', 'boot_id': data['boot_id'], 'seq': data['seq'],
                                      'channels': self.detector.assessment})
            elif topic == self.topics['ack']:
                if retained:
                    return
                self.model.receive_ack(data)
                if not data.get('id'):
                    self.last_error = 'Uncorrelated ' + data['source'] + ' rejection: ' + data['message']
            elif topic == self.topics['status']:
                if data.get('v') != 1 or data.get('type') != 'status' or data.get('source') != 'gateway' or type(data.get('online')) is not bool:
                    raise ValueError('Invalid gateway status')
                self.model.gateway_status = 'online' if data['online'] else 'offline'
            elif topic == self.topics['alerts']:
                if data.get('detector_id') != self.detector_id:
                    await self.send_mqtt_to_ui(topic, data)
        except (ValueError, UnicodeError, TypeError) as exc:
            self.last_error = 'Ignored invalid message: ' + str(exc)
        for event in self.model.drain_events():
            await self.broadcast(event)

    async def handle_client(self, ws):
        if len(self.clients) >= 8:
            await ws.close(code=1013, reason='Too many dashboard clients')
            return
        self.clients.add(ws)
        try:
            await ws.send(json.dumps(self.status()))
            # Never send an old cached reading as a new telemetry event.
            if self.model.latest and self.model.fresh():
                await ws.send(json.dumps({'kind': 'snapshot', 'data': self.model.latest.data, 'age_s': self.model.age()}))
            for alert in self.alert_history:
                await ws.send(json.dumps({'kind': 'mqtt', 'topic': self.topics['alerts'], 'text': json.dumps(alert)}))
            await ws.send(json.dumps(self.settings.message(RANGES)))
            values, source = calibration.load()
            await ws.send(json.dumps({'kind': 'calibration', 'values': values, 'file': source}))
            async for text in ws:
                try:
                    request = parse_json(text, 512)
                    if request.get('kind') == 'demo' and self.demo:
                        await self.demo_action(request)
                        continue
                    if request.get('kind') == 'settings':
                        await self.change_settings(request)
                        continue
                    if set(request) != {'kind', 'command'} or request['kind'] != 'command':
                        raise ValueError('Expected a semantic command')
                    command = self.controller.prepare_command(request['command'])
                    await self.broadcast({'kind': 'command', 'state': 'pending', 'command': command, 'id': command['id']})
                    if self.demo:
                        ack = self.simulator.apply(command)
                        await self.ingest(self.topics['ack'], json.dumps(ack))
                    else:
                        topic = self.topics['setpoints/set' if command['action'] == 'setpoints' else 'command']
                        result = self.client.publish(topic, json.dumps(command, separators=(',', ':')), qos=1, retain=False)
                        if result.rc != 0:
                            self.model.finish(command['id'], 'rejected', 'publish_failed', 'MQTT publish failed; command not confirmed')
                            for event in self.model.drain_events():
                                await self.broadcast(event)
                except (ValueError, UnicodeError, TypeError) as exc:
                    await ws.send(json.dumps({'kind': 'error', 'message': str(exc)}))
        except ConnectionClosed:
            pass
        finally:
            self.clients.discard(ws)

    async def change_settings(self, request):
        if not set(request) <= {'kind', 'values', 'reset'} or ('values' in request) == ('reset' in request):
            raise ValueError('Send either changed values or reset')
        try:
            if 'reset' in request:
                if request['reset'] is not True:
                    raise ValueError('Reset must be true')
                self.settings.reset()
            else:
                self.settings.update(request['values'])
        except OSError as exc:
            raise ValueError('Settings changed but could not be saved: ' + str(exc)) from exc
        message = self.settings.message(RANGES)
        for service in self.peers:
            service.detector.configure(**self.settings.detector_kwargs())
            await service.broadcast(message)

    async def route(self, ws):
        """/mock connections go to the simulated rig; everything else to this one."""
        path = ws.request.path.split('?')[0] if ws.request else '/'
        target = self.mock if self.mock and path.rstrip('/') == '/mock' else self
        await target.handle_client(ws)

    async def demo_action(self, request):
        action = request.get('action')
        if action == 'spike':
            self.simulator.temp_spike = not self.simulator.temp_spike
        elif action == 'invalid':
            self.simulator.invalid_sensor = None if self.simulator.invalid_sensor else 'ph'
        elif action == 'pause':
            self.simulator.pause = not self.simulator.pause
        else:
            raise ValueError('Unknown demo action')
        await self.broadcast({'kind': 'demo_state', 'spike': self.simulator.temp_spike,
                              'invalid': self.simulator.invalid_sensor, 'paused': self.simulator.pause})

    async def tick(self):
        now = time.monotonic()
        if self.demo and (self.last_demo_sample is None or now - self.last_demo_sample >= 1):
            self.last_demo_sample = now
            if not self.simulator.pause:
                await self.ingest(self.topics['telemetry'], json.dumps(self.simulator.sample()))
        self.model.expire_commands()
        for event in self.model.drain_events():
            await self.broadcast(event)
        await self.alerts(self.detector.tick())
        await self.broadcast(self.status())

    def start_mqtt(self):
        import paho.mqtt.client as mqtt
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id='group31_pc_' + self.detector_id)
        username = os.environ.get('MQTT_USERNAME')
        if username:
            self.client.username_pw_set(username, os.environ.get('MQTT_PASSWORD', ''))
        self.client.max_queued_messages_set(32)
        self.client.reconnect_delay_set(min_delay=1, max_delay=15)
        def set_connection(connected):
            self.model.broker_connected = connected
            if not connected:
                self.model.gateway_status = 'unknown'
        def on_connect(client, userdata, flags, reason, properties):
            self.loop.call_soon_threadsafe(set_connection, reason == 0)
            if reason == 0:
                client.subscribe([(self.topics[k], 1 if k != 'telemetry' else 0) for k in ('telemetry', 'ack', 'status', 'alerts')])
        def on_disconnect(client, userdata, flags, reason, properties):
            self.loop.call_soon_threadsafe(set_connection, False)
        def on_connect_fail(client, userdata):
            self.loop.call_soon_threadsafe(set_connection, False)
        def on_message(client, userdata, message):
            # Paho has its own thread; all state updates run on the asyncio loop.
            asyncio.run_coroutine_threadsafe(self.ingest(message.topic, bytes(message.payload), message.retain), self.loop)
        self.client.on_connect = on_connect
        self.client.on_disconnect = on_disconnect
        self.client.on_connect_fail = on_connect_fail
        self.client.on_message = on_message
        self.client.connect_async(self.host, self.port, keepalive=15)
        self.client.loop_start()

    async def run(self, http_port=8000, ws_port=8765):
        self.loop = asyncio.get_running_loop()
        handler = partial(LocalHandler, directory=str(WEB_ROOT))
        httpd = ThreadingHTTPServer(('127.0.0.1', http_port), handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        if not self.demo:
            self.start_mqtt()
        mode = 'DEMO: synthetic signals; no MQTT connection and no hardware' if self.demo else f'LIVE: {self.host}:{self.port}; waiting for fresh Nano telemetry'
        print(mode, flush=True)
        print(f'Dashboard: http://127.0.0.1:{http_port}/?ws={ws_port}', flush=True)
        print(f'Mock data: http://127.0.0.1:{http_port}/mock?ws={ws_port}  (separate simulated rig)', flush=True)
        origins = [f'http://127.0.0.1:{http_port}', f'http://localhost:{http_port}']
        try:
            async with serve(self.route, '127.0.0.1', ws_port, origins=origins,
                             max_size=512, max_queue=8, compression=None):
                while True:
                    await self.tick()
                    await self.mock.tick()
                    await asyncio.sleep(0.5)
        finally:
            if self.client:
                self.client.disconnect()
                self.client.loop_stop()
            httpd.shutdown()
            httpd.server_close()
