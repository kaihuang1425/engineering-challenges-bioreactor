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
bool phSampled = false, phBadTiming = false, phWasMixing = false;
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
void phIdle(uint32_t now) { phRun = false; phWasMixing = false; phPumpsOff(now); }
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
  phRun = true; phWasMixing = false;
  phNextAt = now + Config::PH_SETTLE_MS;
}
bool phCanReset() {
  return !phRun && !phAcidOn && !phBaseOn && phValid &&
    phAcidMs < Config::PH_DOSE_LIMIT_MS && phBaseMs < Config::PH_DOSE_LIMIT_MS;
}
void phResetFaults() { if (phCanReset()) phFaults = 0; }
void phUpdate(uint32_t now, bool mixing) {
  // Runs each loop, independently of slower sensing and telemetry.
  if ((phAcidOn || phBaseOn) && timeReached(now, phPumpOffAt)) phPumpsOff(now);
  if (phAcidElapsed(now) >= Config::PH_DOSE_LIMIT_MS ||
      phBaseElapsed(now) >= Config::PH_DOSE_LIMIT_MS) phTrip(PH_DOSE_LIMIT, now);
  if (!phRun || !mixing || !phValid || phFaults || !Config::PH_COMMISSIONED)
    phPumpsOff(now); // Loss of mixing/validity terminates an active dose.
  if (phRun && mixing) {
    if (!phWasMixing) {
      uint32_t settledAt = now + Config::PH_SETTLE_MS;
      // Starting/resuming physical mixing gets its own settling interval.
      // Never shorten a longer existing initial/dose/mixing wait.
      if (timeReached(now, phNextAt) || static_cast<int32_t>(settledAt - phNextAt) > 0)
        phNextAt = settledAt;
    }
    phWasMixing = true;
  } else phWasMixing = false;
  if (!phSampled || now - phSampleAt >= Config::PH_SAMPLE_MS) {
    phSampled = true; phSampleAt = now;
    uint32_t sum = 0;
    for (unsigned i = 0; i < 5; ++i) sum += analogReadMilliVolts(Config::PH_SENSOR_PIN);
    phMV = sum / 5.0f;
    float candidate = phFromMv(phMV);
    phValid = isfinite(candidate) && phMV > Config::PH_MV_MIN &&
      phMV < Config::PH_MV_MAX && candidate >= Config::PH_VALID_MIN &&
      candidate <= Config::PH_VALID_MAX;
    phValue = phValid ? candidate : NAN;
    if (!phValid) {
      phPumpsOff(now);
      if (!phBadTiming) { phBadTiming = true; phBadSince = now; }
    } else phBadTiming = false;
  }
  if (phBadTiming && now - phBadSince >= Config::PH_BAD_MS) phTrip(PH_SENSOR_INVALID, now);
  if (!phRun || !phValid || phFaults || !mixing || !Config::PH_COMMISSIONED ||
      phAcidOn || phBaseOn || !timeReached(now, phNextAt)) return;
  bool acid = phValue > phSetpoint + Config::PH_DEADBAND;
  bool base = phValue < phSetpoint - Config::PH_DEADBAND;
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
