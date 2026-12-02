"""Run `python main.py --demo` or `python main.py --live`."""
import argparse
import asyncio
import os


def main():
    parser = argparse.ArgumentParser(description='Group 31 bioreactor dashboard and advisory detector')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--demo', action='store_true', help='Synthetic broker-free demo, no physical outputs')
    mode.add_argument('--live', action='store_true', help='Connect to the configured UCL MQTT broker')
    parser.add_argument('--broker', default=os.environ.get('MQTT_HOST', 'engf0001.cs.ucl.ac.uk'))
    parser.add_argument('--port', type=int, default=int(os.environ.get('MQTT_PORT', '1883')))
    parser.add_argument('--topic-root', default=os.environ.get('MQTT_TOPIC_ROOT', 'group31/bioreactor'))
    parser.add_argument('--http-port', type=int, default=8000)
    parser.add_argument('--ws-port', type=int, default=8765)
    parser.add_argument('--settings', default=None,
                        help='Settings file (default: interface/settings.json, shared by everyone using the page)')
    args = parser.parse_args()
    from interface.mqtt_bridge import DashboardService
    from interface.settings import SETTINGS_FILE, Settings
    settings = Settings(args.settings or SETTINGS_FILE)
    service = DashboardService(demo=args.demo, host=args.broker, port=args.port, topic_root=args.topic_root,
                               settings=settings)
    try:
        asyncio.run(service.run(args.http_port, args.ws_port))
    except KeyboardInterrupt:
        print('\nStopped dashboard.')


if __name__ == '__main__':
    main()
