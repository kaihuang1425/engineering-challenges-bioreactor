#!/usr/bin/env python3
"""Rendered dashboard smoke, using a private local demo process and Chromium.

Optional test dependency: pip install playwright
Usage: python tools/check_dashboard_browser.py --chromium /path/to/chromium
       --project /path/to/extracted/group31 --screenshots /optional/output/folder

The server and browser start in this same process/session; no account, existing
browser, UCL broker or hardware is used. The Chromium binary is not bundled.
"""
import argparse
import csv
import io
import json
import re
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium', required=True, type=Path)
    parser.add_argument('--project', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--screenshots', type=Path)
    args = parser.parse_args()
    from playwright.sync_api import sync_playwright
    http_port, ws_port = free_port(), free_port()
    while ws_port == http_port:
        ws_port = free_port()
    url = f'http://127.0.0.1:{http_port}/?ws={ws_port}'
    checks = []
    errors = []

    def check(value, label):
        if not value:
            raise AssertionError(label)
        checks.append(label)
        print('PASS', label, flush=True)

    with tempfile.TemporaryDirectory(prefix='group31-browser-smoke-') as temp:
        with open(Path(temp) / 'service.log', 'w+') as service_log:
            service = subprocess.Popen(
                [sys.executable, 'main.py', '--demo', '--http-port', str(http_port), '--ws-port', str(ws_port),
                 '--settings', str(Path(temp) / 'settings.json'), '--readings', str(Path(temp) / 'readings')],
                cwd=args.project, stdout=service_log, stderr=subprocess.STDOUT,
            )
            try:
                ready = False
                for _ in range(100):
                    try:
                        with urlopen(url, timeout=.5) as response:
                            ready = response.status == 200
                        if ready:
                            break
                    except OSError:
                        pass
                    if service.poll() is not None:
                        break
                    time.sleep(.1)
                check(ready, 'Demo service starts through main.py')
                with sync_playwright() as playwright:
                    browser = playwright.chromium.launch(
                        executable_path=str(args.chromium.resolve()), headless=True,
                        args=['--no-sandbox', '--disable-dev-shm-usage'],
                    )
                    context = browser.new_context(
                        viewport={'width': 1365, 'height': 1000}, accept_downloads=True,
                        timezone_id='Europe/London',
                    )
                    page = context.new_page()
                    received_events = []
                    page.on('websocket', lambda ws: ws.on('framereceived', lambda payload: received_events.append(json.loads(payload))))
                    page.on('pageerror', lambda error: errors.append(str(error)))
                    page.goto(url)
                    page.wait_for_function("document.getElementById('mode').textContent === 'Simulated' && document.getElementById('val-temp').textContent !== '--'")
                    page.locator('#status-btn').click()
                    page.wait_for_function("!document.getElementById('conn-panel').hidden")
                    check(page.locator('#conn-panel').is_visible() and page.locator('#sim-faults').is_visible()
                          and page.locator('[data-source="demo"]').get_attribute('aria-checked') == 'true',
                          'The status button opens Connection: simulated rig chosen, with its faults to try')
                    page.keyboard.press('Escape')
                    page.wait_for_function("!document.getElementById('strip').hidden && document.getElementById('strip-t').textContent.endsWith('idle')")
                    check(page.locator('#start-all').is_visible() and page.locator('#idle-all').is_visible(), 'Idle loops raise the strip, and Operate has the controls for all three loops')
                    page.wait_for_function("!document.getElementById('edit-rpm').disabled")
                    check(True, 'RPM target is available in PI mode')
                    page.locator('#edit-temp').click()
                    page.locator('#in-temp').fill('32')
                    page.locator('#send-temp').click()
                    page.wait_for_function("document.getElementById('state-temp').textContent.includes('Confirmed by Nano')")
                    page.wait_for_function("document.getElementById('sp-temp').textContent === '32.0'")
                    check(True, 'Temperature target receives Nano acknowledgement and telemetry echo')
                    check(page.locator('#sp-temp .r-od').count() == 3, 'The confirmed target is drawn as one rolling reel per digit')
                    check('Confirmed by the Nano' in page.locator('#msg-temp').inner_text(), 'The panel says the Nano confirmed it')
                    page.locator('#edit-temp').click()
                    page.locator('#in-temp').fill('40')
                    page.locator('#send-temp').click()
                    page.wait_for_function("!document.getElementById('err-temp').hidden")
                    check('25–35' in page.locator('#form-msg').inner_text() and '25–35' in page.locator('#err-temp').inner_text(), 'Out-of-range temperature is rejected')
                    check(page.locator('#sp-temp').inner_text() == '32.0', 'Rejected input preserves the applied target')
                    page.keyboard.press('Escape')
                    page.locator('#edit-rpm').click()
                    page.locator('#in-rpm').fill('1000')
                    page.locator('#send-rpm').click()
                    page.wait_for_function("document.getElementById('state-rpm').textContent.includes('Confirmed by Nano')")
                    page.wait_for_function("document.getElementById('sp-rpm').textContent === '1000'")
                    check(True, 'Stirring RPM target receives Nano acknowledgement and telemetry echo')
                    page.locator('#edit-rpm').click()
                    page.locator('#in-rpm').fill('1400')
                    page.locator('#send-rpm').click()
                    page.wait_for_function("!document.getElementById('ask-rpm').hidden")
                    page.locator('#ask-rpm [data-keep]').click()
                    page.wait_for_function("document.getElementById('ask-rpm').hidden")
                    check(page.locator('#sp-rpm').inner_text() == '1000', 'A large RPM jump asks first, and Keep leaves the target alone')
                    page.keyboard.press('Escape')
                    page.locator('#edit-temp').click()
                    page.locator('#in-temp').fill('31.0')
                    page.locator('[data-nudge="-1"]').first.click()
                    check(page.locator('#in-temp').input_value() == '30.9', 'The minus step nudges the draft target')
                    page.locator('#in-temp').fill('31.0')
                    page.locator('#send-temp').click()
                    page.wait_for_function("document.getElementById('sp-temp').textContent === '31.0'")
                    check(True, 'A second temperature target reaches the Nano')
                    page.locator('#edit-temp').click()
                    page.locator('#in-temp').fill('27.5')
                    page.locator('#send-temp').click()
                    page.wait_for_function("!document.getElementById('ask-temp').hidden")
                    check(page.locator('#sp-temp').inner_text() == '31.0', 'A large temperature jump waits for confirmation')
                    page.locator('#slide-temp').focus()
                    page.keyboard.press('End')
                    page.wait_for_function("document.getElementById('sp-temp').textContent === '27.5' && document.getElementById('sheet-temp').hidden")
                    check(True, 'Sliding to the end sends the confirmed jump to the Nano')
                    commands_before = page.evaluate('S.cmds.length')
                    box = page.locator('#start-all').bounding_box()
                    mid = box['y'] + box['height'] / 2
                    page.mouse.click(box['x'] + box['width'] - 6, mid)
                    page.wait_for_timeout(800)
                    check(page.evaluate('S.cmds.length') == commands_before and page.locator('#st-rpm').inner_text() == 'Idle',
                          'A tap at the end of Slide to start sends nothing')
                    page.mouse.move(box['x'] + 15, mid)
                    page.mouse.down()
                    page.mouse.move(box['x'] + box['width'] * 0.5, mid, steps=6)
                    page.mouse.up()
                    page.wait_for_timeout(400)
                    check(page.evaluate("Number(document.getElementById('start-all').value)") == 0 and page.evaluate('S.cmds.length') == commands_before,
                          'Letting go halfway springs the slide back without sending')
                    page.mouse.move(box['x'] + 15, mid)
                    page.mouse.down()
                    page.mouse.move(box['x'] + box['width'] - 2, mid, steps=10)
                    page.mouse.up()
                    page.wait_for_function("document.getElementById('st-rpm').textContent !== 'Idle'")
                    check(True, 'Dragging the slide all the way starts the simulated run')
                    page.wait_for_function("document.getElementById('strip').hidden")
                    check(True, 'The strip goes away once nothing needs a person')
                    page.wait_for_timeout(12000)  # Ten-sample detector warm-up after the run change.
                    check(any(event.get('kind') == 'detector' for event in received_events), 'Detector assessments reach the browser')
                    box = page.locator('#chart-temp .r-plot').bounding_box()
                    page.mouse.move(box['x'] + box['width'] * 0.9, box['y'] + box['height'] / 2)
                    page.wait_for_function("!document.querySelector('#chart-temp .r-hov').hidden && document.querySelector('#chart-temp .r-tip-v').textContent.endsWith('°C')")
                    labels = page.locator('#chart-temp .r-tip-l').all_inner_texts()
                    check(labels[:2] == ['Time', 'Target'] and 'Heater' in labels, 'Hovering a chart reads the value, time, target and heater, each under its own label')
                    page.mouse.move(5, 5)
                    zoom = page.evaluate("[document.querySelector('#chart-temp .r-yl.is-top').textContent, document.querySelector('#chart-temp .r-yl.is-bot').textContent].map(Number)")
                    seen = page.evaluate("(() => { const t0 = Date.now() - CONFIG.WINDOW_MS - 1500; const v = S.samples.filter(s => s.t >= t0 && s.v.temp !== null).map(s => s.v.temp); return [Math.min(...v), Math.max(...v)]; })()")
                    check(zoom[0] >= seen[1] - 0.02 and zoom[1] <= seen[0] + 0.02 and zoom[0] - zoom[1] <= max(0.4, (seen[1] - seen[0]) * 1.3 + 0.04),
                          'The chart zooms to the data in view: its range spans the readings and little more')
                    page.evaluate("setView('present')")
                    page.wait_for_function("document.getElementById('bval-rpm').textContent !== '--' && document.getElementById('s-spin').getAttribute('class') === 's-spin'")
                    check(True, 'Present shows live readings and the stirrer turning')
                    page.locator('.r-tab[data-view="operate"]').click()
                    page.locator('#status-btn').click()
                    page.locator('[data-demo="spike"]').click()
                    page.keyboard.press('Escape')
                    page.wait_for_function("document.getElementById('alerts').textContent.includes('Robust residual z=')", timeout=12000)
                    check(True, 'Sustained temperature spike produces a detector alert')
                    page.wait_for_function("document.getElementById('st-temp').textContent === 'Anomaly' && document.getElementById('strip-t').textContent === 'Temperature anomaly'")
                    check(page.locator('#fp-temp').evaluate("el => el.classList.contains('is-bad')") and page.locator('#strip-go').is_visible(),
                          'The anomaly is named on the heating panel and in the strip, with a way to Diagnose')
                    check(page.locator('#alerts li').first.evaluate("li => li.classList.contains('is-live')"), 'The live alarm leads the alert list')
                    check(page.locator('#bell .r-bellic').evaluate("svg => /sw[AB]/.test(svg.getAttribute('class'))"), 'The bell swings for the new alarm')
                    page.locator('#bell').click()
                    page.wait_for_function("!document.getElementById('drawer').hidden")  # drawn on the next frame
                    check(page.locator('#drawer').is_visible() and page.locator('#alerts li.is-live').count() >= 1, 'The alerts drawer opens on the live alarm')
                    page.keyboard.press('Escape')
                    page.locator('#strip-go').click()
                    page.wait_for_function("!document.getElementById('view-diagnose').hidden && ((document.querySelector('#lane-z .r-d-zf') || {getAttribute: () => ''}).getAttribute('d') || '').length > 0")
                    check(page.locator('#lane-temp .r-span.is-anom').count() >= 1, 'Diagnose marks the alarm on the temperature lane and the detector lane')
                    check(page.locator('#log li .r-log-d.is-alarm').count() >= 1, 'The event log lists the alarm')
                    box = page.locator('#lane-temp .r-plot').bounding_box()
                    page.mouse.move(box['x'] + box['width'] * 0.97, box['y'] + box['height'] / 2)
                    page.wait_for_function("!document.querySelector('#lane-temp .r-hov').hidden && !document.getElementById('d-xchip').hidden")
                    check('Detector' in page.locator('#lane-temp .r-tip-g').inner_text(), 'Hovering Diagnose reads every lane at one moment, detector score included')
                    page.mouse.move(5, 5)
                    page.locator('[data-range="60"]').click()
                    page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")  # drawn on the next frame
                    check(page.locator('[data-range="60"]').get_attribute('aria-pressed') == 'true', 'Diagnose switches to the last minute')
                    page.locator('.r-tab[data-view="operate"]').click()
                    page.locator('#status-btn').click()
                    page.locator('[data-demo="spike"]').click()
                    page.keyboard.press('Escape')
                    page.wait_for_function("document.getElementById('alerts').textContent.includes('Measurement returned to baseline')", timeout=10000)
                    check(True, 'Temperature recovery is shown')
                    page.wait_for_function("[...document.querySelectorAll('#chart-temp .r-span.is-anom .r-span-t')].some(t => !t.hidden && t.textContent === 'Anomaly')")
                    check(page.locator('#chart-temp').get_attribute('aria-label').endswith('marked: an anomaly'), 'The heating chart on Operate marks and names the anomaly')
                    page.locator('#status-btn').click()
                    page.locator('[data-demo="invalid"]').click()
                    page.keyboard.press('Escape')
                    page.wait_for_function("document.getElementById('val-ph').textContent === '--'")
                    check('Sensor reading invalid' in page.locator('#alerts').inner_text(), 'Invalid pH is missing, with an advisory alert')
                    page.locator('#status-btn').click()
                    page.locator('[data-demo="invalid"]').click()
                    page.keyboard.press('Escape')
                    page.wait_for_function("document.getElementById('val-ph').textContent !== '--'")
                    check(True, 'Restored pH resumes valid display')
                    page.locator('#status-btn').click()
                    page.locator('[data-demo="pause"]').click()
                    page.keyboard.press('Escape')
                    page.wait_for_function("document.getElementById('mode').textContent === 'No data'", timeout=9000)
                    check(page.locator('#val-temp').inner_text() == '--' and page.locator('#start-all').is_disabled() and page.locator('#rk-temp').is_disabled(),
                          'Stale telemetry blanks readings and disables commands')
                    check(page.locator('#strip-t').inner_text() == 'No data from the rig', 'The strip says the data stopped')
                    page.wait_for_function("document.getElementById('alerts').textContent.includes('No fresh controller telemetry for 5 s')", timeout=4000)
                    check(True, 'Telemetry pause produces a stale alert')
                    page.locator('#status-btn').click()
                    page.locator('[data-demo="pause"]').click()
                    page.keyboard.press('Escape')
                    page.wait_for_function("document.getElementById('val-temp').textContent !== '--' && !document.getElementById('start-all').disabled")
                    check(page.locator('#mode').inner_text() == 'Simulated', 'Recovery updates fresh readings and age badge together')
                    page.locator('.r-tab[data-view="diagnose"]').click()
                    with page.expect_download() as download_info:
                        page.locator('#csv-btn').click()
                        page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")  # drawn on the next frame
                        check(page.locator('#csv-btn').evaluate("b => b.classList.contains('is-dl-run')"), 'The CSV button shows its ring while the file is made')
                    csv_path = Path(temp) / 'history.csv'
                    download_info.value.save_as(csv_path)
                    rows = list(csv.reader(io.StringIO(csv_path.read_text())))
                    check(len(rows) > 20 and len(rows[0]) == 26 and rows[0][0] == 'received_utc', 'CSV exports accepted sample history and all 26 fields')
                    ph_index, valid_index = rows[0].index('pH'), rows[0].index('ph_valid')
                    check(any(row[valid_index] == 'false' and row[ph_index] == '' for row in rows[1:]), 'CSV preserves invalid pH as empty, not zero')
                    page.wait_for_function("document.getElementById('csv-btn').classList.contains('is-dl-done')")
                    saved = sorted((Path(temp) / 'readings').glob('*.csv'), key=lambda f: f.stat().st_mtime)
                    kept = list(csv.reader(io.StringIO(saved[-1].read_text()))) if saved else []
                    check(len(kept) > 1 and kept[0] == rows[0] and saved[-1].name in page.locator('#save-line').inner_text(),
                          'The laptop saves each reading itself, with the CSV columns, and Diagnose names the file')
                    check(True, 'The ring ticks once the file is saved')
                    # Operate: run time, the rocker and the pH dose budget.
                    page.locator('.r-tab[data-view="operate"]').click()
                    page.wait_for_function("document.getElementById('foot-temp').textContent.includes('Running')")
                    check(True, 'The heating panel shows how long it has run')
                    check(page.locator('#rk-temp').get_attribute('aria-pressed') == 'true', 'The rocker shows heating running, from telemetry')
                    page.locator('#rk-temp').click()
                    page.wait_for_function("document.getElementById('rk-temp').getAttribute('aria-pressed') === 'false'")
                    check(True, 'The rocker sends Idle and tips once telemetry shows it')
                    page.locator('#rk-temp').click()
                    page.wait_for_function("document.getElementById('rk-temp').getAttribute('aria-pressed') === 'true'")
                    check(True, 'The rocker sends Start and tips back')
                    check('/ 60 s' in page.locator('#foot-ph').inner_text() and 'Acid' in page.locator('#foot-ph').inner_text(), 'The pH panel shows each pump against its 60 s dose limit')
                    # A packet the simulator never sends: a hardware fault, no pH target and an uncommissioned loop.
                    odd = page.evaluate("""() => {
                        const r = { ...S.latest, seq: S.latest.seq + 100000, sp_ph: null, configured: { ...S.latest.configured, ph: false },
                          faults: { ...S.latest.faults, stirring: ['stall'] } };
                        handleTelemetry(r); render();
                        return [$('st-rpm').textContent, $('fault-rpm').hidden, $('st-ph').textContent, $('reset-rpm').disabled, $('sp-ph').textContent];
                    }""")
                    check(odd == ['Stall', False, 'Not commissioned', True, '--'], 'A hardware fault, a missing target and an uncommissioned loop draw without errors')
                    # Settings: anyone can change them; the bridge saves them and every page follows.
                    page.locator('#settings-btn').click()
                    page.wait_for_function("!document.getElementById('view-settings').hidden && document.querySelector('[data-set=chart_window_s][data-val=\"60\"]').classList.contains('is-on')")
                    mock = context.new_page()
                    mock.on('pageerror', lambda error: errors.append('mock: ' + str(error)))
                    mock.goto(f'http://127.0.0.1:{http_port}/mock?ws={ws_port}')
                    mock.wait_for_function("document.getElementById('mode').textContent === 'Mock rig' && document.getElementById('val-temp').textContent !== '--'")
                    mock.locator('#status-btn').click()
                    mock.wait_for_function("!document.getElementById('conn-panel').hidden && !document.getElementById('sim-faults').hidden")
                    check(mock.locator('#sim-faults').is_visible() and mock.locator('[data-source="live"]').is_disabled(),
                          'The mock link shows a separate simulated rig that cannot be switched to the real one')
                    mock.keyboard.press('Escape')
                    page.locator('[data-set="chart_window_s"][data-val="120"]').click()
                    page.wait_for_function("document.querySelector('[data-set=chart_window_s][data-val=\"120\"]').classList.contains('is-on') && !document.getElementById('set-saved-charts').hidden")
                    saved = json.loads((Path(temp) / 'settings.json').read_text())
                    check(saved['values']['chart_window_s'] == 120, 'A settings change is saved by the bridge')
                    mock.wait_for_function("document.getElementById('win-temp').textContent === 'last 2 min'")
                    check(True, 'The time shown on Operate follows the setting')
                    page.locator('#set-det_threshold').fill('4.5')
                    page.locator('#set-det_threshold').press('Enter')
                    mock.locator('.r-tab[data-view="diagnose"]').click()
                    mock.wait_for_function("document.getElementById('z-th-l').textContent === 'alarm above 4.5'")
                    check(True, 'Settings reach every open page, including the mock link')
                    page.locator('#set-tol_temp').fill('9')
                    page.locator('#set-tol_temp').press('Enter')
                    page.wait_for_function("!document.getElementById('set-err').hidden")
                    check('0.1–2' in page.locator('#set-err').inner_text(), 'An out-of-range setting is refused with its limits')
                    mock.locator('.r-tab[data-view="operate"]').click()
                    mock.locator('#edit-temp').click()
                    mock.locator('#in-temp').fill('28')
                    mock.locator('#send-temp').click()
                    mock.wait_for_function("document.getElementById('sp-temp').textContent === '28.0'")
                    page.locator('.r-tab[data-view="operate"]').click()
                    page.wait_for_timeout(300)
                    check(page.locator('#sp-temp').inner_text() == '27.5', 'Commands on the mock link never touch the real rig')
                    mock.close()
                    # Calibration: compare raw signals with a reference and get lines to paste.
                    page.locator('#settings-btn').click()
                    page.locator('[data-view="cal"]').click()
                    page.wait_for_function("document.getElementById('cal-temp-mv').textContent.endsWith('mV') && document.getElementById('cal-temp-ohm').textContent.endsWith('Ω')")
                    def offsets():
                        code = page.locator('#cal-temp-code').inner_text()
                        return (float(re.search(r'OFFSET_LOW_C = (-?[0-9.]+)f', code).group(1)),
                                float(re.search(r'OFFSET_HIGH_C = (-?[0-9.]+)f', code).group(1)))
                    reading = page.evaluate('S.latest.temp')
                    page.locator('#cal-temp-in').fill(f'{reading:.2f}')
                    page.locator('#cal-temp-form button[type="submit"]').click()
                    page.wait_for_function("document.getElementById('cal-temp-code').textContent.includes('OFFSET_LOW_C')")
                    # The offsets the Nano runs with, from calibration.h.
                    cal_h = (args.project / 'firmware' / 'bioreactor_main' / 'calibration.h').read_text(encoding='utf-8')
                    low0, high0 = (float(re.search(rf'constexpr float {n} = (-?[0-9.]+)f;', cal_h).group(1)) for n in ('OFFSET_LOW_C', 'OFFSET_HIGH_C'))
                    low, high = offsets()
                    check(abs(low - low0) < 0.06 and abs(high - high0) < 0.06, f'A thermometer that agrees with the dashboard keeps the offsets ({low0:g} and {high0:g})')
                    page.locator('[data-cal-del="temp:0"]').click()
                    reading = page.evaluate('S.latest.temp')
                    page.locator('#cal-temp-in').fill(f'{reading + 0.5:.2f}')
                    page.locator('#cal-temp-form button[type="submit"]').click()
                    page.wait_for_function("document.getElementById('cal-temp-note').textContent.includes('reads 0.')")
                    low, high = offsets()
                    check(abs(low - (low0 + 0.5)) < 0.06 and abs(high - (high0 + 0.5)) < 0.06, 'A thermometer 0.5 C higher shifts both offsets by 0.5 C')
                    page.locator('[data-cal-ph="7"]').click()
                    page.wait_for_function("document.getElementById('cal-ph-code').textContent.includes('PH_MV7') && document.getElementById('cal-ph-code').textContent.includes('unchanged')")
                    page.locator('#cal-rpm-in').fill('1000')
                    page.locator('#cal-rpm-form button[type="submit"]').click()
                    page.wait_for_function("document.getElementById('cal-rpm-code').textContent.includes('STIR_PPR')")
                    check(True, 'pH buffer and tachometer points give calibration lines too')
                    # Subsystem pages: tap in from Operate, every typing mistake named, then the target reaches the Nano.
                    page.locator('.r-tab[data-view="operate"]').click()
                    page.locator('#name-temp .r-fp-open').click()
                    page.wait_for_function("!document.getElementById('view-loop').hidden && location.hash === '#heating'")
                    check(page.locator('#loop-name').inner_text() == 'Heating', 'Tapping Heating on Operate opens its own page at #heating')
                    named = []
                    for value, expect in (('abc', 'not a number'), ('', 'Type a new target'), ('40', 'Too high'), ('20', 'Too low'), ('30.55', 'decimal place')):
                        page.locator('#loop-in').fill(value)
                        page.locator('#loop-send').click()
                        page.wait_for_function("!document.getElementById('loop-err').hidden")
                        named.append(expect in page.locator('#loop-err').inner_text() and page.locator('#loop-in').get_attribute('aria-invalid') == 'true')
                    check(all(named) and page.evaluate('S.latest.sp_temp') == 27.5, 'Letters, an empty box, too high, too low and too many decimals are each named, and nothing is sent')
                    page.locator('#loop-in').fill('27.5')
                    page.locator('#loop-send').click()
                    page.wait_for_function("document.getElementById('loop-err').textContent.includes('already the target')")
                    check(True, 'Sending the current target says so instead of sending')
                    page.locator('#loop-in').fill('28,5')
                    page.locator('#loop-send').click()
                    page.wait_for_function("S.latest.sp_temp === 28.5 && document.getElementById('loop-sp').textContent.startsWith('28.5')")
                    check(page.locator('#loop-err').is_hidden(), 'A comma works as a decimal point, and the target reaches the Nano from the Heating page')
                    page.locator('#loop-in').fill('32')
                    page.locator('#loop-send').click()
                    page.wait_for_function("!document.getElementById('loop-ask').hidden")
                    page.locator('#loop-keep').click()
                    check(page.evaluate('S.latest.sp_temp') == 28.5, 'A big jump on the Heating page asks first, and Keep sends nothing')
                    page.locator('#loop-in').fill('28.5')
                    page.locator('[data-lnudge="1"]').click()
                    check(page.locator('#loop-in').input_value() == '28.6', 'The plus step nudges the new target')
                    page.locator('.r-lsw [data-loop="rpm"]').click()
                    page.wait_for_function("location.hash === '#stirring' && document.getElementById('loop-name').textContent === 'Stirring'")
                    page.locator('#loop-in').fill('800.5')
                    page.locator('#loop-send').click()
                    page.wait_for_function("document.getElementById('loop-err').textContent.includes('whole number')")
                    check(True, 'Stirring has its own page and asks for whole rpm')
                    page.go_back()
                    page.wait_for_function("location.hash === '#heating' && S.view === 'loop' && S.loop === 'temp'")
                    check(True, 'The back button returns to the previous subsystem page')
                    page.locator('.r-lsw [data-loop="ph"]').click()
                    page.wait_for_function("!document.getElementById('loop-budget').hidden && document.getElementById('loop-bud').textContent.includes('/ 60 s')")
                    check(True, 'The pH page shows each pump against its dose limit')
                    # Connection: real rig over MQTT with checked settings, then back to the simulated rig.
                    page.locator('#status-btn').click()
                    page.locator('[data-source="live"]').click()
                    page.wait_for_function("!document.getElementById('mq-form').hidden && document.getElementById('mq-host').value === 'engf0001.cs.ucl.ac.uk'")
                    named = []
                    for host, port, root, words in (('mqtt://engf0001.cs.ucl.ac.uk', '1883', 'group31/bioreactor', 'broker name'),
                                                    ('engf0001.cs.ucl.ac.uk', '99999', 'group31/bioreactor', '65535'),
                                                    ('engf0001.cs.ucl.ac.uk', '1883', 'group31/#', 'topic root'),
                                                    ('', '1883', 'group31/bioreactor', "broker's address")):
                        page.locator('#mq-host').fill(host); page.locator('#mq-port').fill(port); page.locator('#mq-root-in').fill(root)
                        page.locator('#mq-save').click()
                        page.wait_for_function("!document.getElementById('mq-err').hidden")
                        named.append(words in page.locator('#mq-err').inner_text())
                    check(all(named) and page.evaluate('S.service.mode') == 'demo', 'A bad broker address, port or topic root is named, and nothing switches')
                    page.locator('#mq-host').fill('broker.invalid'); page.locator('#mq-port').fill('1883'); page.locator('#mq-root-in').fill('group31/bioreactor/')
                    page.locator('#mq-save').click()
                    page.wait_for_function("S.service.mode === 'live' && document.getElementById('mq-conn').textContent.includes('broker.invalid:1883')", timeout=10000)
                    saved = json.loads((Path(temp) / 'settings.json').read_text())
                    check(saved['mqtt'] == {'source': 'live', 'host': 'broker.invalid', 'port': 1883, 'topic_root': 'group31/bioreactor'},
                          'Connecting to the real rig reconnects MQTT with the new broker and remembers it')
                    page.wait_for_function("document.getElementById('mq-conn').textContent.includes('Cannot reach')", timeout=15000)
                    check(True, 'A broker that cannot be reached is reported in plain words')
                    page.locator('[data-source="demo"]').click()
                    page.wait_for_function("document.getElementById('mode').textContent === 'Simulated' && document.getElementById('val-temp').textContent !== '--'", timeout=10000)
                    check(page.locator('#sim-faults').is_visible(), 'Switching back to the simulated rig brings data and its faults back')
                    page.keyboard.press('Escape')
                    page.wait_for_function("!document.getElementById('idle-all').disabled")
                    page.locator('.r-tab[data-view="operate"]').click()
                    if args.screenshots:
                        args.screenshots.mkdir(parents=True, exist_ok=True)
                        page.screenshot(path=str(args.screenshots / 'dashboard-desktop.png'), full_page=True)
                    page.set_viewport_size({'width': 375, 'height': 812})
                    page.wait_for_timeout(200)
                    check(page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), '375px layout has no horizontal overflow')
                    if args.screenshots:
                        page.screenshot(path=str(args.screenshots / 'dashboard-mobile.png'), full_page=True)
                    page.locator('#idle-all').click()
                    page.wait_for_function("document.getElementById('st-rpm').textContent === 'Idle'")
                    check(True, 'Idle stops the simulated run')
                    before_reset = len(received_events)
                    page.locator('#reset-all').click()
                    reset_applied = False
                    for _ in range(100):
                        reset_applied = any(
                            event.get('kind') == 'command' and event.get('state') == 'applied'
                            and event.get('command', {}).get('action') == 'reset_faults'
                            for event in received_events[before_reset:]
                        )
                        if reset_applied:
                            break
                        page.wait_for_timeout(50)
                    check(reset_applied, 'Idle fault reset receives its own matching Nano acknowledgement')
                    check(not errors, 'No browser JavaScript errors')
                    browser.close()
                print(f'{len(checks)} rendered browser checks passed.', flush=True)
            except Exception:
                service_log.seek(0)
                print(service_log.read(), file=sys.stderr)
                raise
            finally:
                service.terminate()
                try:
                    service.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    service.kill()
                    service.wait()


if __name__ == '__main__':
    main()
