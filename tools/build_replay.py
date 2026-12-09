"""Turn a dashboard CSV log into a replay file the dashboard can play back at real speed.

    python tools/build_replay.py LOG.csv --name 2026-12-09 [--extra RECORDING.jsonl ...]

LOG.csv is the file from the dashboard's CSV button (Diagnose), or any CSV with the same 26 columns.
--extra adds raw telemetry lines (one JSON object per line, as the Nano sends them) for the same
boot and sequence numbers: their `diagnostics` and `configured` fill what the CSV does not keep.
A restart with no raw line keeps the commissioned state of the restart before it (all off if none).

Writes interface/web/replay/NAME.json. Open the dashboard with ?replay=NAME to play it
(?replay alone plays the newest file this tool wrote, listed in interface/web/replay/index.json).
Gaps longer than --gap-cap seconds, while the controller was off or being uploaded, are shortened.
--data copies CSV files (the dashboard log, or per-loop exports) to interface/web/replay/data/ and lists
them beside the replay in the Connection panel, so a teammate can download the same readings.
"""
import argparse
import csv
import json
import re
import shutil
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / 'interface' / 'web' / 'replay'
NAME_RE = re.compile(r'^[0-9A-Za-z][0-9A-Za-z_-]{0,40}$')
COLUMNS = ['received_utc', 'boot_id', 'seq', 'uptime_ms', 'simulation', 'temp_C', 'pH', 'rpm', 'sp_temp', 'sp_ph', 'sp_rpm',
           'heater', 'motor', 'acid', 'base', 'acid_ms', 'base_ms', 'temp_valid', 'ph_valid', 'rpm_valid', 'heat_run', 'ph_run',
           'stir_run', 'mixing', 'stir_mode', 'faults']
OFF = {'heat': False, 'ph': False, 'stir': False}
# Download labels for the export files' first word; any other file keeps its own name.
DATA_LABELS = {'bioreactor': 'All readings', 'temperature': 'Temperature', 'heating': 'Heating', 'ph': 'pH',
               'stirring': 'Stirring'}


def flag(text):
    t = str(text).strip().lower()
    if t not in ('true', 'false'):
        raise ValueError(f'expected true or false, got {text!r}')
    return t == 'true'


def number(text):
    return None if str(text).strip() == '' else float(text)


def whole(text):
    return int(float(text))


def when(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00'))


def copy_data(paths):
    files = []
    for path in map(Path, paths):
        if path.suffix.lower() != '.csv' or not NAME_RE.match(path.stem):
            raise SystemExit(f'--data {path}: give .csv files named with letters, digits, - and _ only')
        (OUT_DIR / 'data').mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, OUT_DIR / 'data' / path.name)
        files.append({'href': f'replay/data/{path.name}', 'label': DATA_LABELS.get(path.stem.split('_')[0].lower(), path.stem)})
    return files


def read_log(path):
    with open(path, newline='', encoding='utf-8-sig') as fh:
        reader = csv.reader(fh)
        header = next(reader)
        if header != COLUMNS:
            raise SystemExit(f'{path}: not a dashboard CSV log (expected its 26 columns)')
        return [dict(zip(header, row)) for row in reader if row]


def read_extra(paths):
    extra = {}
    for path in paths:
        for line in open(path, encoding='utf-8'):
            if line.strip():
                d = json.loads(line)
                key = (d['boot_id'], d['seq'])
                extra[key] = {**extra.get(key, {}), **d}
    return extra


def telemetry(row, configured, diagnostics):
    valid = {'temp': flag(row['temp_valid']), 'ph': flag(row['ph_valid']), 'rpm': flag(row['rpm_valid'])}
    d = {
        'boot_id': row['boot_id'], 'seq': whole(row['seq']), 'uptime_ms': whole(row['uptime_ms']),
        'temp': number(row['temp_C']) if valid['temp'] else None,
        'ph': number(row['pH']) if valid['ph'] else None,
        'rpm': number(row['rpm']) if valid['rpm'] else None,
        'sp_temp': number(row['sp_temp']), 'sp_ph': number(row['sp_ph']), 'sp_rpm': number(row['sp_rpm']),
        'heater': number(row['heater']), 'motor': number(row['motor']),
        'acid': number(row['acid']), 'base': number(row['base']),
        'acid_ms': whole(row['acid_ms']), 'base_ms': whole(row['base_ms']),
        'valid': valid,
        'run': {'heat': flag(row['heat_run']), 'ph': flag(row['ph_run']), 'stir': flag(row['stir_run'])},
        'configured': configured,
        'faults': json.loads(row['faults']) if row['faults'] else {'heating': [], 'ph': [], 'stirring': [], 'system': []},
        'mixing': flag(row['mixing']), 'stir_mode': row['stir_mode'],
    }
    if diagnostics:
        d['diagnostics'] = diagnostics
    return d


def marks_for(rows):
    """Plain-language moments to jump to: restarts, loops started, and the motor turning with no command."""
    marks, quiet = [], 0
    for i, (_, _, d) in enumerate(rows):
        p = rows[i - 1][2] if i else None
        if p is None:
            marks.append((i, 'Recording starts'))
            continue
        if d['boot_id'] != p['boot_id']:
            on = [k for k in ('heat', 'ph', 'stir') if d['configured'][k]]
            marks.append((i, 'Controller restarted' + (', all three commissioned' if len(on) == 3 else '')))
        for sub, label in (('heat', 'Heating started'), ('stir', 'Stirring started'), ('ph', 'pH control started')):
            if d['run'][sub] and not (p['run'][sub] and p['boot_id'] == d['boot_id']):
                marks.append((i, label))
        # Three samples in a row turning while the Nano drives nothing.
        turning = (d['rpm'] or 0) > 50 and not d['motor'] and not d['run']['stir']
        quiet = quiet + 1 if turning else 0
        if quiet == 3:
            marks.append((i - 2, 'Motor turning with no command'))
    marks.sort()
    return [{'i': i, 'label': label} for i, label in marks]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('log', help='dashboard CSV log')
    ap.add_argument('--name', required=True, help='replay name, e.g. 2026-12-09 (letters, digits, - and _)')
    ap.add_argument('--title', default='', help='shown on the dashboard, e.g. "Real rig, 9 Dec 2026"')
    ap.add_argument('--extra', nargs='*', default=[], help='raw telemetry JSON lines for diagnostics and commissioned state')
    ap.add_argument('--gap-cap', type=float, default=15.0, help='longest pause kept, in seconds (default 15)')
    ap.add_argument('--data', nargs='*', default=[], help='CSV files to offer for download beside the replay')
    args = ap.parse_args()
    if not NAME_RE.match(args.name):
        raise SystemExit('--name: use letters, digits, - and _ only')

    log = read_log(args.log)
    if not log:
        raise SystemExit('The log has no rows')
    extra = read_extra(args.extra)
    configured_by_boot, last_configured = {}, dict(OFF)
    for row in log:
        boot = row['boot_id']
        if boot not in configured_by_boot:
            seen = next((e['configured'] for (b, _), e in extra.items() if b == boot and 'configured' in e), None)
            configured_by_boot[boot] = dict(seen) if seen else dict(last_configured)
            last_configured = configured_by_boot[boot]

    start = when(log[0]['received_utc'])
    rows, played, prev = [], 0.0, start
    for row in log:
        at = when(row['received_utc'])
        step = (at - prev).total_seconds()
        played += min(max(step, 0.0), args.gap_cap)
        prev = at
        e = extra.get((row['boot_id'], whole(row['seq'])), {})
        rows.append((round(played * 1000), round((at - start).total_seconds() * 1000),
                     telemetry(row, configured_by_boot[row['boot_id']], e.get('diagnostics'))))

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    doc = {
        'v': 1, 'name': args.name, 'title': args.title or f'Real rig, {start:%d %b %Y}',
        'start_utc': log[0]['received_utc'], 'end_utc': log[-1]['received_utc'], 'gap_cap_s': args.gap_cap,
        'marks': marks_for(rows),
        'rows': [[t, o, d] for t, o, d in rows],
    }
    out = OUT_DIR / f'{args.name}.json'
    out.write_text(json.dumps(doc, separators=(',', ':'), allow_nan=False), encoding='utf-8')
    index_path = OUT_DIR / 'index.json'
    index = json.loads(index_path.read_text(encoding='utf-8')) if index_path.is_file() else {}
    # The dashboard's Connection panel lists these, newest real recording first.
    entries = {e['name']: e for e in index.get('replays', []) if isinstance(e, dict)}
    entries[args.name] = {'name': args.name, 'title': doc['title'], 'files': copy_data(args.data)}
    index['replays'] = sorted(entries.values(), key=lambda e: e['name'])
    index['latest'] = args.name
    index_path.write_text(json.dumps(index, indent=1) + '\n', encoding='utf-8')
    span = (when(log[-1]['received_utc']) - start).total_seconds()
    print(f'{out.relative_to(ROOT)}: {len(rows)} samples, {start:%H:%M:%S} to {when(log[-1]["received_utc"]):%H:%M:%S} UTC '
          f'({span / 60:.1f} min recorded, plays in {played / 60:.1f} min), {len(doc["marks"])} marks')
    for m in doc['marks']:
        print(f'  {log[m["i"]]["received_utc"][11:19]}  {m["label"]}')


if __name__ == '__main__':
    main()
