#!/usr/bin/env python3
"""Rendered check of the hosted demo: the dashboard as plain static files, with no laptop service.

This is how the page runs on a website. rig.js runs the simulated rig inside the browser instead.

Optional test dependency: pip install playwright
Usage: python tools/check_hosted_demo.py --chromium /path/to/chromium [--url https://your-deployment]
Without --url the folder interface/web is served locally as static files and opened with ?browser-rig.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium', required=True, type=Path)
    parser.add_argument('--url', help='A deployed copy to check instead of serving interface/web locally')
    args = parser.parse_args()
    from playwright.sync_api import sync_playwright
    server = None
    url = args.url
    if not url:
        web = Path(__file__).resolve().parents[1] / 'interface' / 'web'
        class Quiet(SimpleHTTPRequestHandler):
            def log_message(self, *_):
                pass
        handler = partial(Quiet, directory=str(web))
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f'http://127.0.0.1:{server.server_address[1]}/?browser-rig'
    checks, errors = [], []

    def check(value, label):
        if not value:
            raise AssertionError(label)
        checks.append(label)
        print('PASS', label, flush=True)

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=str(args.chromium.resolve()), headless=True)
            page = browser.new_page(viewport={'width': 1365, 'height': 1000}, accept_downloads=True)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(url)
            page.wait_for_function("document.getElementById('mode').textContent === 'Simulated' && document.getElementById('val-temp').textContent !== '--'")
            check(page.evaluate("S.service.hosted === true"), 'The page runs the simulated rig in the browser, with no laptop service')
            page.locator('#status-btn').click()
            page.wait_for_function("!document.getElementById('conn-panel').hidden")
            check(page.locator('[data-source="live"]').is_disabled() and page.locator('#sim-faults').is_visible() and 'cannot reach the real one' in page.locator('#src-note').inner_text(),
                  'Connection says the online copy cannot reach the real rig, and offers the faults')
            page.keyboard.press('Escape')
            page.wait_for_function("document.getElementById('strip-t').textContent.endsWith('idle') && !document.getElementById('start-all').disabled")
            page.locator('#start-all').focus()
            page.keyboard.press('End')
            page.wait_for_function("document.getElementById('st-rpm').textContent !== 'Idle' && document.getElementById('rk-temp').getAttribute('aria-pressed') === 'true'")
            check(True, 'Slide to start all starts the three loops once the simulated Nano confirms')
            page.locator('#edit-temp').click()
            page.locator('#in-temp').fill('31')
            page.locator('#send-temp').click()
            page.wait_for_function("document.getElementById('state-temp').textContent.includes('Confirmed by Nano') && document.getElementById('sp-temp').textContent === '31.0'")
            check(True, 'A target is confirmed by the simulated Nano and echoed in telemetry')
            page.locator('#edit-temp').click()
            page.locator('#in-temp').fill('40')
            page.locator('#send-temp').click()
            page.wait_for_function("!document.getElementById('err-temp').hidden")
            check('25–32.5' in page.locator('#err-temp').inner_text(), 'An out-of-range target is refused with its range')
            page.keyboard.press('Escape')
            page.wait_for_timeout(12000)  # detector warm-up after the run change
            page.locator('#status-btn').click()
            page.locator('[data-demo="spike"]').click()
            page.keyboard.press('Escape')
            page.wait_for_function("document.getElementById('alerts').textContent.includes('Robust residual z=') && document.getElementById('st-temp').textContent === 'Anomaly'", timeout=15000)
            check(True, 'A temperature spike raises the detector alarm on the heating panel')
            page.locator('#status-btn').click()
            page.locator('[data-demo="spike"]').click()
            page.keyboard.press('Escape')
            page.wait_for_function("document.getElementById('alerts').textContent.includes('Measurement returned to baseline')", timeout=15000)
            check(True, 'Switching the spike off shows the recovery')
            page.locator('#status-btn').click()
            page.locator('[data-demo="invalid"]').click()
            page.keyboard.press('Escape')
            page.wait_for_function("document.getElementById('val-ph').textContent === '--' && document.getElementById('alerts').textContent.includes('Sensor reading invalid')")
            check(True, 'An invalid pH reading blanks pH and raises an alert')
            page.locator('#status-btn').click()
            page.locator('[data-demo="invalid"]').click()
            page.locator('[data-demo="pause"]').click()
            page.keyboard.press('Escape')
            page.wait_for_function("document.getElementById('mode').textContent === 'No data' && document.getElementById('alerts').textContent.includes('No fresh controller telemetry for 5 s')", timeout=12000)
            check(page.locator('#rk-temp').is_disabled() and page.locator('#val-temp').inner_text() == '--', 'Lost data blanks readings, disables commands and raises an alert')
            page.locator('#name-temp .r-fp-open').click()
            page.wait_for_function("location.hash === '#heating' && document.getElementById('loop-hint').textContent.includes('No fresh data')")
            check(page.locator('#loop-send').is_disabled(), 'The Heating page says why Send is off while data is missing')
            page.locator('#loop-in').fill('40')
            page.locator('#loop-form').evaluate('f => f.requestSubmit()')
            page.wait_for_function("document.getElementById('loop-err').textContent.includes('Too high')")
            check(True, 'A typing mistake is still named while offline')
            page.locator('.r-tab[data-view="operate"]').click()
            page.locator('#status-btn').click()
            page.locator('[data-demo="pause"]').click()
            page.keyboard.press('Escape')
            page.wait_for_function("document.getElementById('mode').textContent === 'Simulated' && !document.getElementById('rk-temp').disabled")
            check(True, 'Data returns and commands come back')
            page.locator('.r-tab[data-view="diagnose"]').click()
            page.wait_for_function("document.querySelectorAll('#lane-temp .r-span.is-anom').length > 0 && document.querySelectorAll('#log li').length > 3")
            check(True, 'Diagnose shows the alarm on its lane and the event log fills')
            with page.expect_download() as download_info:
                page.locator('#csv-btn').click()
            check(download_info.value.suggested_filename.endswith('.csv'), 'CSV downloads from the hosted page')
            page.locator('#settings-btn').click()
            page.locator('[data-set="chart_window_s"][data-val="120"]').click()
            page.locator('#set-det_threshold').fill('4.5')
            page.locator('#set-det_threshold').press('Enter')
            page.locator('.r-tab[data-view="diagnose"]').click()
            page.wait_for_function("document.getElementById('z-th-l').textContent === 'alarm above 4.5'")
            page.locator('.r-tab[data-view="operate"]').click()
            page.wait_for_function("document.getElementById('win-temp').textContent === 'last 2 min'")
            check(True, 'Settings apply in the tab')
            page.locator('#settings-btn').click()
            page.locator('[data-view="cal"]').click()
            page.wait_for_function("document.getElementById('cal-temp-mv').textContent.endsWith('mV')")
            reading = page.evaluate('S.latest.temp')
            page.locator('#cal-temp-in').fill(f'{reading:.2f}')
            page.locator('#cal-temp-form button[type="submit"]').click()
            page.wait_for_function("document.getElementById('cal-temp-code').textContent.includes('OFFSET_LOW_C')")
            check(True, 'The Calibrate page works on the simulated signals')
            page.set_viewport_size({'width': 390, 'height': 844})
            page.locator('.r-tab[data-view="present"]').click()
            page.wait_for_timeout(300)
            check(page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Present fits a phone screen')
            check(not errors, 'No browser JavaScript errors ' + '; '.join(errors))
            browser.close()
    finally:
        if server:
            server.shutdown()
    print(f'{len(checks)} hosted demo checks passed.', flush=True)


if __name__ == '__main__':
    main()
