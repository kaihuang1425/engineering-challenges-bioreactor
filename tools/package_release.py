#!/usr/bin/env python3
"""Build the complete user download and verify its required entry points.

Use this script rather than selecting archive files by hand. Credentials,
historical sketches, Git history and Python caches are deliberately excluded.
"""
import argparse
import hashlib
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ROOT_FILES = ('main.py', 'requirements.txt', '.gitignore')
# The guides travel in the zip but are kept off GitHub, so a fresh clone builds without them.
ROOT_DOCS = ('README.md', 'SETUP.md', 'INTEGRATION.md', 'AGENTS.md', 'CLAUDE.md')
SOURCE_DIRS = ('firmware', 'interface', 'docs', 'protocol', 'tests', 'tools')
REQUIRED = ROOT_FILES + (
    'interface/__init__.py',
    'interface/mqtt_bridge.py',
    'interface/fault_detector.py',
    'interface/simulator.py',
    'interface/protocol.py',
    'interface/model/BioreactorModel.py',
    'interface/controller/DashboardController.py',
    'interface/web/index.html',
    'interface/web/app.js',
    'interface/web/style.css',
    'interface/web/rig.js',
    'firmware/bioreactor_main/bioreactor_main.ino',
    'firmware/bioreactor_main/controller.h',
    'firmware/bioreactor_main/config.h',
    'firmware/bioreactor_main/heat_control.h',
    'firmware/bioreactor_main/ph_control.h',
    'firmware/bioreactor_main/stir_control.h',
    'firmware/gateway/gateway.ino',
    'firmware/gateway/gateway_protocol.h',
    'firmware/gateway/gateway_config.h',
    'firmware/gateway/secrets.example.h',
    'protocol/telemetry.schema.json',
    'protocol/command.schema.json',
)


def included(path):
    return (path.is_file()
            and '__pycache__' not in path.parts
            and '.git' not in path.parts
            and path.suffix not in ('.pyc', '.pyo', '.zip', '.exe', '.bin', '.elf')
            and path.name not in ('secrets.h', 'secrets.n.h', '.env', 'settings.json')
            and not path.name.startswith('.settings-'))  # settings saved from the dashboard stay on that laptop


def build(output):
    missing = [name for name in REQUIRED if not (ROOT / name).is_file()]
    if missing:
        raise RuntimeError('Required source files missing: ' + ', '.join(missing))
    selected = {ROOT / name for name in ROOT_FILES} | {ROOT / name for name in ROOT_DOCS if (ROOT / name).is_file()}
    for directory in SOURCE_DIRS:
        selected.update(path for path in (ROOT / directory).rglob('*') if included(path))
    selected = sorted(selected, key=lambda path: str(path.relative_to(ROOT)))
    files = [(path.relative_to(ROOT).as_posix(), path.read_bytes()) for path in selected]
    manifest = {
        'package': 'Group 31 Bioreactor Integration',
        'entrypoint': 'main.py',
        'files': [{'path': name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
                  for name, data in files],
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + '.tmp')
    prefix = 'group31-bioreactor/'
    with zipfile.ZipFile(temporary, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name, data in files:
            archive.writestr(prefix + name, data)
        archive.writestr(prefix + 'SOURCE_MANIFEST.json', json.dumps(manifest, indent=2) + '\n')
    with zipfile.ZipFile(temporary) as archive:
        if archive.testzip() is not None:
            raise RuntimeError('Archive integrity check failed')
        names = set(archive.namelist())
        missing = [name for name in REQUIRED if prefix + name not in names]
        if missing:
            raise RuntimeError('Required archive entries missing: ' + ', '.join(missing))
        for entry in manifest['files']:
            actual = archive.read(prefix + entry['path'])
            if len(actual) != entry['bytes'] or hashlib.sha256(actual).hexdigest() != entry['sha256']:
                raise RuntimeError('Packaged source differs: ' + entry['path'])
    temporary.replace(output)
    print(f'Built {output.name}: {len(files) + 1} files, {output.stat().st_size} bytes; main.py and all required components verified')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    build(parser.parse_args().output.resolve())
