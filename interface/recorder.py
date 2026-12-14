"""Saves every reading to a CSV file on this laptop while the dashboard runs.

The CSV button only saves what one open page has seen. This keeps every accepted reading, page open
or not, in readings/ beside main.py. The columns are the CSV button's, so tools/build_replay.py can
play a saved file back. A new file starts with each run and each change of source or broker. The name
says real-rig or simulated from what the readings themselves say, so practice data never looks real.

Saving never gets in the way of the readings: if the disk refuses a row, the dashboard says so and
tries a new file a few seconds later.
"""
import csv
from datetime import datetime
import json
from pathlib import Path
import time

READINGS_DIR = Path(__file__).resolve().parents[1] / 'readings'
COLUMNS = ['received_utc', 'boot_id', 'seq', 'uptime_ms', 'simulation', 'temp_C', 'pH', 'rpm', 'sp_temp', 'sp_ph', 'sp_rpm',
           'heater', 'motor', 'acid', 'base', 'acid_ms', 'base_ms', 'temp_valid', 'ph_valid', 'rpm_valid', 'heat_run', 'ph_run',
           'stir_run', 'mixing', 'stir_mode', 'faults']
RETRY_S = 10


def row(packet):
    d, valid, run = packet.data, packet.data['valid'], packet.data['run']
    received = datetime.fromisoformat(packet.received_at).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    values = [received] + [d.get(k) for k in (
        'boot_id', 'seq', 'uptime_ms', 'simulation', 'temp', 'ph', 'rpm', 'sp_temp', 'sp_ph', 'sp_rpm',
        'heater', 'motor', 'acid', 'base', 'acid_ms', 'base_ms')]
    values += [valid['temp'], valid['ph'], valid['rpm'], run['heat'], run['ph'], run['stir'],
               d.get('mixing'), d.get('stir_mode'), json.dumps(d.get('faults'), separators=(',', ':'))]
    return [str(v).lower() if isinstance(v, bool) else v for v in values]  # None is left empty, never 0


class Recorder:
    def __init__(self, folder=READINGS_DIR, clock=time.monotonic):
        self.folder = Path(folder)
        self.clock = clock
        self.file = self.writer = self.name = self.source = None
        self.rows = self.missed = 0
        self.error = None
        self.retry_at = None

    def state(self):
        return {'file': self.name, 'folder': self.folder.name, 'rows': self.rows, 'missed': self.missed, 'error': self.error}

    def save(self, packet):
        """Add one reading. Returns nothing and never raises."""
        if self.retry_at is not None and self.clock() < self.retry_at:
            self.missed += 1
            return
        try:
            source = 'simulated' if packet.data['simulation'] else 'real-rig'
            if self.file and source != self.source:
                self.close()
            if self.file is None:
                self.open(source)
            self.writer.writerow(row(packet))
            self.file.flush()  # on disk now, so closing the window or a crash loses nothing
            self.rows += 1
            self.error = self.retry_at = None
        except Exception as exc:  # saving is an extra: no failure here may stop the readings
            self.close()
            self.missed += 1
            self.error = (getattr(exc, 'strerror', None) or str(exc) or type(exc).__name__)[:120]
            self.retry_at = self.clock() + RETRY_S
            print('Not saving readings: ' + self.error, flush=True)

    def open(self, source):
        self.folder.mkdir(parents=True, exist_ok=True)
        stem = datetime.now().strftime('%Y-%m-%d_%H-%M-%S_') + source
        for n in range(1, 100):
            name = stem + (f'_{n}' if n > 1 else '') + '.csv'
            try:
                self.file = open(self.folder / name, 'x', newline='', encoding='utf-8')  # never overwrites a file
                break
            except FileExistsError:
                continue
        else:
            raise OSError('Too many files with the same name')
        self.name, self.source, self.rows = name, source, 0
        self.writer = csv.writer(self.file)
        self.writer.writerow(COLUMNS)
        print(f'Saving every reading to {self.folder / name}', flush=True)

    def close(self):
        """Finish this file; the next reading starts a new one."""
        file, self.file, self.writer = self.file, None, None
        if file:
            try:
                file.close()
            except OSError:
                pass
