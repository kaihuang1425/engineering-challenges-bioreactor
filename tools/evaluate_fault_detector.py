"""Measure the dashboard's fault detector: recall, precision, F1 and false-alarm rate.

    python tools/evaluate_fault_detector.py [--out DIR] [--sweep] [--reps N] [--detector FILE --name NAME]

Reports go to build/detector-eval/ unless --out says otherwise. --detector scores another copy of the detector, for
example the committed one (git show HEAD:interface/fault_detector.py > old.py), on exactly the same runs.

Scores the statistical alarm (`anomaly:*`) and, since 10 Dec, the stuck-reading (`stuck:*`) and no-response
(`no_response:*`) checks of interface/fault_detector.py. The invalid-sensor, Nano-fault and no-data rules are
deterministic and left out.

1. Benchmark. Normal operation comes from interface/simulator.py (starts, target changes, idles, heating
   ramps, pH doses, 6-12 s gaps in the data), with real sensor noise from quiet stretches of the 9 Dec
   recording added on top: block-resampled residuals (keeps pH's heavy tails) plus slow drift at the
   rates measured that day. Faults are then injected into one reading per run, by type and size.
2. Real data. The 9 Dec recording, labelled from the physics and the bench log (not from the detector).

The pass bar and the real-data labels were set before the full run. Two method choices came after a small smoke
run: a fault longer than 10 s counts as detected only by an alarm that starts inside it, and the simulated heater
is paced to the measured 9 Dec ramp.

Numbers are for this Python detector at exactly 1 s spacing. The browser copy in rig.js was not scored here; on
10 Dec it raised the same alerts, with the same messages at the same moments, as this one on the 9 Dec recording and
21 simulated and synthetic runs.
"""
import argparse
import json
import math
import random
import statistics as st
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from interface.fault_detector import FaultDetector  # noqa: E402
from interface.protocol import UINT32  # noqa: E402
from interface.simulator import DemoBioreactor  # noqa: E402

KEYS = ('temp', 'ph', 'rpm')
RUN_KEY = {'temp': 'heat', 'ph': 'ph', 'rpm': 'stir'}
UNIT = {'temp': '°C', 'ph': 'pH', 'rpm': 'rpm'}
LENGTH_S = 1200
TOL_S = 10                 # a fault shorter than 10 s may be detected up to 10 s after it starts; alarms that
                           # start up to 10 s after any fault ends are its after-effects (not counted either way)
DEFAULT = dict(threshold=3.5, sustain=3, window=30, warmup=10)   # the dashboard's settings

# Good enough for an advisory detector on this rig, decided before running:
PASS_BAR = {
    'recall': 0.90,            # sustained (60 s) steps of 0.5 °C, 0.2 pH or 50 rpm and more
    'median_delay_s': 10,      # ...detected within 10 s
    'false_alarms_per_hour': 1.0,   # all three readings together, normal operation
    'fpr_seconds': 0.005,      # share of fault-free seconds spent in a false alarm
    'precision': 0.80,         # on this benchmark's mix (one fault per 20-minute run)
    'clear_s': 30,             # alarm ends within 30 s of the fault ending
}
MEANINGFUL = {'temp': 0.5, 'ph': 0.2, 'rpm': 50}

# Fault types: (kind, size, duration s). Sizes come from what matters on the rig: the 0.2 pH dosing
# deadband, a 1 °C error in the temperature (the margin under the cutoff when these were chosen), and the stirring tolerance.
FAULTS = {
    'temp': [('step', 0.25, 60), ('step', 0.5, 60), ('step', 1.0, 60), ('step', 2.0, 60), ('spike', 2.0, 2),
             ('drift', 1.0, 300), ('drift', 2.0, 300), ('stuck', 0, 180), ('noise', 0.3, 60), ('near_change', 1.0, 60),
             ('no_effect', 0, 0), ('long_step', 1.0, 240)],
    'ph': [('step', 0.1, 60), ('step', 0.2, 60), ('step', 0.5, 60), ('step', 1.0, 60), ('spike', 1.0, 2),
           ('drift', 0.5, 300), ('drift', 1.0, 300), ('stuck', 0, 180), ('noise', 0.2, 60), ('near_change', 0.5, 60),
           ('no_effect', 0, 0), ('long_step', 0.5, 240)],
    'rpm': [('step', 25, 60), ('step', 50, 60), ('step', 100, 60), ('step', 200, 60), ('spike', 300, 2),
            ('drift', 100, 300), ('drift', 200, 300), ('stuck', 0, 180), ('noise', 50, 60), ('near_change', 100, 60),
            ('no_effect', 0, 0), ('long_step', 100, 240)],
}
KIND_TEXT = {'step': 'sustained step', 'spike': '1-2 s spike', 'drift': 'slow drift', 'stuck': 'stuck reading',
             'noise': 'noise burst', 'near_change': 'step within 13 s of a target or run change',
             'no_effect': 'never reaches target (heater or doses with no effect, motor saturated)',
             'long_step': '4-minute step'}

# ---- real data: quiet stretches for noise, and labels (London time = UTC in December) ----
REPLAY = ROOT / 'interface' / 'web' / 'replay' / '2026-12-09.json'
QUIET = {'temp': [('11:42:00', '11:47:20'), ('11:50:40', '11:53:20'), ('12:09:00', '12:12:20'), ('12:16:00', '12:21:20'),
                  ('12:28:30', '12:33:20'), ('12:35:35', '12:37:22')],
         'ph': [('11:50:40', '11:53:20'), ('12:09:00', '12:12:20'), ('12:16:00', '12:21:20'), ('12:28:30', '12:33:20'),
                ('12:35:35', '12:37:22')],
         'rpm': [('12:33:50', '12:34:05'), ('12:35:35', '12:37:22')]}
# True faults: readings that cannot be physical. Motor turning with no command (rpm 1,500 at motor 0;
# temperature falling 6 °C in 4 min at idle; pH disturbed), wires handled at 12:12 (temperature -3 °C in a
# minute at idle), the pH board being connected (temperature +0.6 °C in 10 s, bench log).
TRUE = {'rpm': [('11:53:30', '11:57:42'), ('12:05:30', '12:05:50')],
        'temp': [('11:47:20', '11:49:30'), ('11:53:30', '11:57:42'), ('12:12:20', '12:15:30')],
        'ph': [('11:53:30', '11:57:42'), ('12:12:20', '12:15:30')]}
# Interference: a reading shifts when an actuator switches (heater current moves pH by about 1, stirrer
# start and stop move pH and temperature). A wiring problem, but nobody acted wrongly: counted apart.
INTERFERENCE = {'temp': [('12:23:00', '12:24:40'), ('12:33:30', '12:36:00')],
                'ph': [('12:23:00', '12:27:40'), ('12:33:30', '12:36:00')], 'rpm': []}
# A process fault the detector is not built to see: acid doses with no effect (empty bottles), pH about 7.1
# against a target of 5. Reported as a miss; the alarms inside it came from the stirrer starting.
PROCESS = {'ph': [('12:34:09', '12:37:22')]}
# Left out: a just-connected pH probe settling, and the minutes of repeated controller restarts.
EXCLUDED = {'temp': [('12:05:30', '12:09:00')], 'rpm': [('12:05:50', '12:09:00')],
            'ph': [('11:48:30', '11:50:40'), ('12:05:30', '12:09:00')]}


def load_real():
    doc = json.loads(REPLAY.read_text(encoding='utf-8'))
    start = datetime.fromisoformat(doc['start_utc'].replace('Z', '+00:00'))
    return [((start + timedelta(milliseconds=o)).strftime('%H:%M:%S'), o / 1000, f) for _, o, f in doc['rows']]


def noise_library(real):
    """Residuals about a 61 s centred mean, per quiet stretch, and the largest slow drift rate seen."""
    lib, rates = {}, {}
    for k in KEYS:
        segs, slopes = [], []
        for a, b in QUIET[k]:
            x = [f[k] for c, _, f in real if a <= c <= b and f[k] is not None]
            if len(x) < 10:
                continue
            res = []
            for i in range(len(x)):
                w = x[max(0, i - 30): i + 31]
                res.append(x[i] - sum(w) / len(w))
            segs.append(res)
            n = len(x)
            mt, mx = (n - 1) / 2, sum(x) / n
            slopes.append(sum((i - mt) * (v - mx) for i, v in enumerate(x)) / sum((i - mt) ** 2 for i in range(n)))
        lib[k] = segs
        rates[k] = 0.0 if k == 'rpm' else max(abs(s) for s in slopes)
    return lib, rates


def resample(segs, n, rng, block=30):
    out = []
    weights = [len(s) for s in segs]
    while len(out) < n:
        s = rng.choices(segs, weights)[0]
        i = rng.randrange(0, max(1, len(s) - block))
        out.extend(s[i:i + block])
    return out[:n]


def slow_drift(rate, n, rng):
    out, v, r = [], 0.0, 0.0
    for t in range(n):
        if t % 300 == 0:
            r = rng.uniform(-rate, rate)
        v += r
        out.append(v)
    return out


# ---- normal operation from the simulator ----
class RigPaced(DemoBioreactor):
    # The simulator heats at about 0.06 C/s at its 60 % cap; the rig heated at about 0.03 C/s on 9 Dec
    # (24.6 to 31 C in 3.5 min) at the same cap. The benchmark plant keeps the 60 % cap the rig reports but
    # takes away half of each step's heating, giving the measured ramp, which is where a moving baseline is
    # most likely to raise false alarms.
    HEAT_SLOWDOWN = 0.5
    # The simulator moves pH 0.005 per second of pumping, so a dose barely registers and the dosing check would
    # call every normal run a failure. The benchmark plant moves 0.1 pH per second (0.05 per 0.5 s dose): an
    # assumption, since 9 Dec gave no working dose to measure.
    PH_RESPONSE = 0.1

    def _advance(self):
        acid, base, before, heater = self._acid_ms, self._base_ms, self.previous, self.heater
        super()._advance()
        self.values['temp'] -= self.HEAT_SLOWDOWN * 0.12 * (heater + self.heater) / 2 * (self.previous - before)
        self.values['ph'] += ((self._base_ms - base) - (self._acid_ms - acid)) / 1000 * (self.PH_RESPONSE - 0.005)


def normal_run(seed, lib, rates):
    rng = random.Random(seed)
    clock = [1000.0]
    sim = RigPaced(clock=lambda: clock[0])
    ids = iter(range(1, 10 ** 6))

    def send(action, target=None, values=None):
        cmd = {'v': 1, 'type': 'command', 'id': f'e{seed}-{next(ids)}', 'boot_id': sim.boot_id,
               'expires_uptime_ms': (sim.uptime() + 5000) & UINT32, 'action': action}
        if target:
            cmd['target'] = target
        if values:
            cmd['values'] = values
        sim.apply(cmd)

    ev = defaultdict(list)
    ev[rng.randint(20, 60)].append(lambda: (send('setpoints', values={'rpm': rng.choice([500, 800, 1000, 1200])}), send('start', 'stir')))
    ev[rng.randint(60, 120)].append(lambda: (send('setpoints', values={'temp': rng.choice([28.0, 29.0, 30.0, 31.0, 32.0])}), send('start', 'heat')))
    ev[rng.randint(120, 200)].append(lambda: (send('setpoints', values={'ph': round(rng.uniform(4.5, 6.5), 1)}), send('start', 'ph')))
    gaps = set()
    for _ in range(rng.randint(4, 6)):
        t = rng.randint(300, 1150)
        kind = rng.choice(['sp_rpm', 'sp_temp', 'sp_ph', 'idle', 'gap'])
        if kind == 'sp_rpm':
            ev[t].append(lambda: send('setpoints', values={'rpm': rng.choice([500, 700, 800, 1000, 1200])}))
        elif kind == 'sp_temp':
            ev[t].append(lambda: send('setpoints', values={'temp': rng.choice([27.0, 28.0, 29.0, 30.0, 31.0, 32.0])}))
        elif kind == 'sp_ph':
            ev[t].append(lambda: send('setpoints', values={'ph': round(rng.uniform(4.0, 6.8), 1)}))
        elif kind == 'idle':
            target = rng.choice(['heat', 'ph', 'stir'])
            ev[t].append(lambda target=target: send('idle', target))
            ev[t + rng.randint(20, 60)].append(lambda target=target: send('start', target))
        else:
            gaps.update(range(t, t + rng.randint(6, 12)))
    noise = {k: resample(lib[k], LENGTH_S, rng) for k in KEYS}
    drift = {k: slow_drift(rates[k], LENGTH_S, rng) for k in KEYS}
    packets = []
    for s in range(LENGTH_S):
        clock[0] = 1000.0 + s
        for fn in ev.get(s, []):
            fn()
        p = sim.sample()
        p.pop('diagnostics', None)
        p.pop('simulation', None)  # real noise is added below, so the checks that skip simulated data apply
        if p['temp'] is not None:
            p['temp'] += noise['temp'][s] + drift['temp'][s]
        if p['ph'] is not None:
            p['ph'] += noise['ph'][s] + drift['ph'][s]
        if p['rpm'] is not None and p['rpm'] > 50:
            p['rpm'] += noise['rpm'][s]
        packets.append(None if s in gaps else p)
    return packets


def changes(packets):
    """Seconds at which the detector restarts a channel's baseline: target or run change, or data after a gap."""
    out = {k: [] for k in KEYS}
    last, prev_s = {}, None
    for s, p in enumerate(packets):
        if p is None:
            continue
        for k in KEYS:
            sig = (p['sp_' + k], p['run'][RUN_KEY[k]])
            if last.get(k) != sig or (prev_s is not None and s - prev_s >= 5):
                out[k].append(s)
            last[k] = sig
        prev_s = s
    return out


# ---- faults ----
def inject(packets, ch, kind, size, dur, rng, chg):
    """Return faulted copy and the fault window [start, end), or None if no place fits."""
    pk = [None if p is None else dict(p) for p in packets]
    n = len(pk)

    def ok(t0, t1):
        if t1 > n:
            return False
        for s in range(t0, t1):
            p = pk[s]
            if p is None or p[ch] is None or (ch == 'rpm' and not p['run']['stir']):
                return False
        return True

    sign = rng.choice((-1, 1))
    if kind == 'no_effect':
        # The output is on but the reading never moves toward the target: heater with no effect, or a
        # stirrer that cannot reach its target (as at 1,500 rpm on 9 Dec, motor saturated).
        starts = [t for t in chg[ch] if 20 < t < n - 240 and pk[t] and pk[t]['run'][RUN_KEY[ch]]]
        if not starts:
            return None
        t0 = rng.choice(starts)
        t1 = next((t for t in chg[ch] if t > t0), n)
        if t1 - t0 < 120:
            return None
        level = packets[t0][ch] if ch in ('temp', 'ph') else 0.75 * pk[t0]['sp_rpm']
        for s in range(t0, t1):
            if pk[s] is not None and pk[s][ch] is not None:
                # Heater on but the reading stays where it started; motor saturated at 75 % of the target.
                # Noise at the real sd measured on 9 Dec (0.016 C, 7.2 rpm).
                if ch == 'temp':
                    pk[s][ch] = level + rng.gauss(0, 0.016)
                elif ch == 'ph':
                    pk[s][ch] = level + rng.gauss(0, 0.015)
                else:
                    pk[s][ch] = min(packets[s][ch], level + rng.gauss(0, 7.2))
        return pk, (t0, t1)
    for _ in range(200):
        if kind == 'near_change':
            cands = [t for t in chg[ch] if 250 < t < n - dur - 20]
            if not cands:
                return None
            t0 = rng.choice(cands) + rng.randint(0, 13)
        else:
            t0 = rng.randint(300, n - dur - 20 if kind != 'drift' else n - dur)
        t1 = t0 + max(dur, 1)
        if ok(t0, t1):
            break
    else:
        return None
    if kind == 'drift':
        t1 = n  # a drifted sensor stays drifted
    frozen = pk[t0][ch]
    for s in range(t0, t1):
        p = pk[s]
        if p is None or p[ch] is None:
            continue
        if kind in ('step', 'near_change', 'spike', 'long_step'):
            p[ch] += sign * size
        elif kind == 'drift':
            p[ch] += sign * size * min(1.0, (s - t0) / dur)
        elif kind == 'stuck':
            p[ch] = frozen
        elif kind == 'noise':
            p[ch] += rng.gauss(0, size)
    return pk, (t0, t1)


def _smooth(packets, ch, s):
    w = [p[ch] for p in packets[max(0, s - 15): s + 16] if p is not None and p[ch] is not None]
    return sum(w) / len(w) if w else packets[s][ch]


# ---- run the detector ----
def alarms(packets, times, cfg):
    t = [0.0]
    det = FaultDetector(clock=lambda: t[0], **cfg)
    on, out = {}, {k: [] for k in KEYS}
    for p, s in zip(packets, times):
        t[0] = s
        events = det.consume(p) if p is not None else []
        events += det.tick()
        for a in events:
            fam, _, k = a['code'].partition(':')
            if fam in FAMILIES and k in out:
                if a['active']:
                    on[(fam, k)] = s
                elif (fam, k) in on:
                    out[k].append((on.pop((fam, k)), s, fam))
    end = times[-1] + 1
    for (fam, k), s in on.items():
        out[k].append((s, end, fam))
    for k in out:
        out[k].sort()
    return out


FAMILIES = ('anomaly', 'stuck', 'no_response')


def wilson(k, n, z=1.96):
    if n == 0:
        return (float('nan'), float('nan'))
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (max(0.0, c - h), min(1.0, c + h))


def score_run(al, packets, fault):
    """fault: (ch, (t0, t1)) or None. Returns per-run counts."""
    n = len(packets)
    r = {'tp': 0, 'fn': 0, 'fp': 0, 'delay': None, 'clear': None, 'fp_s': 0, 'free_s': 0, 'fp_durs': [],
         'fp_fams': [], 'after': 0}
    win = {}
    if fault:
        ch, (t0, t1) = fault
        win[ch] = (t0, t1 + TOL_S)
        hits = [a for a in al[ch] if t0 <= a[0] < max(t1, t0 + TOL_S)]
        if hits:
            r['tp'] = 1
            r['delay'] = hits[0][0] - t0
            r['clear'] = None if hits[-1][1] >= n else hits[-1][1] - t1
        else:
            r['fn'] = 1
        r['after'] = sum(1 for a in al[ch] if t1 <= a[0] < t1 + TOL_S)
    for k in KEYS:
        for a, b, fam in al[k]:
            if k in win and win[k][0] <= a < win[k][1]:
                continue
            r['fp'] += 1
            r['fp_durs'].append(b - a)
            r['fp_fams'].append(fam)
        busy = set()
        for a, b, _ in al[k]:
            busy.update(range(int(a), int(b)))
        for s, p in enumerate(packets):
            if p is None or p[k] is None or (k in win and win[k][0] <= s < win[k][1]):
                continue
            r['free_s'] += 1
            r['fp_s'] += s in busy
    return r


# ---- jobs (picklable for the process pool) ----
_LIB = None
_CACHE = {}


def _init(lib, rates, detector=None):
    global _LIB
    _LIB = (lib, rates)
    use_detector(detector)


def use_detector(path):
    """Score another copy of the detector, e.g. the committed one: git show HEAD:interface/fault_detector.py > old.py"""
    global FaultDetector
    if path:
        import importlib.util
        spec = importlib.util.spec_from_file_location('other_fault_detector', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        FaultDetector = module.FaultDetector


def background(i):
    """Normal run i, built in the worker (deterministic by seed) so nothing large crosses processes."""
    if i not in _CACHE:
        if len(_CACHE) > 4:
            _CACHE.clear()
        pk = normal_run(i, *_LIB)
        _CACHE[i] = (pk, changes(pk))
    return _CACHE[i]


def job(args):
    cfg, bg_i, specs = args
    packets, chg = background(bg_i)
    out = []
    for spec in specs:
        if spec is None:
            al = alarms(packets, list(range(len(packets))), cfg)
            out.append((bg_i, None, score_run(al, packets, None)))
            continue
        ch, kind, size, dur, seed = spec
        res = inject(packets, ch, kind, size, dur, random.Random(seed), chg)
        if res is None:
            out.append((bg_i, spec, None))
            continue
        pk, w = res
        al = alarms(pk, list(range(len(pk))), cfg)
        out.append((bg_i, spec, score_run(al, pk, (ch, w))))
    return out


def summarise(results):
    per = defaultdict(lambda: {'tp': 0, 'fn': 0, 'fp': 0, 'delays': [], 'clears': [], 'stuck_on': 0, 'after': 0})
    normal = {'fp': 0, 'fp_s': 0, 'free_s': 0, 'durs': [], 'fams': defaultdict(int)}
    all_fp = all_free = all_fps = 0
    for bg_i, spec, r in results:
        if r is None:
            continue
        all_fp += r['fp']
        all_fps += r['fp_s']
        all_free += r['free_s']
        if spec is None:
            for x in ('fp', 'fp_s', 'free_s'):
                normal[x] += r[x]
            normal['durs'] += r['fp_durs']
            for fam in r['fp_fams']:
                normal['fams'][fam] += 1
            continue
        ch, kind, size, dur, _ = spec
        c = per[(ch, kind, size)]
        c['tp'] += r['tp']
        c['fn'] += r['fn']
        c['fp'] += r['fp']
        c['after'] += r['after']
        if r['delay'] is not None:
            c['delays'].append(r['delay'])
        if r['tp'] and kind in ('step', 'spike', 'noise', 'near_change', 'stuck', 'long_step'):
            if r['clear'] is None:
                c['stuck_on'] += 1
            else:
                c['clears'].append(r['clear'])
    hours = normal['free_s'] / 3 / 3600  # channel-seconds over three channels -> run hours
    return per, normal, hours, (all_fp, all_fps, all_free)


def metrics(per, keys_filter):
    tp = sum(per[k]['tp'] for k in per if keys_filter(k))
    fn = sum(per[k]['fn'] for k in per if keys_filter(k))
    fp = sum(per[k]['fp'] for k in per if keys_filter(k))
    rec = tp / (tp + fn) if tp + fn else float('nan')
    prec = tp / (tp + fp) if tp + fp else float('nan')
    f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
    return tp, fn, fp, rec, prec, f1


def meaningful(k):
    ch, kind, size = k
    return kind == 'step' and size >= MEANINGFUL[ch]


def plan(bgs_idx, reps, seed0):
    rng = random.Random(seed0)
    items = [(i, None) for i in bgs_idx]
    for ch in KEYS:
        for kind, size, dur in FAULTS[ch]:
            for r in range(reps):
                items.append((rng.choice(bgs_idx), (ch, kind, size, dur, rng.randrange(10 ** 9))))
    return items


def run_cfg(pool, cfg, items):
    by_bg = defaultdict(list)
    for bg_i, spec in items:
        by_bg[bg_i].append(spec)
    res = []
    for out in pool.map(job, [(cfg, i, specs) for i, specs in sorted(by_bg.items())], chunksize=2):
        res.extend(out)
    return res


# ---- real data ----
def in_any(c, spans):
    return any(a <= c <= b for a, b in spans)


def real_eval(real, cfg):
    times = [o for _, o, _ in real]
    packets = [f for _, _, f in real]
    al = alarms(packets, times, cfg)
    clock = {o: c for c, o, _ in real}
    rows = []
    for k in KEYS:
        for a, b, fam in al[k]:
            c = clock.get(a) or min(clock.items(), key=lambda kv: abs(kv[0] - a))[1]
            lab = ('true fault' if in_any(c, [(x, (datetime.strptime(y, '%H:%M:%S') + timedelta(seconds=TOL_S)).strftime('%H:%M:%S')) for x, y in TRUE[k]])
                   else 'true fault (dosing)' if fam == 'no_response' and in_any(c, PROCESS.get(k, []))
                   else 'interference' if in_any(c, INTERFERENCE[k]) else 'excluded' if in_any(c, EXCLUDED[k]) else 'false alarm')
            rows.append((k, c, round(b - a), lab, fam))
    # detection of each true window: an alarm onset inside it (+TOL)
    det = {}
    for k in KEYS:
        det[k] = []
        for x, y in TRUE[k]:
            y2 = (datetime.strptime(y, '%H:%M:%S') + timedelta(seconds=TOL_S)).strftime('%H:%M:%S')
            hit = [clock[a] for a, _, _ in al[k] if a in clock and x <= clock[a] <= y2]
            det[k].append((x, y, hit[0] if hit else None))
    clean = {k: sum(1 for c, _, f in real if f[k] is not None and not in_any(c, TRUE[k] + INTERFERENCE[k] + EXCLUDED[k])) for k in KEYS}
    return rows, det, clean


def fmt(x, d=2):
    return '--' if x is None or (isinstance(x, float) and math.isnan(x)) else f'{x:.{d}f}'


def report(cfg, per, normal, hours, totals, real_rows, real_det, real_clean, title):
    L = [f'## {title}', '', f"Settings: threshold {cfg['threshold']}, held {cfg['sustain']} s, baseline {cfg['window']} samples, "
         f"warm-up {cfg['warmup']} samples.", '']
    tp, fn, fp, rec, prec, f1 = metrics(per, meaningful)
    fa_h = normal['fp'] / hours if hours else float('nan')
    fpr = normal['fp_s'] / normal['free_s'] if normal['free_s'] else float('nan')
    all_fp, all_fps, all_free = totals
    L += ['### Against the pass bar', '',
          '| Measure | Result | Bar | Pass |', '|---|---|---|---|']
    lo, hi = wilson(tp, tp + fn)
    delays = [d for k in per if meaningful(k) for d in per[k]['delays']]
    clears = [d for k in per if meaningful(k) for d in per[k]['clears']]
    stuck = sum(per[k]['stuck_on'] for k in per if meaningful(k))
    md = st.median(delays) if delays else float('nan')
    mc = st.median(clears) if clears else float('nan')
    L.append(f'| Recall, sustained steps of 0.5 °C, 0.2 pH, 50 rpm or more | {rec:.2f} ({tp}/{tp + fn}, 95 % {lo:.2f}-{hi:.2f}) | {PASS_BAR["recall"]} | {"yes" if rec >= PASS_BAR["recall"] else "no"} |')
    L.append(f'| Median detection delay | {fmt(md, 0)} s | {PASS_BAR["median_delay_s"]} s | {"yes" if md <= PASS_BAR["median_delay_s"] else "no"} |')
    L.append(f'| False alarms per hour, normal operation, three readings | {fa_h:.2f} ({normal["fp"]} in {hours:.1f} h) | {PASS_BAR["false_alarms_per_hour"]} | {"yes" if fa_h <= PASS_BAR["false_alarms_per_hour"] else "no"} |')
    L.append(f'| False-positive rate, share of fault-free seconds in alarm | {100 * fpr:.2f} % | {100 * PASS_BAR["fpr_seconds"]:.1f} % | {"yes" if fpr <= PASS_BAR["fpr_seconds"] else "no"} |')
    L.append(f'| Precision on the benchmark (those steps, plus every false alarm in their runs) | {prec:.2f} ({tp} TP, {fp} FP) | {PASS_BAR["precision"]} | {"yes" if prec >= PASS_BAR["precision"] else "no"} |')
    L.append(f'| F1 | {f1:.2f} | | |')
    durs = sorted(normal['durs'])
    if durs:
        L.append(f'| False alarm length, normal operation | median {st.median(durs):.0f} s, longest {durs[-1]:.0f} s; '
                 f'{sum(d >= 120 for d in durs)} of {len(durs)} lasted 2 min or more | | |')
    L.append(f'| Alarm end relative to the fault ending (median; negative means it cleared during the fault) | {fmt(mc, 0)} s; {stuck} stayed on to the end of the run | {PASS_BAR["clear_s"]} s | {"yes" if (mc <= PASS_BAR["clear_s"] and stuck == 0) else "no"} |')
    fams = ', '.join(f'{fam} {normal["fams"][fam]}' for fam in FAMILIES)
    L.append(f'| False alarms in normal operation by check | {fams} | | |')
    long_keys = [k for k in per if k[1] == 'long_step']
    long_clears = [d for k in long_keys for d in per[k]['clears']]
    L.append(f'| 4-minute steps: alarms that start when the fault ends | {sum(per[k]["after"] for k in long_keys)} '
             f'in {sum(per[k]["tp"] + per[k]["fn"] for k in long_keys)} faults; alarm end relative to fault end, '
             f'median {fmt(st.median(long_clears) if long_clears else None, 0)} s | | |')
    L += ['', '### Recall by fault type and size', '',
          '| Reading | Fault | Size | Recall (detected/injected) | Median delay | Precision | F1 |', '|---|---|---|---|---|---|---|']
    for ch in KEYS:
        for kind, size, dur in FAULTS[ch]:
            c = per.get((ch, kind, size))
            if not c:
                continue
            n = c['tp'] + c['fn']
            r = c['tp'] / n if n else float('nan')
            p = c['tp'] / (c['tp'] + c['fp']) if c['tp'] + c['fp'] else float('nan')
            f = 2 * p * r / (p + r) if (p + r) and not math.isnan(p) else 0.0
            sz = '' if kind in ('stuck', 'no_effect') else f'{size:g} {UNIT[ch]}' + (' sd' if kind == 'noise' else '')
            L.append(f"| {ch} | {KIND_TEXT[kind]} | {sz} | {r:.2f} ({c['tp']}/{n}) | {fmt(st.median(c['delays']) if c['delays'] else None, 0)} s | {fmt(p)} | {fmt(f)} |")
    if real_rows is not None:
        L += ['', '### Real data, 9 Dec 2026 (counts; one day, 55 minutes)', '']
        for k in KEYS:
            hrs = real_clean[k] / 3600
            n_fp = sum(1 for r in real_rows if r[0] == k and r[3] == 'false alarm')
            L.append(f'- {k}: true faults detected {sum(1 for d in real_det[k] if d[2])} of {len(real_det[k])} '
                     f"({', '.join(f'{x}-{y}: ' + (f'yes at {h}' if h else 'missed') for x, y, h in real_det[k])}); "
                     f"alarms on interference {sum(1 for r in real_rows if r[0] == k and r[3] == 'interference')}; "
                     f'false alarms {n_fp} in {hrs * 60:.0f} min of clean data')
        for k, spans in PROCESS.items():
            for x, y in spans:
                hit = [r[1] for r in real_rows if r[0] == k and r[3] == 'true fault (dosing)']
                L.append(f'- {k}: acid doses with no effect (empty bottles), {x}-{y}: '
                         + (f'detected at {hit[0]} by the dosing check.' if hit else 'missed.'))
        n_true = sum(1 for r in real_rows if r[3].startswith('true fault'))
        n_int = sum(1 for r in real_rows if r[3] == 'interference')
        n_false = sum(1 for r in real_rows if r[3] == 'false alarm')
        n_all = n_true + n_int + n_false
        if n_all:
            L.append(f'- Alarms: {n_all} in all; {n_true} on true faults, {n_int} on interference, {n_false} on clean data. '
                     f'Precision {n_true / n_all:.2f} if interference counts as false, '
                     f'{(n_true + n_int) / n_all:.2f} if it counts as a wiring fault.')
        n_s = {lab: sum(r[2] for r in real_rows if r[3].startswith(lab)) for lab in ('true fault', 'interference')}
        L.append(f'- Seconds in alarm: {n_s["true fault"]} on true faults, {n_s["interference"]} on interference. '
                 f'pH in alarm {sum(r[2] for r in real_rows if r[0] == "ph" and "12:22:00" <= r[1] <= "12:37:22")} s '
                 'of the 12:22-12:37 run (901 s of pH data).')
        L += ['', '| Reading | Check | Alarm at | Lasted | Label |', '|---|---|---|---|---|']
        for k, c, dur, lab, fam in sorted(real_rows, key=lambda r: r[1]):
            L.append(f'| {k} | {fam} | {c} | {dur} s | {lab} |')
    return '\n'.join(L) + '\n', dict(recall=rec, precision=prec, f1=f1, fa_h=fa_h, fpr=fpr, delay=md, clear=mc, stuck=stuck)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', type=Path, default=ROOT / 'build' / 'detector-eval')
    ap.add_argument('--backgrounds', type=int, default=150)
    ap.add_argument('--reps', type=int, default=20)
    ap.add_argument('--sweep', action='store_true')
    ap.add_argument('--detector', type=Path, help='score this fault_detector.py instead of interface/fault_detector.py')
    ap.add_argument('--name', default='default', help='report file name')
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    real = load_real()
    lib, rates = noise_library(real)
    print('noise: residual sd', {k: round(st.pstdev([v for s in lib[k] for v in s]), 4) for k in KEYS}, 'drift per s', rates)
    half = args.backgrounds // 2
    tune_idx, test_idx = list(range(half)), list(range(half, args.backgrounds))
    all_items = plan(list(range(args.backgrounds)), args.reps, 1)
    use_detector(args.detector)
    with ProcessPoolExecutor(initializer=_init, initargs=(lib, rates, args.detector)) as pool:
        res = run_cfg(pool, DEFAULT, all_items)
        per, normal, hours, totals = summarise(res)
        rr, rd, rc = real_eval(real, DEFAULT)
        text, m = report(DEFAULT, per, normal, hours, totals, rr, rd, rc, 'Dashboard settings (all runs)')
        (args.out / (args.name + '.md')).write_text(text, encoding='utf-8')
        print(text)
        if args.sweep:
            tune_items = plan(tune_idx, max(6, args.reps // 2), 2)
            test_items = plan(test_idx, args.reps, 3)
            grid = [dict(threshold=th, sustain=su, window=wi, warmup=10)
                    for th in (3.0, 3.5, 4.5, 6.0) for su in (1, 3, 5, 8) for wi in (30, 60)]
            rows = []
            for cfg in grid:
                per_t, norm_t, h_t, tot_t = summarise(run_cfg(pool, cfg, tune_items))
                tp, fn, fp, rec, prec, f1 = metrics(per_t, meaningful)
                fa = norm_t['fp'] / h_t
                rows.append((cfg, rec, prec, f1, fa))
                print('tune', cfg, f'recall {rec:.2f} precision {prec:.2f} F1 {f1:.2f} false/h {fa:.2f}', flush=True)
            # Best on the tuning half: highest recall with at most the allowed false alarms, then F1.
            ok = [r for r in rows if r[4] <= PASS_BAR['false_alarms_per_hour']]
            best = max(ok or rows, key=lambda r: (round(r[1], 2), r[3]))[0]
            out = []
            for cfg, label in ((DEFAULT, 'Dashboard settings, held-out runs'), (best, 'Best on the tuning half, held-out runs')):
                per_h, norm_h, h_h, tot_h = summarise(run_cfg(pool, cfg, test_items))
                rr2, rd2, rc2 = real_eval(real, cfg)
                t2, m2 = report(cfg, per_h, norm_h, h_h, tot_h, rr2, rd2, rc2, label)
                out.append(t2)
            sweep_md = ['## Settings tried on the tuning half', '', '| Threshold | Held | Baseline | Recall | Precision | F1 | False alarms/h |', '|---|---|---|---|---|---|---|']
            for cfg, rec, prec, f1, fa in rows:
                sweep_md.append(f"| {cfg['threshold']} | {cfg['sustain']} s | {cfg['window']} | {rec:.2f} | {prec:.2f} | {f1:.2f} | {fa:.2f} |")
            (args.out / 'sweep.md').write_text('\n'.join(out) + '\n' + '\n'.join(sweep_md) + '\n', encoding='utf-8')
            print('\n'.join(out))
            print('best', best)


if __name__ == '__main__':
    main()
