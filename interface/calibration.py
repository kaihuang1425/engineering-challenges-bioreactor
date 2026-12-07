"""Sensor calibration shared with the firmware.

The numbers are read from firmware/bioreactor_main/calibration.h, the one file
the team edits, so the simulator and the dashboard's Calibrate page always use
what the Nano is (or is about to be) flashed with. If the file is missing, the
values below (FinalPIControl.txt, December 2026) are used.
"""
import math
import re
from pathlib import Path

CAL_FILE = Path(__file__).resolve().parents[1] / 'firmware' / 'bioreactor_main' / 'calibration.h'
DEFAULTS = {
    'THERMISTOR_TO_GND': True, 'DIVIDER_SUPPLY_MV': 3300.0, 'R_SERIES': 10000.0,
    'R0': 9796.0, 'BETA': 3788.0, 'T0_K': 298.15,
    'OFFSET_LOW_C': -0.5, 'OFFSET_HIGH_C': -0.75, 'BLEND_START_C': 27.5, 'BLEND_END_C': 29.5,
    'ADC_VALID_MIN_MV': 50.0, 'ADC_VALID_MAX_MV': 3000.0,
    'PH_MV4': 1600.0, 'PH_MV7': 1930.0, 'PH_MV10': 2238.0, 'PH_MV_MIN': 150.0, 'PH_MV_MAX': 3000.0,
    'STIR_PPR': 72.0,
}
LINE = re.compile(r'^\s*constexpr\s+(bool|float|double|int)\s+([A-Z0-9_]+)\s*=\s*([-+0-9.eE]+|true|false)[fF]?\s*;', re.M)


def load(path=CAL_FILE):
    """Return (values, file name or None). Unknown or malformed lines are ignored."""
    values = dict(DEFAULTS)
    try:
        text = Path(path).read_text(encoding='utf-8')
    except OSError:
        return values, None
    for kind, name, raw in LINE.findall(text):
        if name not in DEFAULTS:
            continue
        if kind == 'bool':
            values[name] = raw == 'true'
        else:
            try:
                number = float(raw)
            except ValueError:
                continue
            if math.isfinite(number):
                values[name] = number
    return values, Path(path).name


def celsius_from_ohms(ohms, cal):
    inverse_t = 1 / cal['T0_K'] + math.log(ohms / cal['R0']) / cal['BETA']
    base = 1 / inverse_t - 273.15
    span = cal['BLEND_END_C'] - cal['BLEND_START_C']
    fraction = min(1.0, max(0.0, (base - cal['BLEND_START_C']) / span)) if span else 1.0
    return base + cal['OFFSET_LOW_C'] + fraction * (cal['OFFSET_HIGH_C'] - cal['OFFSET_LOW_C'])


def ohms_for_celsius(celsius, cal):
    """Thermistor resistance at which the firmware reads `celsius` (inverts the offset blend)."""
    low, high = celsius - 5, celsius + 5
    def ohms(base):
        return cal['R0'] * math.exp(cal['BETA'] * (1 / (base + 273.15) - 1 / cal['T0_K']))
    for _ in range(60):
        mid = (low + high) / 2
        if celsius_from_ohms(ohms(mid), cal) < celsius:
            low = mid
        else:
            high = mid
    return ohms((low + high) / 2)


def divider_mv(ohms, cal):
    total = cal['R_SERIES'] + ohms
    share = ohms / total if cal['THERMISTOR_TO_GND'] else cal['R_SERIES'] / total
    return cal['DIVIDER_SUPPLY_MV'] * share


def ph_mv(ph, cal):
    """Probe-board millivolts for a pH value (the firmware's 3-point map, inverted)."""
    if ph >= 7:
        return cal['PH_MV7'] + (ph - 7) * (cal['PH_MV10'] - cal['PH_MV7']) / 3
    return cal['PH_MV7'] + (ph - 7) * (cal['PH_MV7'] - cal['PH_MV4']) / 3
