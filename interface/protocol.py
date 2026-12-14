"""Strict v1 contract shared by the local bridge, model and simulator.

The wire format is documented in docs/PROTOCOL.md. No numeric coercion is used:
JSON true, "30", null, NaN and Infinity aren't accepted as setpoints.
"""
import json
import math
import re

UINT32 = 0xFFFFFFFF
# The module asks for 25..35 C; the Nano's hard cutoff is 36.5 C (HEAT_CUTOFF_C in config.h).
RANGES = {'temp': (25, 35), 'ph': (3, 7), 'rpm': (500, 1500)}
SENSORS = ('temp', 'ph', 'rpm')
TARGETS = ('all', 'heat', 'ph', 'stir')
ACTIONS = ('setpoints', 'start', 'idle', 'reset_faults', 'stir_pwm')
ID_RE = re.compile(r'[A-Za-z0-9_-]{1,48}\Z')
BOOT_RE = re.compile(r'[0-9a-fA-F]{8}\Z')


def object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON key: ' + key)
        result[key] = value
    return result


def parse_json(text, limit=2048):
    if isinstance(text, bytes):
        if len(text) > limit:
            raise ValueError('Message exceeds size limit')
        text = text.decode('ascii')
    if not isinstance(text, str) or len(text.encode('ascii')) > limit:
        raise ValueError('Message exceeds size limit')
    def invalid_constant(value):
        raise ValueError('Nonfinite JSON number: ' + value)
    try:
        result = json.loads(text, object_pairs_hook=object_pairs, parse_constant=invalid_constant)
    except RecursionError as exc:
        raise ValueError('JSON nesting too deep') from exc
    if not isinstance(result, dict):
        raise ValueError('JSON message must be an object')
    return result


def number(value, low=None, high=None):
    if type(value) not in (int, float):
        return False
    try:
        if not math.isfinite(value):
            return False
    except OverflowError:
        return False
    return (low is None or value >= low) and (high is None or value <= high)


def uint32(value):
    return type(value) is int and 0 <= value <= UINT32


def require(condition, message):
    if not condition:
        raise ValueError(message)


def newer_u32(candidate, previous):
    difference = (candidate - previous) & UINT32
    return 0 < difference < 0x80000000


def validate_telemetry(data):
    require(isinstance(data, dict), 'Telemetry must be an object')
    require(type(data.get('v')) is int and data['v'] == 1 and data.get('type') == 'telemetry', 'Expected v1 telemetry')
    require(data.get('device_id') == 'group31-nano', 'Unknown device_id')
    require(isinstance(data.get('boot_id'), str) and BOOT_RE.fullmatch(data['boot_id']), 'Invalid boot_id')
    require(uint32(data.get('seq')) and uint32(data.get('uptime_ms')), 'Invalid sequence or uptime')
    valid = data.get('valid')
    require(isinstance(valid, dict) and set(valid) == set(SENSORS), 'Missing sensor validity flags')
    for key in SENSORS:
        require(type(valid[key]) is bool and key in data, 'Invalid validity flag: ' + key)
        require(number(data[key]) if valid[key] else data[key] is None, 'Reading/validity mismatch: ' + key)
    for key in ('temp', 'ph'):
        require(number(data.get('sp_' + key), *RANGES[key]), 'Invalid applied setpoint: ' + key)
    require(data.get('stir_mode') in ('pwm', 'pi'), 'Unknown stirring mode')
    require(data.get('sp_rpm') is None if data['stir_mode'] == 'pwm' else number(data.get('sp_rpm'), *RANGES['rpm']), 'Invalid applied RPM setpoint')
    for key in ('heater', 'motor'):
        require(number(data.get(key), 0, 1), 'Invalid effort: ' + key)
    for key in ('acid', 'base'):
        require(type(data.get(key)) is int and data[key] in (0, 1), 'Invalid pump state: ' + key)
    require(not (data['acid'] and data['base']), 'Both dosing pumps active')
    for key in ('acid_ms', 'base_ms'):
        require(uint32(data.get(key)), 'Invalid cumulative pump time: ' + key)
    for group, keys in [('run', ('heat', 'ph', 'stir')), ('configured', ('heat', 'ph', 'stir'))]:
        require(isinstance(data.get(group), dict) and set(data[group]) == set(keys), 'Missing ' + group)
        require(all(type(data[group][k]) is bool for k in keys), 'Invalid ' + group + ' flags')
    for key in ('mixing', 'simulation'):
        require(type(data.get(key)) is bool, 'Invalid ' + key)
    faults = data.get('faults')
    require(isinstance(faults, dict) and set(faults) == {'heating', 'ph', 'stirring', 'system'}, 'Invalid fault groups')
    for codes in faults.values():
        require(isinstance(codes, list) and len(codes) <= 16 and all(isinstance(c, str) and 0 < len(c) <= 64 for c in codes), 'Invalid fault codes')
        require(len(set(codes)) == len(codes), 'Duplicate fault codes')
    return data


def validate_semantic_command(data, stir_mode):
    require(isinstance(data, dict) and set(data) <= {'action', 'target', 'values'}, 'Unknown command fields')
    action = data.get('action')
    require(action in ACTIONS, 'Unknown action')
    if action in ('setpoints', 'stir_pwm'):
        require('target' not in data, 'This action has no target field')
        values = data.get('values')
        require(isinstance(values, dict) and bool(values), 'Missing values')
        if action == 'setpoints':
            require(set(values) <= set(RANGES), 'Unknown setpoint key')
            for key, value in values.items():
                require(number(value, *RANGES[key]), 'Invalid setpoint: ' + key)
            require('rpm' not in values or stir_mode == 'pi', 'RPM setpoint unavailable in PWM mode')
        else:
            require(set(values) == {'motor'} and number(values['motor'], 0, 1), 'Motor duty must be 0..1')
            require(stir_mode == 'pwm', 'Manual PWM unavailable in PI mode')
    else:
        require('values' not in data and data.get('target', 'all') in TARGETS, 'Invalid target or values')
    return data


def validate_ack(data):
    require(isinstance(data, dict) and type(data.get('v')) is int and data['v'] == 1 and data.get('type') == 'ack', 'Invalid ack envelope')
    require(data.get('source') in ('nano', 'gateway') and type(data.get('ok')) is bool, 'Invalid ack source/result')
    require(data.get('device_id') == 'group31-nano', 'Unknown ack device')
    # Malformed input may have no trustworthy request ID. Such negative replies
    # are diagnostics only and can never match a pending command.
    valid_id = isinstance(data.get('id'), str) and ID_RE.fullmatch(data['id'])
    require(valid_id or (data.get('id') == '' and data['ok'] is False), 'Invalid ack id')
    valid_boot = isinstance(data.get('boot_id'), str) and BOOT_RE.fullmatch(data['boot_id'])
    require(valid_boot or (data.get('boot_id') == '' and data['source'] == 'gateway' and data['ok'] is False), 'Invalid ack boot')
    require(isinstance(data.get('code'), str) and 0 < len(data['code']) <= 64, 'Invalid ack code')
    require(isinstance(data.get('message'), str) and len(data['message']) <= 200, 'Invalid ack message')
    if data['source'] == 'nano':
        require(uint32(data.get('uptime_ms')), 'Invalid ack uptime')
        applied = data.get('applied')
        require(isinstance(applied, dict), 'Nano acknowledgement must report applied values')
        for key in ('temp', 'ph'):
            require(number(applied.get('sp_' + key), *RANGES[key]), 'Invalid ack applied setpoint')
        require(applied.get('sp_rpm') is None or number(applied.get('sp_rpm'), *RANGES['rpm']), 'Invalid ack applied RPM')
        require(number(applied.get('motor'), 0, 1), 'Invalid ack applied motor duty')
    return data
