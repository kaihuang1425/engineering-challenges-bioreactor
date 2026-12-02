#!/usr/bin/env python3
"""Start a freshly extracted release and exercise its real HTTP/WebSocket demo.

This never selects live mode and never connects to the UCL broker or hardware.
Requires the Python dependencies listed in the release requirements.txt.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile

from websockets.asyncio.client import connect


def spare_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def payload(event):
    if event.get('kind') == 'snapshot':
        return event['data']
    if event.get('kind') == 'mqtt':
        return json.loads(event['text'])
    return {}


async def exchange(ws_port, http_port):
    async with connect(f'ws://127.0.0.1:{ws_port}',
                       origin=f'http://127.0.0.1:{http_port}', proxy=None) as ws:
        async def until(predicate, seconds=8):
            deadline = time.monotonic() + seconds
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AssertionError('Expected demo event did not arrive')
                event = json.loads(await asyncio.wait_for(ws.recv(), remaining))
                if predicate(event):
                    return event

        async def toggle(action):
            await ws.send(json.dumps({'kind': 'demo', 'action': action}))
            return await until(lambda event: event.get('kind') == 'demo_state')

        async def command(value):
            await ws.send(json.dumps({'kind': 'command', 'command': value}))
            event = await until(lambda event: event.get('kind') == 'command'
                                and event.get('state') != 'pending')
            assert event['state'] == 'applied', event
            assert event['ack']['source'] == 'nano'
            return event

        await until(lambda event: payload(event).get('type') == 'telemetry')
        print('PASS: real launcher sends valid synthetic controller telemetry', flush=True)
        result = await command({'action': 'setpoints', 'values': {'temp': 31.5, 'ph': 5.2}})
        assert result['ack']['applied']['sp_temp'] == 31.5
        await until(lambda event: payload(event).get('type') == 'telemetry'
                    and payload(event).get('sp_temp') == 31.5)
        print('PASS: setpoint request -> simulated Nano ACK -> echoed telemetry', flush=True)

        await toggle('invalid')
        await until(lambda event: payload(event).get('code') == 'invalid:ph'
                    and payload(event).get('active') is True)
        await until(lambda event: payload(event).get('type') == 'telemetry'
                    and payload(event).get('valid', {}).get('ph') is False)
        await toggle('invalid')
        await until(lambda event: payload(event).get('code') == 'invalid:ph'
                    and payload(event).get('active') is False)
        print('PASS: invalid pH becomes null, raises an alert, and reports recovery', flush=True)

        await toggle('pause')
        await until(lambda event: payload(event).get('code') == 'telemetry_stale'
                    and payload(event).get('active') is True, seconds=9)
        await until(lambda event: event.get('kind') == 'status'
                    and event.get('controller_fresh') is False)
        await toggle('pause')
        await until(lambda event: payload(event).get('code') == 'telemetry_stale'
                    and payload(event).get('active') is False)
        print('PASS: paused telemetry becomes stale; resuming reports recovery', flush=True)

        # Observe enough real one-second packets for a stable statistical baseline.
        for _ in range(11):
            await until(lambda event: payload(event).get('type') == 'telemetry')
        await toggle('spike')
        await until(lambda event: payload(event).get('code') == 'anomaly:temp'
                    and payload(event).get('active') is True, seconds=9)
        await toggle('spike')
        await until(lambda event: payload(event).get('code') == 'anomaly:temp'
                    and payload(event).get('active') is False)
        print('PASS: sustained temperature anomaly and recovery reach the dashboard channel', flush=True)
        await command({'action': 'idle', 'target': 'all'})
        await until(lambda event: payload(event).get('type') == 'telemetry'
                    and payload(event).get('run') == {'heat': False, 'ph': False, 'stir': False})
        print('PASS: Idle All is acknowledged and reported in telemetry', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='group31-delivery-demo-') as directory:
        folder = Path(directory)
        with zipfile.ZipFile(args.archive) as archive:
            for name in archive.namelist():
                target = (folder / name).resolve()
                if not target.is_relative_to(folder.resolve()):
                    raise ValueError('Unsafe archive path')
            archive.extractall(folder)
        project = folder / 'group31-bioreactor'
        assert (project / 'main.py').is_file(), 'main.py missing from the delivered archive'
        http_port, ws_port = spare_port(), spare_port()
        while ws_port == http_port:
            ws_port = spare_port()
        log_path = folder / 'launcher.log'
        with log_path.open('w+') as log:
            process = subprocess.Popen(
                [sys.executable, '-u', 'main.py', '--demo', '--http-port', str(http_port), '--ws-port', str(ws_port)],
                cwd=project, env=dict(os.environ, PYTHONPATH=''), stdout=log, stderr=subprocess.STDOUT,
            )
            try:
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                deadline = time.monotonic() + 10
                while True:
                    try:
                        with opener.open(f'http://127.0.0.1:{http_port}/', timeout=1) as response:
                            assert response.status == 200
                            break
                    except OSError:
                        if process.poll() is not None or time.monotonic() >= deadline:
                            log.seek(0)
                            raise RuntimeError('Packaged demo failed to start:\n' + log.read())
                        time.sleep(0.1)
                for asset in ('app.js', 'style.css'):
                    with opener.open(f'http://127.0.0.1:{http_port}/{asset}', timeout=2) as response:
                        assert response.status == 200 and response.read()
                print('PASS: clean extracted ZIP starts main.py and serves HTML, JavaScript and CSS', flush=True)
                asyncio.run(exchange(ws_port, http_port))
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == '__main__':
    main()
