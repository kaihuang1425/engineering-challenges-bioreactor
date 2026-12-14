#!/usr/bin/env python3
"""Rendered check of the hosted demo: the dashboard as plain static files, with no laptop service.

This is how the page runs on a website. rig.js runs the simulated rig inside the browser, or connects the page itself
to an MQTT broker over WebSocket. The broker part uses tools/mqtt_ws_test_rig.py, a local test broker with a simulated
gateway and Nano behind it, so no outside network is used.

Optional test dependency: pip install playwright
Usage: python tools/check_hosted_demo.py --chromium /path/to/chromium [--url https://your-deployment]
Without --url the folder interface/web is served locally as static files and opened with ?browser-rig.
With --url, Chromium would block the deployed https page from reaching the test broker on this computer (its local
network access check, net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS), so that one check is turned off in this test
browser only. A real broker on the internet is not affected by it.
"""
import argparse
import asyncio
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import secrets
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mqtt_ws_test_rig import TestRig  # noqa: E402


def start_test_rig(username, password):
    """The local test broker with its simulated rig, on its own event loop in a background thread."""
    rig, ready, found = TestRig(username=username, password=password), threading.Event(), {}
    def run():
        asyncio.new_event_loop().run_until_complete(rig.run(0, ready=lambda port: (found.update(port=port), ready.set())))
    threading.Thread(target=run, daemon=True).start()
    if not ready.wait(10):
        raise RuntimeError('The local test broker did not start')
    return rig, found['port']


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
            local_ok = ['--disable-features=LocalNetworkAccessChecks'] if args.url else []
            browser = playwright.chromium.launch(executable_path=str(args.chromium.resolve()), headless=True, args=local_ok)
            page = browser.new_page(viewport={'width': 1365, 'height': 1000}, accept_downloads=True)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(url)
            page.wait_for_function("document.getElementById('mode').textContent === 'Simulated' && document.getElementById('val-temp').textContent !== '--'")
            check(page.evaluate("S.service.hosted === true"), 'The page runs the simulated rig in the browser, with no laptop service')
            page.locator('#status-btn').click()
            page.wait_for_function("!document.getElementById('conn-panel').hidden")
            check(page.locator('[data-source="live"]').is_enabled() and page.locator('#sim-faults').is_visible() and 'connect this page to the broker' in page.locator('#src-note').inner_text(),
                  'Connection starts on the simulated rig, with its faults, and offers the real rig through a broker')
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
            # The real rig through a broker, straight from this page, against the local test broker and simulated Nano.
            user, password = 'team', secrets.token_hex(8)
            rig, port = start_test_rig(user, password)
            page.set_viewport_size({'width': 1365, 'height': 1000})
            page.locator('.r-tab[data-view="operate"]').click()
            page.locator('#status-btn').click()
            page.wait_for_function("!document.getElementById('conn-panel').hidden")
            page.locator('[data-source="live"]').click()
            page.wait_for_function("!document.getElementById('mq-url-row').hidden && document.getElementById('mq-host-row').hidden")
            named = []
            for url, words in (('mqtt://127.0.0.1:1883', 'starting wss://'), ('not an address', 'not a web address'), ('', 'WebSocket address'),
                               (f'ws://{user}:{password}@127.0.0.1:{port}', 'their own boxes')):
                page.locator('#mq-url').fill(url)
                page.locator('#mq-root-in').fill('group31/bioreactor')
                page.locator('#mq-save').click()
                page.wait_for_function("!document.getElementById('mq-err').hidden")
                named.append(words in page.locator('#mq-err').inner_text())
            check(all(named), 'A wrong broker address is named before anything connects')
            page.locator('#mq-url').fill(f'ws://127.0.0.1:{port}')
            page.locator('#mq-user').fill(user)
            page.locator('#mq-pass').fill('not-the-password')
            page.locator('#mq-save').click()
            page.wait_for_function("document.getElementById('mq-conn').textContent.includes('Not authorised')", timeout=10000)
            check(True, 'A refused broker login is reported in plain words')
            page.locator('#mq-pass').fill(password)
            page.locator('#mq-save').click()
            page.wait_for_function("document.getElementById('mode').textContent === 'Live' && document.getElementById('val-temp').textContent !== '--' && document.getElementById('link-gateway').textContent === 'Online'", timeout=15000)
            check(page.evaluate("(() => { const c = JSON.parse(localStorage.getItem('group31.connection')); return c.source === 'live' && !('password' in c); })()"),
                  'The page reads the rig through the broker itself, and never stores the password')
            page.keyboard.press('Escape')
            page.wait_for_function("!document.getElementById('start-all').disabled", timeout=10000)
            page.locator('#start-all').focus()
            page.keyboard.press('End')
            page.wait_for_function("document.getElementById('rk-temp').getAttribute('aria-pressed') === 'true'", timeout=10000)
            page.locator('#edit-temp').click()
            page.locator('#in-temp').fill('31.5')
            page.locator('#send-temp').click()
            page.wait_for_function("document.getElementById('state-temp').textContent.includes('Confirmed by Nano') && document.getElementById('sp-temp').textContent === '31.5'", timeout=10000)
            check(rig.sim.sp['temp'] == 31.5 and any(c.get('action') == 'setpoints' and c.get('boot_id') == rig.sim.boot_id for c in rig.commands),
                  'Start all and a target sent from this page reach the Nano through the broker and are confirmed by its answer')
            # Lost data on the broker path: readings blank and commands stop, as on the laptop.
            sent = len(rig.commands)
            rig.sim.pause = True
            page.wait_for_function("document.getElementById('mode').textContent === 'No data' && document.getElementById('val-temp').textContent === '--'", timeout=12000)
            check(page.locator('#rk-temp').is_disabled() and page.locator('#edit-temp').is_disabled() and len(rig.commands) == sent,
                  'Through the broker too, lost data blanks readings and disables commands')
            rig.sim.pause = False
            page.wait_for_function("document.getElementById('mode').textContent === 'Live' && !document.getElementById('rk-temp').disabled", timeout=12000)
            check(True, 'Data through the broker returns and commands come back')
            # A reload remembers the broker but not the password: the page tries once, is refused, and waits for it.
            tries = rig.connects
            page.reload()
            page.wait_for_function("document.getElementById('mode').textContent !== '--' && document.getElementById('mq-conn').textContent.includes('Not authorised')", timeout=10000)
            page.wait_for_timeout(9000)
            check(rig.connects == tries + 1 and page.locator('#mode').inner_text() != 'Live' and 'Reconnect' in page.locator('#mq-conn').inner_text(),
                  'After a reload a refused login is not retried, and the page asks for the password')
            page.locator('#status-btn').click()
            page.wait_for_function("!document.getElementById('conn-panel').hidden && !document.getElementById('mq-form').hidden")
            check(page.locator('#mq-url').input_value() == f'ws://127.0.0.1:{port}/' and page.locator('#mq-user').input_value() == user and page.locator('#mq-pass').input_value() == '',
                  'The address and username come back after a reload, the password does not')
            page.locator('#mq-pass').fill(password)
            page.locator('#mq-save').click()
            page.wait_for_function("document.getElementById('mode').textContent === 'Live' && document.getElementById('val-temp').textContent !== '--'", timeout=15000)
            check(True, 'Entering the password again reconnects')
            page.keyboard.press('Escape')
            page.locator('#status-btn').click()
            page.locator('[data-source="demo"]').click()
            page.wait_for_function("document.getElementById('mode').textContent === 'Simulated' && document.getElementById('val-temp').textContent !== '--'")
            check(True, 'Switching back to the simulated rig leaves the broker')
            page.keyboard.press('Escape')
            page.set_viewport_size({'width': 390, 'height': 844})
            page.locator('.r-tab[data-view="connection"]').click()
            page.wait_for_timeout(300)
            check(page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Connection fits a phone screen')
            check(not errors, 'No browser JavaScript errors ' + '; '.join(errors))
            browser.close()
    finally:
        if server:
            server.shutdown()
    print(f'{len(checks)} hosted demo checks passed.', flush=True)


if __name__ == '__main__':
    main()
