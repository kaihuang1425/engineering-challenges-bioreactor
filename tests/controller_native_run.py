#!/usr/bin/env python3
"""Host fault/protocol regression checks; not a board build or hardware test.

Pass --arduinojson /path/to/ArduinoJson/src. Runs the shipped uncommissioned
configuration and a temporary commissioned copy. Never edits real config.h.
"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('--arduinojson', type=Path, required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='group31-controller-test-') as temporary:
    work = Path(temporary)
    source = root / 'firmware' / 'bioreactor_main'
    for item in source.glob('*.h'):
        shutil.copy2(item, work / item.name)
    original = (work / 'config.h').read_text()
    for commissioned in (False, True):
        config = original
        if commissioned:
            for subsystem in ('HEAT', 'PH', 'STIR'):
                config = config.replace(f'{subsystem}_COMMISSIONED = false', f'{subsystem}_COMMISSIONED = true')
        (work / 'config.h').write_text(config)
        executable = work / ('commissioned' if commissioned else 'default')
        subprocess.run([
            'g++', '-std=c++17', '-Wall', '-Wextra', '-Werror',
            '-I', str(root / 'tests' / 'controller_native'), '-I', str(work),
            '-I', str(args.arduinojson), str(root / 'tests' / 'controller_native_test.cpp'),
            '-o', str(executable),
        ], check=True)
        subprocess.run([str(executable)], check=True)
