#pragma once
#include "config.h"
#include <math.h>
// Heating: thermistor reading and PI control from the heating team's
// FinalPIControl.txt, with the integrated firmware's latching faults.
enum HeatFault : uint32_t { HEAT_SENSOR_INVALID = 1, HEAT_OVER_TEMP = 2 };
bool heatRun = false, heatValid = false, heatSampled = false, heatFilterPrimed = false;
uint32_t heatFaults = 0, heatSampleAt = 0;
float heatSetpoint = Config::HEAT_DEFAULT_C, heatRawC = NAN, heatC = NAN, heatMV = NAN, heatOhm = NAN;
float heatDuty = 0.0f, heatIntegral = 0.0f, heatBuffer[5] = {};
unsigned heatBufferIndex = 0;
void heatWrite(float duty) {
  if (!Config::HEAT_COMMISSIONED || !heatRun || heatFaults || !heatValid) duty = 0;
  duty = constrain(duty, 0.0f, Config::HEAT_MAX_DUTY);
  int pwm = static_cast<int>(lroundf(duty * 255.0f));
  int maximum = static_cast<int>(floorf(Config::HEAT_MAX_DUTY * 255.0f));
  if (pwm > maximum) pwm = maximum;
  analogWrite(Config::HEATER_PIN, pwm); heatDuty = pwm / 255.0f;
}
void heatIdle() { heatRun = false; heatIntegral = 0; heatWrite(0); }
void heatTrip(uint32_t fault) { heatFaults |= fault; heatIdle(); }
void heatBegin() {
  pinMode(Config::HEATER_PIN, OUTPUT); analogWrite(Config::HEATER_PIN, 0);
  analogSetPinAttenuation(Config::THERMISTOR_PIN, ADC_11db);
}
bool heatCanStart() {
  return Config::HEAT_COMMISSIONED && heatValid && heatFaults == 0 && heatC < Config::HEAT_CUTOFF_C;
}
void heatStart() {
  if (heatRun || !heatCanStart()) return;
  heatRun = true; heatIntegral = 0;
}
bool heatCanReset() {
  return !heatRun && heatDuty == 0 && heatValid &&
    (!(heatFaults & HEAT_OVER_TEMP) || heatC < Config::HEAT_RESET_BELOW_C);
}
void heatResetFaults() { if (heatCanReset()) heatFaults = 0; }
float heatMedian(float sample) {
  if (!heatFilterPrimed) {
    for (unsigned i = 0; i < 5; ++i) heatBuffer[i] = sample;
    heatFilterPrimed = true;
  }
  heatBuffer[heatBufferIndex] = sample; heatBufferIndex = (heatBufferIndex + 1) % 5;
  float sorted[5];
  for (unsigned i = 0; i < 5; ++i) sorted[i] = heatBuffer[i];
  for (unsigned i = 0; i < 4; ++i) for (unsigned j = i + 1; j < 5; ++j) {
    if (sorted[j] < sorted[i]) { float x = sorted[i]; sorted[i] = sorted[j]; sorted[j] = x; }
  }
  return sorted[2];
}
// Thermistor ohms from the divider voltage (see calibration.h for the wiring).
float heatOhmsFromMv(float mv) {
  if (Config::THERMISTOR_TO_GND) return Config::R_SERIES * mv / (Config::DIVIDER_SUPPLY_MV - mv);
  return Config::R_SERIES * (Config::DIVIDER_SUPPLY_MV / mv - 1.0f);
}
// Beta model plus the calibration offset, which slides from OFFSET_LOW_C to OFFSET_HIGH_C.
float heatCelsiusFromOhms(float ohms) {
  float inverseT = 1.0f / Config::T0_K + logf(ohms / Config::R0) / Config::BETA;
  float baseC = 1.0f / inverseT - 273.15f;
  float fraction = constrain((baseC - Config::BLEND_START_C) / (Config::BLEND_END_C - Config::BLEND_START_C), 0.0f, 1.0f);
  return baseC + Config::OFFSET_LOW_C + fraction * (Config::OFFSET_HIGH_C - Config::OFFSET_LOW_C);
}
void heatUpdate(uint32_t now) {
  if (heatSampled && now - heatSampleAt < Config::HEAT_SAMPLE_MS) return;
  float dt = heatSampled ? (now - heatSampleAt) / 1000.0f : 1.0f;
  heatSampleAt = now; heatSampled = true;
  float sum = 0;
  for (int i = 0; i < Config::HEAT_ADC_READS; ++i) sum += analogReadMilliVolts(Config::THERMISTOR_PIN);
  heatMV = sum / Config::HEAT_ADC_READS;
  heatValid = isfinite(heatMV) && heatMV > Config::ADC_VALID_MIN_MV &&
    heatMV < Config::ADC_VALID_MAX_MV && heatMV < Config::DIVIDER_SUPPLY_MV;
  float candidate = NAN;
  heatOhm = NAN;
  if (heatValid) {
    heatOhm = heatOhmsFromMv(heatMV);
    candidate = heatCelsiusFromOhms(heatOhm);
    heatValid = isfinite(heatOhm) && heatOhm > 0 && isfinite(candidate) && candidate >= -5.0f && candidate <= 80.0f;
  }
  if (!heatValid) {
    heatRawC = heatC = NAN; heatFilterPrimed = false; heatTrip(HEAT_SENSOR_INVALID); return;
  }
  heatRawC = candidate; heatC = heatMedian(candidate);
  // Hard cutoff on the filtered reading, as in FinalPIControl.txt. It also applies while idle
  // and latches until a Reset once the reading is below HEAT_RESET_BELOW_C.
  if (heatC >= Config::HEAT_CUTOFF_C) { heatTrip(HEAT_OVER_TEMP); return; }
  if (!heatRun || heatFaults || !Config::HEAT_COMMISSIONED) { heatWrite(0); return; }
  float error = heatSetpoint - heatC;
  float proportional = Config::HEAT_KP * error;
  // Anti-windup: integrate only near the target, unwind faster above it,
  // and drop the integral once well above the target.
  if (fabsf(error) <= Config::HEAT_INTEGRAL_BAND_C) {
    float gain = error >= 0 ? Config::HEAT_KI : Config::HEAT_KI * Config::HEAT_UNWIND_GAIN;
    heatIntegral = constrain(heatIntegral + gain * error * dt, 0.0f, Config::HEAT_INTEGRAL_MAX_PCT);
  } else if (error < -Config::HEAT_INTEGRAL_BAND_C) {
    heatIntegral = 0;
  }
  heatWrite(constrain((proportional + heatIntegral) / 100.0f, 0.0f, Config::HEAT_MAX_DUTY));
}
