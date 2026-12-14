"""Write practice replays: the simulated rig walked through each situation the dashboard shows.

    python tools/build_scenarios.py

Drives interface/simulator.py (the simulated Nano) on a pretend clock, one packet a second, and writes
interface/web/replay/practice-N.json (same format as tools/build_replay.py) plus the same readings as a
dashboard CSV in interface/web/replay/data/. The Connection panel lists them under "Replays to practise
with"; ?replay=practice-1 opens one directly. Every reading is simulated. Two things the simulator
cannot do on its own are scripted and named in their marks: the stirrer stall (speed forced to 0 with
the motor driven, then the firmware's stall stop after STIR_STALL_MS) and the acid budget fast-forward.
"""
import csv
import itertools
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from interface.protocol import UINT32  # noqa: E402
from interface.simulator import DemoBioreactor  # noqa: E402

OUT_DIR = ROOT / 'interface' / 'web' / 'replay'
STALL_S = 2  # STIR_STALL_MS in config.h
COLUMNS = ['received_utc', 'boot_id', 'seq', 'uptime_ms', 'simulation', 'temp_C', 'pH', 'rpm', 'sp_temp', 'sp_ph', 'sp_rpm',
           'heater', 'motor', 'acid', 'base', 'acid_ms', 'base_ms', 'temp_valid', 'ph_valid', 'rpm_valid', 'heat_run', 'ph_run',
           'stir_run', 'mixing', 'stir_mode', 'faults']


class Run:
    """One practice scenario: a simulated Nano, a pretend clock and the packets that reach the PC."""

    def __init__(self, name, title, hour):
        self.name, self.title, self.hour = name, title, hour
        self.now = 1000.0
        self.second = 0
        self.ids = itertools.count(1)
        self.boots = iter(['de0000a1', 'de0000a2', 'de0000a3'])
        self.sim = self._new_sim()
        self.rows, self.marks = [], []
        self.offline = False
        self.stalled_at = None

    def _new_sim(self):
        sim = DemoBioreactor(clock=lambda: self.now)
        sim.boot_id = next(self.boots)
        return sim

    # Commands go through the simulator's own checks, so each one is something the dashboard could send.
    def send(self, action, target=None, values=None):
        command = {'v': 1, 'type': 'command', 'id': f'{self.name}-{next(self.ids)}', 'boot_id': self.sim.boot_id,
                   'expires_uptime_ms': (self.sim.uptime() + 5000) & UINT32, 'action': action}
        if target:
            command['target'] = target
        if values:
            command['values'] = values
        ack = self.sim.apply(command)
        if not ack.get('ok'):
            raise SystemExit(f'{self.name} at {self.second} s: {action} {target or values} refused: {ack.get("message")}')

    def mark(self, label):
        # A mark points at the next packet the PC receives.
        self.marks.append({'i': len(self.rows), 'label': label})

    def restart(self):
        old = self.sim
        self.sim = self._new_sim()
        self.sim.values = dict(old.values, rpm=0.0)  # the water keeps its temperature and pH; the stirrer is at rest

    def stall(self):
        self.stalled_at = self.second

    def tick(self):
        self.now = 1000.0 + self.second
        if self.stalled_at is not None:
            self.sim._advance()
            self.sim.values['rpm'] = 0.0  # shaft held: no speed pulses while the motor is driven
            if self.second - self.stalled_at >= STALL_S:
                self.sim._trip('stir', 'stall')
                self.stalled_at = None
        packet = self.sim.sample()
        if not self.offline:
            # Played at the speed it happened; a stretch with no packets plays as a gap.
            self.rows.append([self.second * 1000, self.second * 1000, packet])
        self.second += 1

    def wait(self, seconds):
        for _ in range(seconds):
            self.tick()

    def until(self, test, limit):
        for _ in range(limit):
            if test():
                return
            self.tick()
        raise SystemExit(f'{self.name}: condition not reached within {limit} s at {self.second} s')

    def clock(self, ms):
        s = ms // 1000
        return f'{self.hour + s // 3600:02d}:{s // 60 % 60:02d}:{s % 60:02d}'

    def write(self):
        data_dir = OUT_DIR / 'data'
        data_dir.mkdir(parents=True, exist_ok=True)
        last = self.rows[-1][1]
        doc = {'v': 1, 'name': self.name, 'title': self.title, 'simulated': True,
               'start_utc': f'2026-12-09T{self.clock(0)}Z', 'end_utc': f'2026-12-09T{self.clock(last)}Z',
               'gap_cap_s': 30, 'marks': self.marks, 'rows': self.rows}
        (OUT_DIR / f'{self.name}.json').write_text(json.dumps(doc, separators=(',', ':'), allow_nan=False), encoding='utf-8')
        csv_name = f'{self.name}.csv'
        with open(data_dir / csv_name, 'w', newline='', encoding='utf-8') as fh:
            w = csv.writer(fh)
            w.writerow(COLUMNS)
            for _, origin, p in self.rows:
                w.writerow([f'2026-12-09T{self.clock(origin)}.000Z', p['boot_id'], p['seq'], p['uptime_ms'], p['simulation'],
                            p['temp'], p['ph'], p['rpm'], p['sp_temp'], p['sp_ph'], p['sp_rpm'], p['heater'], p['motor'],
                            p['acid'], p['base'], p['acid_ms'], p['base_ms'], p['valid']['temp'], p['valid']['ph'],
                            p['valid']['rpm'], p['run']['heat'], p['run']['ph'], p['run']['stir'], p['mixing'], p['stir_mode'],
                            json.dumps(p['faults'], separators=(',', ':'))])
        print(f'{self.name}.json: {len(self.rows)} packets over {last // 60000} min {last // 1000 % 60} s, {len(self.marks)} marks')
        for m in self.marks:
            print(f'  {self.clock(self.rows[m["i"]][1])}  {m["label"]}')
        return {'name': self.name, 'title': self.title,
                'files': [{'href': f'replay/data/{csv_name}', 'label': 'All readings'}]}


def normal():
    r = Run('practice-1', 'Practice 1: a normal run (simulated)', 14)
    r.mark('Start: everything idle')
    r.wait(10)
    r.mark('Stirring started, target 800 rpm'); r.send('start', 'stir'); r.wait(20)
    r.mark('Heating started, target 30 °C'); r.send('start', 'heat'); r.wait(15)
    r.mark('pH control started: one acid dose, then 10 s to mix'); r.send('start', 'ph'); r.wait(105)
    r.mark('Stirring target changed, 800 to 1200 rpm'); r.send('setpoints', values={'rpm': 1200}); r.wait(70)
    r.mark('Temperature target changed, 30 to 31 °C'); r.send('setpoints', values={'temp': 31}); r.wait(80)
    r.mark('All three idled'); r.send('idle', 'all'); r.wait(40)
    return r


def sensors():
    r = Run('practice-2', 'Practice 2: sensor problems (simulated)', 15)
    r.mark('Start: everything idle')
    r.wait(5)
    r.mark('All three started'); r.send('start', 'all'); r.wait(70)
    r.mark('Temperature reading jumps 2 °C (anomaly; below the cutoff)'); r.sim.temp_spike = True; r.wait(25)
    r.mark('Temperature reading back to normal'); r.sim.temp_spike = False; r.wait(35)
    r.mark('pH probe gives no valid reading: pH stops, fault latches after 3 s'); r.sim.invalid_sensor = 'ph'; r.wait(20)
    r.mark('pH probe reads again; the fault stays until reset'); r.sim.invalid_sensor = None; r.wait(15)
    r.mark('pH idled, then its fault reset'); r.send('idle', 'ph'); r.wait(5); r.send('reset_faults', 'ph'); r.wait(8)
    r.mark('pH control started again'); r.send('start', 'ph'); r.wait(40)
    r.mark('Temperature probe disconnected: heater stops at once'); r.sim.invalid_sensor = 'temp'; r.wait(20)
    r.mark('Temperature probe reconnected; heating stays stopped until reset'); r.sim.invalid_sensor = None; r.wait(12)
    r.mark('Heating idled, then its fault reset'); r.send('idle', 'heat'); r.wait(5); r.send('reset_faults', 'heat'); r.wait(8)
    r.mark('Heating started again'); r.send('start', 'heat'); r.wait(45)
    return r


def safety():
    r = Run('practice-3', 'Practice 3: safety stops (simulated)', 16)
    r.sim.values['temp'] = 33.8  # start warm so the run reaches 35 °C sooner
    r.mark('Start: everything idle, water at 33.8 °C')
    r.wait(5)
    r.mark('Temperature target 35 °C; all three started'); r.send('setpoints', values={'temp': 35}); r.send('start', 'all')
    r.until(lambda: r.sim.values['temp'] >= 34.6, 900)
    r.wait(10)
    r.mark('Temperature reading jumps 2 °C, past 36.5 °C: the heater cutoff trips and latches')
    r.sim.temp_spike = True; r.wait(20)
    r.mark('Reading back below 35.5 °C; heating stays stopped'); r.sim.temp_spike = False; r.wait(15)
    r.mark('Heating idled and reset; target lowered to 33 °C; started again')
    r.send('idle', 'heat'); r.wait(3); r.send('reset_faults', 'heat'); r.send('setpoints', values={'temp': 33}); r.wait(3)
    r.send('start', 'heat'); r.wait(40)
    r.mark('Stirrer jams: no speed pulses for 2 s, so stirring stops; pH control stays on'); r.stall(); r.wait(30)
    r.mark('Stirring idled and its stall reset; started again')
    r.send('idle', 'stir'); r.wait(3); r.send('reset_faults', 'stir'); r.wait(3); r.send('start', 'stir'); r.wait(40)
    r.mark('pH target lowered to 4.50; acid budget fast-forwarded to 57 of 60 s (practice only)')
    r.send('setpoints', values={'ph': 4.5}); r.sim._acid_ms = 57000.0
    r.until(lambda: 'dose_limit' in r.sim.faults['ph'], 300)
    r.wait(1)
    r.mark('Acid budget used up: dose limit trips; Reset cannot clear it'); r.wait(30)
    r.mark('Controller restarted: dose budget cleared, every loop idle'); r.restart(); r.wait(30)
    return r


def link():
    r = Run('practice-4', 'Practice 4: lost data and a controller restart (simulated)', 17)
    r.mark('Start: everything idle')
    r.wait(5)
    r.mark('All three started'); r.send('start', 'all'); r.wait(60)
    r.mark('Targets changed: 31 °C and 1000 rpm'); r.send('setpoints', values={'temp': 31, 'rpm': 1000}); r.wait(40)
    r.offline = True; r.wait(20); r.offline = False
    r.mark('Data back after 20 s with no packets (link lost): readings were blanked and commands off')
    r.wait(40)
    r.mark('Controller restarted: targets back to 30 °C, pH 5.00, 800 rpm; every loop idle'); r.restart(); r.wait(25)
    r.mark('Targets set again and all three started')
    r.send('setpoints', values={'temp': 31, 'rpm': 1000}); r.send('start', 'all'); r.wait(50)
    return r


def main():
    entries = [scenario().write() for scenario in (normal, sensors, safety, link)]
    old = OUT_DIR / 'practice.json'
    if old.is_file():
        old.unlink()  # replaced by practice-1 to practice-4
    index_path = OUT_DIR / 'index.json'
    index = json.loads(index_path.read_text(encoding='utf-8')) if index_path.is_file() else {}
    keep = [e for e in index.get('replays', []) if isinstance(e, dict) and not e['name'].startswith('practice')]
    index['replays'] = keep + entries
    index.setdefault('latest', entries[0]['name'])
    index_path.write_text(json.dumps(index, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
