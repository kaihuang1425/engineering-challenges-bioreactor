#!/usr/bin/env python3
"""A tiny local MQTT 3.1.1 broker over WebSocket, with a simulated gateway and Nano behind it.

It lets the website's own broker connection be tested on one machine, with no outside network: the page connects to
ws://127.0.0.1:PORT, reads telemetry from interface/simulator.py once a second, and its commands are answered by the
simulated Nano exactly as the real one answers (boot ID, 5 s deadline, ranges). Not a general-purpose broker.

Usage: python tools/mqtt_ws_test_rig.py [--port 9001] [--root group31/bioreactor] [--username U --password P]
"""
import argparse
import asyncio
import json
from pathlib import Path
import sys

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from interface.simulator import DemoBioreactor  # noqa: E402


def _string(text):
    data = text.encode()
    return len(data).to_bytes(2, 'big') + data


def _packet(kind, flags, body):
    length, n = bytearray(), len(body)
    while True:
        byte, n = n % 128, n // 128
        length.append(byte | (128 if n else 0))
        if not n:
            break
    return bytes([(kind << 4) | flags]) + bytes(length) + body


def _matches(pattern, topic):
    p, t = pattern.split('/'), topic.split('/')
    for i, part in enumerate(p):
        if part == '#':
            return True
        if i >= len(t) or (part != '+' and part != t[i]):
            return False
    return len(p) == len(t)


class TestRig:
    def __init__(self, root='group31/bioreactor', username=None, password=None):
        self.root, self.username, self.password = root.strip('/'), username, password
        self.sim = DemoBioreactor()
        self.subs = {}  # websocket -> set of topic filters
        self.retained = {self.root + '/status': json.dumps({'v': 1, 'type': 'status', 'source': 'gateway', 'online': True})}
        self.commands = []  # every command the simulated Nano received, for tests
        self.connects = 0  # every MQTT CONNECT, accepted or refused, for tests

    async def send(self, ws, topic, text, retain=False):
        try:
            await ws.send(_packet(3, 1 if retain else 0, _string(topic) + text.encode()))
        except ConnectionClosed:
            self.subs.pop(ws, None)

    async def publish(self, topic, text, sender=None):
        for ws, filters in list(self.subs.items()):
            if ws is not sender and any(_matches(f, topic) for f in filters):
                await self.send(ws, topic, text)
        if topic in (self.root + '/setpoints/set', self.root + '/command'):
            try:
                command = json.loads(text)
            except ValueError:
                return
            self.commands.append(command)
            # The gateway passes the command to the Nano; the Nano's answer comes back on /ack.
            await self.publish(self.root + '/ack', json.dumps(self.sim.apply(command)))

    async def handler(self, ws):
        buffer, filters = b'', set()
        try:
            async for message in ws:
                buffer += message if isinstance(message, bytes) else message.encode()
                while len(buffer) >= 2:
                    length, multiplier, i = 0, 1, 1
                    while True:
                        if i >= len(buffer):
                            break
                        byte = buffer[i]; i += 1
                        length += (byte & 127) * multiplier; multiplier *= 128
                        if not byte & 128:
                            break
                    if len(buffer) < i + length:
                        break
                    head, body, buffer = buffer[0], buffer[i:i + length], buffer[i + length:]
                    kind, flags = head >> 4, head & 15
                    if kind == 1:  # CONNECT
                        self.connects += 1
                        name_len = int.from_bytes(body[0:2], 'big'); p = 2 + name_len + 1
                        connect_flags = body[p]; p += 3
                        p += 2 + int.from_bytes(body[p:p + 2], 'big')  # client id
                        user = password = None
                        if connect_flags & 0x80:
                            n = int.from_bytes(body[p:p + 2], 'big'); user = body[p + 2:p + 2 + n].decode(); p += 2 + n
                        if connect_flags & 0x40:
                            n = int.from_bytes(body[p:p + 2], 'big'); password = body[p + 2:p + 2 + n].decode(); p += 2 + n
                        refused = self.username is not None and (user, password) != (self.username, self.password)
                        await ws.send(_packet(2, 0, bytes([0, 5 if refused else 0])))
                        if refused:
                            await ws.close()
                            return
                        self.subs[ws] = filters
                    elif kind == 8:  # SUBSCRIBE
                        packet_id, p, granted = body[0:2], 2, bytearray()
                        while p < len(body):
                            n = int.from_bytes(body[p:p + 2], 'big')
                            filters.add(body[p + 2:p + 2 + n].decode()); p += 2 + n + 1
                            granted.append(1)
                        await ws.send(_packet(9, 0, packet_id + bytes(granted)))
                        for topic, text in self.retained.items():
                            if any(_matches(f, topic) for f in filters):
                                await self.send(ws, topic, text, retain=True)
                    elif kind == 3:  # PUBLISH
                        n = int.from_bytes(body[0:2], 'big'); topic = body[2:2 + n].decode(); p = 2 + n
                        if (flags >> 1) & 3:
                            await ws.send(_packet(4, 0, body[p:p + 2])); p += 2
                        await self.publish(topic, body[p:].decode(), sender=ws)
                    elif kind == 12:  # PINGREQ
                        await ws.send(_packet(13, 0, b''))
                    elif kind == 14:  # DISCONNECT
                        return
        except ConnectionClosed:
            pass
        finally:
            self.subs.pop(ws, None)

    async def run(self, port, ready=None):
        async with serve(self.handler, '127.0.0.1', port, subprotocols=['mqtt']) as server:
            if ready:
                ready(server.sockets[0].getsockname()[1])
            while True:
                if self.subs and not self.sim.pause:
                    await self.publish(self.root + '/telemetry', json.dumps(self.sim.sample()))
                await asyncio.sleep(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=9001)
    parser.add_argument('--root', default='group31/bioreactor')
    parser.add_argument('--username')
    parser.add_argument('--password')
    args = parser.parse_args()
    print(f'Test broker with a simulated rig: ws://127.0.0.1:{args.port}  topic root {args.root}', flush=True)
    try:
        asyncio.run(TestRig(args.root, args.username, args.password).run(args.port))
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
