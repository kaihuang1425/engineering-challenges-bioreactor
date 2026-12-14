"""Run `python main.py`. Choose the real rig (MQTT) or the simulated rig on the dashboard's Connection panel;
`--live` or `--demo` picks one at start. Broker settings: the panel, or --broker / --port / --topic-root."""
import argparse
import asyncio
import os


def main():
    parser = argparse.ArgumentParser(description='Group 31 bioreactor dashboard and advisory detector')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--demo', action='store_true', help='Start on the simulated rig (no broker, no hardware)')
    mode.add_argument('--live', action='store_true', help='Start on the real rig over MQTT')
    parser.add_argument('--broker', default=None, help='MQTT broker address (default: last used, else engf0001.cs.ucl.ac.uk)')
    parser.add_argument('--port', type=int, default=None, help='MQTT port (default: last used, else 1883)')
    parser.add_argument('--topic-root', default=None, help='MQTT topic root (default: last used, else group31/bioreactor)')
    parser.add_argument('--http-port', type=int, default=8000)
    parser.add_argument('--ws-port', type=int, default=8765)
    parser.add_argument('--settings', default=None,
                        help='Settings file (default: interface/settings.json, shared by everyone using the page)')
    parser.add_argument('--readings', default=None, help='Folder for the saved readings, one CSV per run (default: readings)')
    args = parser.parse_args()
    from interface.mqtt_bridge import DashboardService
    from interface.recorder import READINGS_DIR, Recorder
    from interface.settings import MQTT_DEFAULTS, SETTINGS_FILE, Settings, validate_mqtt
    settings = Settings(args.settings or SETTINGS_FILE)
    saved = settings.mqtt
    # A flag wins, then what was last chosen on the dashboard, then the environment, then the UCL defaults.
    def pick(flag, key, env):
        return flag if flag is not None else saved.get(key) or os.environ.get(env) or MQTT_DEFAULTS[key]
    try:
        host, port, root = validate_mqtt(pick(args.broker, 'host', 'MQTT_HOST'), str(pick(args.port, 'port', 'MQTT_PORT')),
                                         pick(args.topic_root, 'topic_root', 'MQTT_TOPIC_ROOT'))
    except ValueError as exc:
        parser.error(str(exc))
    source = 'demo' if args.demo else 'live' if args.live else saved.get('source') or MQTT_DEFAULTS['source']
    service = DashboardService(demo=source == 'demo', host=host, port=port, topic_root=root, settings=settings,
                               recorder=Recorder(args.readings or READINGS_DIR))
    try:
        asyncio.run(service.run(args.http_port, args.ws_port))
    except KeyboardInterrupt:
        print('\nStopped dashboard.')


if __name__ == '__main__':
    main()
