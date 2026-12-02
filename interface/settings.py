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


class Settings:
    def __init__(self, path=SETTINGS_FILE):
        self.path = Path(path) if path else None
        self.values = {key: field[0] for key, field in FIELDS.items()}
        self.updated = None
        self.load()

    def load(self):
        if not self.path:
            return
        try:
            data = json.loads(self.path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return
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

    def _touch(self):
        self.updated = datetime.now(timezone.utc).isoformat(timespec='seconds')
        if not self.path:
            return
        # Write-then-rename so a crash never leaves a half-written file.
        handle, temporary = tempfile.mkstemp(dir=self.path.parent, prefix='.settings-', suffix='.json')
        try:
            with os.fdopen(handle, 'w', encoding='utf-8') as file:
                json.dump({'values': self.values, 'updated': self.updated}, file, indent=2)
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
