#pragma once
#include "config.h"
#include <math.h>
enum PhFault : uint32_t { PH_SENSOR_INVALID = 1, PH_DOSE_LIMIT = 2 };
bool phRun = false, phValid = false, phAcidOn = false, phBaseOn = false;
uint32_t phFaults = 0;
float phSetpoint = Config::PH_DEFAULT, phValue = NAN, phMV = NAN;
uint32_t phAcidMs = 0, phBaseMs = 0; // Completed actual on-time; no command resets it.
uint32_t phPumpStartedAt = 0, phPumpOffAt = 0, phNextAt = 0;
uint32_t phSampleAt = 0, phBadSince = 0;
bool phSampled = false, phBadTiming = false;
// Dosing filter: the last PH_FILTER_MS of valid samples (one per PH_SAMPLE_MS).
constexpr size_t PH_FILTER_SAMPLES = Config::PH_FILTER_MS / Config::PH_SAMPLE_MS;
float phRecent[PH_FILTER_SAMPLES] = {};
size_t phRecentNext = 0, phRecentCount = 0;
float phFiltered = NAN;  // median of phRecent once full; what dosing decisions use
float phMedian(float *values, size_t count) {
  for (size_t i = 1; i < count; ++i) {   // insertion sort: at most PH_READS values
    float v = values[i]; size_t j = i;
    while (j > 0 && values[j - 1] > v) { values[j] = values[j - 1]; --j; }
    values[j] = v;
  }
  return count % 2 ? values[count / 2] : 0.5f * (values[count / 2 - 1] + values[count / 2]);
}
uint32_t phAcidElapsed(uint32_t now) {
  return phAcidMs + (phAcidOn ? now - phPumpStartedAt : 0);
}
uint32_t phBaseElapsed(uint32_t now) {
  return phBaseMs + (phBaseOn ? now - phPumpStartedAt : 0);
}
void phPumpsOff(uint32_t now) {
  digitalWrite(Config::PH_ACID_PIN, LOW);
  digitalWrite(Config::PH_BASE_PIN, LOW);
  if (phAcidOn) phAcidMs += now - phPumpStartedAt;
  if (phBaseOn) phBaseMs += now - phPumpStartedAt;
  phAcidOn = phBaseOn = false;
}
float phFromMv(float mv) {
  // 3-point, piecewise linear: pH 7..10 segment on the pH 10 side of the
  // pH 7 point, pH 4..7 segment on the other side. Works for either slope sign.
  const float lowSpan = Config::PH_MV7 - Config::PH_MV4;
  const float highSpan = Config::PH_MV10 - Config::PH_MV7;
  if (fabsf(lowSpan) <= 1.0f || fabsf(highSpan) <= 1.0f) return NAN;
  if ((mv - Config::PH_MV7) * highSpan > 0) return 7.0f + (mv - Config::PH_MV7) * 3.0f / highSpan;
  return 7.0f + (mv - Config::PH_MV7) * 3.0f / lowSpan;
}
void phIdle(uint32_t now) { phRun = false; phPumpsOff(now); }
void phTrip(uint32_t fault, uint32_t now) { phFaults |= fault; phIdle(now); }
void phBegin() {
  pinMode(Config::PH_ACID_PIN, OUTPUT);
  pinMode(Config::PH_BASE_PIN, OUTPUT);
  phPumpsOff(static_cast<uint32_t>(millis()));
  analogSetPinAttenuation(Config::PH_SENSOR_PIN, ADC_11db);
}
bool phCanStart() {
  return Config::PH_COMMISSIONED && phValid && phFaults == 0 &&
    phAcidMs < Config::PH_DOSE_LIMIT_MS && phBaseMs < Config::PH_DOSE_LIMIT_MS;
}
void phStart(uint32_t now) {
  if (phRun || !phCanStart()) return;
  phRun = true;
  phNextAt = now + Config::PH_START_WAIT_MS;
}
bool phCanReset() {
  return !phRun && !phAcidOn && !phBaseOn && phValid &&
    phAcidMs < Config::PH_DOSE_LIMIT_MS && phBaseMs < Config::PH_DOSE_LIMIT_MS;
}
void phResetFaults() { if (phCanReset()) phFaults = 0; }
void phUpdate(uint32_t now) {
  // Runs each loop, independently of slower sensing and telemetry.
  // Dosing does not wait for stirring; it waits PH_MIX_MS between doses and decides on phFiltered.
  if ((phAcidOn || phBaseOn) && timeReached(now, phPumpOffAt)) phPumpsOff(now);
  if (phAcidElapsed(now) >= Config::PH_DOSE_LIMIT_MS ||
      phBaseElapsed(now) >= Config::PH_DOSE_LIMIT_MS) phTrip(PH_DOSE_LIMIT, now);
  if (!phRun || !phValid || phFaults || !Config::PH_COMMISSIONED)
    phPumpsOff(now); // Loss of validity terminates an active dose.
  if (!phSampled || now - phSampleAt >= Config::PH_SAMPLE_MS) {
    phSampled = true; phSampleAt = now;
    // Spread the reads over several motor PWM periods and keep the median, so a
    // sample is no longer all-on or all-off the motor pulse.
    float reads[Config::PH_READS];
    for (unsigned i = 0; i < Config::PH_READS; ++i) {
      if (i) delayMicroseconds(Config::PH_READ_GAP_US);
      reads[i] = analogReadMilliVolts(Config::PH_SENSOR_PIN);
    }
    phMV = phMedian(reads, Config::PH_READS);
    float candidate = phFromMv(phMV);
    phValid = isfinite(candidate) && phMV > Config::PH_MV_MIN &&
      phMV < Config::PH_MV_MAX && candidate >= Config::PH_VALID_MIN &&
      candidate <= Config::PH_VALID_MAX;
    phValue = phValid ? candidate : NAN;   // live value, shown on the dashboard
    if (!phValid) {
      phPumpsOff(now);
      phRecentCount = 0; phFiltered = NAN;  // refill the filter from good readings only
      if (!phBadTiming) { phBadTiming = true; phBadSince = now; }
    } else {
      phBadTiming = false;
      phRecent[phRecentNext] = phValue;
      phRecentNext = (phRecentNext + 1) % PH_FILTER_SAMPLES;
      if (phRecentCount < PH_FILTER_SAMPLES) ++phRecentCount;
      if (phRecentCount == PH_FILTER_SAMPLES) {
        float sorted[PH_FILTER_SAMPLES];
        for (size_t i = 0; i < PH_FILTER_SAMPLES; ++i) sorted[i] = phRecent[i];
        phFiltered = phMedian(sorted, PH_FILTER_SAMPLES);
      }
    }
  }
  if (phBadTiming && now - phBadSince >= Config::PH_BAD_MS) phTrip(PH_SENSOR_INVALID, now);
  if (!phRun || !phValid || phFaults || !Config::PH_COMMISSIONED ||
      phAcidOn || phBaseOn || !timeReached(now, phNextAt) || !isfinite(phFiltered)) return;
  // Decide on the filtered value. PH_MIX_MS after a dose is longer than PH_FILTER_MS,
  // so the window never holds readings taken while a pump ran.
  bool acid = phFiltered > phSetpoint + Config::PH_DEADBAND;
  bool base = phFiltered < phSetpoint - Config::PH_DEADBAND;
  if (!acid && !base) return;
  uint32_t used = acid ? phAcidMs : phBaseMs;
  uint32_t remaining = Config::PH_DOSE_LIMIT_MS - used;
  uint32_t duration = remaining < Config::PH_PULSE_MS ? remaining : Config::PH_PULSE_MS;
  if (!duration) { phTrip(PH_DOSE_LIMIT, now); return; }
  phPumpsOff(now);
  phAcidOn = acid; phBaseOn = base;
  phPumpStartedAt = now; phPumpOffAt = now + duration;
  phNextAt = now + duration + Config::PH_MIX_MS;
  digitalWrite(acid ? Config::PH_ACID_PIN : Config::PH_BASE_PIN, HIGH);
}
