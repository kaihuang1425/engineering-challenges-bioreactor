"""Boot-aware telemetry history and end-to-end Nano command confirmation."""
from collections import deque
from datetime import datetime, timezone
import time
import uuid

from interface.protocol import (
    UINT32, parse_json, newer_u32, validate_telemetry,
    validate_semantic_command, validate_ack,
)


class Packet:
    def __init__(self, data):
        self.data = validate_telemetry(data)
        self.received_at = datetime.now(timezone.utc).isoformat()

    @classmethod
    def parse(cls, message):
        return cls(parse_json(message))

    @classmethod
    def load(cls, path):
        with open(path, encoding='utf-8') as source:
            return cls.parse(source.read())


class BioreactorModel:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.history = deque(maxlen=3600)
        self.latest = None
        self.last_received = None
        self.seen_boots = deque(maxlen=16)
        self.broker_connected = False
        self.gateway_status = 'unknown'
        self.last_error = None
        self.pending = {}
        self.events = deque()
        self.rejected_packets = 0

    def append(self, packet):
        if not isinstance(packet, Packet):
            packet = Packet(packet)
        d = packet.data
        if self.latest is not None:
            old = self.latest.data
            if d['boot_id'] == old['boot_id']:
                # Equal/reordered sequence must not refresh liveness or plots.
                if not newer_u32(d['seq'], old['seq']):
                    self.rejected_packets += 1
                    return False
                delta_uptime = (d['uptime_ms'] - old['uptime_ms']) & UINT32
                if delta_uptime >= 0x80000000:
                    self.rejected_packets += 1
                    return False
            else:
                if d['boot_id'] in self.seen_boots:
                    self.rejected_packets += 1
                    return False
                self.history.clear()
                for command_id in list(self.pending):
                    self.finish(command_id, 'interrupted', 'controller_reboot', 'Controller rebooted before confirmation')
        if d['boot_id'] not in self.seen_boots:
            self.seen_boots.append(d['boot_id'])
        self.latest = packet
        self.last_received = self.clock()
        self.history.append(packet)
        return True

    def age(self):
        return None if self.last_received is None else self.clock() - self.last_received

    def fresh(self, limit=5):
        return self.last_received is not None and self.age() < limit

    def build_command(self, request):
        # At most 2 seconds old: a 5-second MCU deadline still has transit margin.
        if not self.fresh(2):
            raise ValueError('Fresh controller telemetry is required before sending commands')
        if not self.broker_connected or self.gateway_status != 'online':
            raise ValueError('Broker and gateway must be online before sending commands')
        if len(self.pending) >= 32:
            raise ValueError('Too many unconfirmed commands')
        latest = self.latest.data
        validate_semantic_command(request, latest['stir_mode'])
        command = {
            'v': 1, 'type': 'command', 'id': uuid.uuid4().hex,
            'boot_id': latest['boot_id'],
            'expires_uptime_ms': (latest['uptime_ms'] + 5000) & UINT32,
            **request,
        }
        self.pending[command['id']] = {'command': command, 'sent_at': self.clock()}
        return command

    def finish(self, command_id, state, code, message, ack=None):
        pending = self.pending.pop(command_id, None)
        if not pending:
            return None
        event = {'kind': 'command', 'id': command_id, 'state': state,
                 'code': code, 'message': message, 'command': pending['command']}
        if ack is not None:
            event['ack'] = ack
        self.events.append(event)
        return event

    def receive_ack(self, data):
        validate_ack(data)
        self.expire_commands()
        pending = self.pending.get(data['id'])
        if not pending or data['boot_id'] != pending['command']['boot_id']:
            return False
        if not self.latest or data['boot_id'] != self.latest.data['boot_id']:
            return False
        if data['source'] == 'gateway' and data['ok']:
            return False  # Forwarded/received is never the same as applied.
        if data['ok']:
            command = pending['command']
            remaining = (command['expires_uptime_ms'] - data['uptime_ms']) & UINT32
            if not 0 < remaining <= 5000:
                self.finish(data['id'], 'unconfirmed', 'ack_time_mismatch',
                            'Nano acknowledgement execution time is outside this request window', data)
                return True
            mismatches = []
            if command['action'] == 'setpoints':
                for key, requested in command['values'].items():
                    applied = data['applied'].get('sp_' + key)
                    if applied is None or abs(applied - requested) > 0.0001:
                        mismatches.append(key)
            elif command['action'] == 'stir_pwm':
                if abs(data['applied']['motor'] - command['values']['motor']) > 0.5 / 255 + 0.000001:
                    mismatches.append('motor')
            if mismatches:
                self.finish(data['id'], 'unconfirmed', 'ack_value_mismatch',
                            'Nano reported different applied values for ' + ', '.join(mismatches) + '; check telemetry', data)
                return True
        self.finish(data['id'], 'applied' if data['ok'] else 'rejected', data['code'], data['message'], data)
        return True

    def expire_commands(self):
        for command_id, pending in list(self.pending.items()):
            if self.clock() - pending['sent_at'] >= 6:
                self.finish(command_id, 'unconfirmed', 'ack_timeout', 'No Nano acknowledgement; check telemetry before retrying')

    def drain_events(self):
        result = list(self.events)
        self.events.clear()
        return result
