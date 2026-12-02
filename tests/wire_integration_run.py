#!/usr/bin/env python3
"""Actual C++ Nano <-> gateway validators <-> Python model interoperability.

Uses the shipped, uncommissioned configuration and host GPIO/clock doubles.
Requires g++ and the ArduinoJson 7 src directory; never touches hardware.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from interface.model.BioreactorModel import BioreactorModel, Packet


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--arduinojson', type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='group31-wire-') as directory:
        executable = Path(directory) / 'wire'
        subprocess.run([
            'g++', '-std=c++17', '-Wall', '-Wextra', '-Werror',
            '-I', str(ROOT / 'tests/controller_native'),
            '-I', str(ROOT / 'firmware/bioreactor_main'),
            '-I', str(ROOT / 'firmware/gateway'),
            '-I', str(args.arduinojson),
            str(ROOT / 'tests/wire_integration.cpp'), '-o', str(executable),
        ], check=True)
        process = subprocess.Popen([str(executable)], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            first = process.stdout.readline()
            model = BioreactorModel(clock=lambda: 1.0)
            model.broker_connected = True
            model.gateway_status = 'online'
            assert model.append(Packet.parse(first))
            assert model.latest.data['configured'] == {'heat': False, 'ph': False, 'stir': False}
            command = model.build_command({'action': 'setpoints', 'values': {'temp': 31.5, 'ph': 5.5}})
            process.stdin.write(json.dumps(command, separators=(',', ':')) + '\n')
            process.stdin.flush()
            ack = json.loads(process.stdout.readline())
            assert model.receive_ack(ack), 'Actual Nano ACK must correlate in the PC model'
            event, = model.drain_events()
            assert event['state'] == 'applied', event
            assert model.append(Packet.parse(process.stdout.readline()))
            assert model.latest.data['sp_temp'] == 31.5
            assert model.latest.data['sp_ph'] == 5.5
            assert all(not value for value in model.latest.data['run'].values())
            process.wait(timeout=5)
            assert process.returncode == 0, process.stderr.read()
            print('PASS: actual Nano telemetry -> gateway validator -> Python model')
            print('PASS: Python command -> gateway validator -> Nano application -> validated ACK -> PC confirmation')
            print('PASS: next actual Nano telemetry echoes applied targets with all outputs still idle')
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


if __name__ == '__main__':
    main()
