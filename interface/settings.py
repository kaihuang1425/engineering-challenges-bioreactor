"""Dashboard settings that anyone using the page can change.

They are saved next to this file in settings.json (git-ignored) and shared by
every open dashboard, live and mock: a change on one screen shows on all of
them. Nothing here reaches the Nano. Firmware safety limits, target ranges and
sensor calibration stay in firmware/bioreactor_main.
"""
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import tempfile

SETTINGS_FILE = Path(__file__).parent / 'settings.json'

# key: (default, minimum, maximum, step)
FIELDS = {
    'chart_window_s': (60, 30, 600, 30),    # how much history each chart shows
    'tol_temp': (0.5, 0.1, 2.0, 0.1),       # "on target" band
    'tol_ph': (0.1, 0.02, 0.5, 0.01),
    'tol_rpm': (20, 5, 200, 5),
    'step_temp': (3.0, 0.5, 7.5, 0.5),      # ask before a bigger target change
    'step_ph': (1.0, 0.2, 4.0, 0.1),
    'step_rpm': (300, 50, 1000, 50),
    'det_threshold': (3.5, 2.0, 8.0, 0.5),  # fault detector: alarm above this robust z score
    'det_sustain_s': (3, 1, 15, 1),         # ...held for this long
    'det_window': (30, 10, 120, 5),         # samples in the detector's baseline
    'det_warmup': (10, 5, 30, 1),           # samples before the detector starts judging
}
INTEGER = {'chart_window_s', 'tol_rpm', 'step_rpm', 'det_sustain_s', 'det_window', 'det_warmup'}

# Where the real rig's data comes from. Changed on the dashboard's Connection panel and remembered here, so
# `python main.py` with no flags reopens the same source. The gateway's gateway_config.h must use the same values.
MQTT_DEFAULTS = {'source': 'demo', 'host': 'engf0001.cs.ucl.ac.uk', 'port': 1883, 'topic_root': 'group31/bioreactor'}
HOST_RE = re.compile(r'(?=.{1,253}\Z)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\Z')
ROOT_RE = re.compile(r'[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\Z')


def validate_mqtt(host, port, topic_root):
    """Return (host, port, topic_root) cleaned, or raise ValueError saying how to fix it."""
    host = host.strip() if isinstance(host, str) else ''
    if not host:
        raise ValueError("Enter the broker's address, for example engf0001.cs.ucl.ac.uk.")
    if '://' in host or ':' in host or '/' in host:
        raise ValueError('Give only the broker name: no mqtt://, no slash, and the port in its own box.')
    if not HOST_RE.match(host):
        raise ValueError('That broker address has characters a host name cannot have. Use letters, digits, dots and dashes.')
    if isinstance(port, str) and port.strip().isdigit():
        port = int(port.strip())
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('The port must be a whole number from 1 to 65535. The UCL broker uses 1883.')
    topic_root = topic_root.strip().strip('/') if isinstance(topic_root, str) else ''
    if not topic_root or len(topic_root) > 100 or not ROOT_RE.match(topic_root):
        raise ValueError('The topic root is letters, digits, - and _ in parts separated by /, with no spaces, + or #. '
                         'For example group31/bioreactor.')
    return host, port, topic_root


class Settings:
    def __init__(self, path=SETTINGS_FILE):
        self.path = Path(path) if path else None
        self.values = {key: field[0] for key, field in FIELDS.items()}
        self.updated = None
        self.mqtt = {}
        self.load()

    def load(self):
        if not self.path:
            return
        try:
            data = json.loads(self.path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return
        saved_mqtt = data.get('mqtt') if isinstance(data, dict) else None
        if isinstance(saved_mqtt, dict):
            try:
                host, port, topic_root = validate_mqtt(saved_mqtt.get('host'), saved_mqtt.get('port'), saved_mqtt.get('topic_root'))
                self.mqtt = {'host': host, 'port': port, 'topic_root': topic_root}
            except ValueError:
                self.mqtt = {}  # a hand-edited entry that no longer checks out falls back to the defaults
            if saved_mqtt.get('source') in ('live', 'demo'):
                self.mqtt['source'] = saved_mqtt['source']
        stored = data.get('values') if isinstance(data, dict) else None
        if not isinstance(stored, dict):
            return
        for key, value in stored.items():
            try:
                self.values.update(self.validate({key: value}))
            except ValueError:
                pass  # a stale or hand-edited entry falls back to its default
        if self.values['det_warmup'] > self.values['det_window']:
            self.values['det_warmup'] = FIELDS['det_warmup'][0]
        self.updated = data.get('updated') if isinstance(data.get('updated'), str) else None

    def validate(self, changes):
        if not isinstance(changes, dict) or not changes:
            raise ValueError('Settings change must name at least one setting')
        clean = {}
        for key, value in changes.items():
            if key not in FIELDS:
                raise ValueError('Unknown setting: ' + str(key))
            _, low, high, _ = FIELDS[key]
            if type(value) not in (int, float) or not math.isfinite(value):
                raise ValueError(key + ' must be a number')
            if not low <= value <= high:
                raise ValueError(f'{key} must be {low}..{high}')
            if key in INTEGER:
                if value != int(value):
                    raise ValueError(key + ' must be a whole number')
                value = int(value)
            clean[key] = value
        merged = {**self.values, **clean}
        if merged['det_warmup'] > merged['det_window']:
            raise ValueError('Detector warm-up cannot be longer than its baseline window')
        return clean

    def update(self, changes):
        clean = self.validate(changes)
        self.values.update(clean)
        self._touch()
        return clean

    def reset(self):
        self.values = {key: field[0] for key, field in FIELDS.items()}
        self._touch()

    def save_connection(self, source, host, port, topic_root):
        self.mqtt = {'source': source, 'host': host, 'port': port, 'topic_root': topic_root}
        self._touch()

    def _touch(self):
        self.updated = datetime.now(timezone.utc).isoformat(timespec='seconds')
        if not self.path:
            return
        # Write-then-rename so a crash never leaves a half-written file.
        handle, temporary = tempfile.mkstemp(dir=self.path.parent, prefix='.settings-', suffix='.json')
        try:
            with os.fdopen(handle, 'w', encoding='utf-8') as file:
                json.dump({'values': self.values, 'updated': self.updated, 'mqtt': self.mqtt}, file, indent=2)
            os.replace(temporary, self.path)
        except OSError:
            try:
                os.unlink(temporary)
            except OSError:
                pass
            raise

    def detector_kwargs(self):
        v = self.values
        return {'threshold': v['det_threshold'], 'sustain': v['det_sustain_s'],
                'window': v['det_window'], 'warmup': v['det_warmup']}

    def message(self, ranges):
        return {'kind': 'settings', 'values': self.values, 'updated': self.updated,
                'defaults': {key: field[0] for key, field in FIELDS.items()},
                'bounds': {key: list(field[1:]) for key, field in FIELDS.items()},
                'ranges': {key: list(value) for key, value in ranges.items()}}
