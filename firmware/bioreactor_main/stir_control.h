#pragma once
#include "config.h"
#include <math.h>
// Closed-loop stirring ported from stirringSystem.ino: Hall pulse counting,
// wet-calibrated feedforward plus PI on measured RPM, conditional-integration
// anti-windup. No kick-start: feedforward + PI ramps the motor from standstill.
// The drive-epoch stall detection and mixing check from the v2 integration stay.
enum StirFault : uint32_t { STIR_STALLED = 1 };
bool stirRun = false, stirValid = false;
bool stirRecentMotion = false, stirMotionAfterFault = false;
uint32_t stirFaults = 0;
int stirPwmOut = 0;
float stirSetpoint = Config::STIR_RPM_DEFAULT; // RPM target; applied when running
float stirIntegral = 0.0f;                    // PI integral term, in PWM units
float stirSmoothRpm = 0.0f, stirRpm = NAN;
uint32_t stirWindowAt = 0, stirLastPulseAt = 0, stirDriveAt = 0;
volatile uint32_t stirPulses = 0, stirLastPulseUs = 0, stirLastAcceptedPulseMs = 0;
volatile bool stirPulseEverSeen = false;
void IRAM_ATTR stirPulseISR() {
  uint32_t now = static_cast<uint32_t>(micros());
  if (now - stirLastPulseUs >= Config::STIR_DEBOUNCE_US) {
    stirPulses = stirPulses + 1; stirLastPulseUs = now;
    // millis() is ARDUINO_ISR_ATTR in the supported ESP32 core 3.3.12.
    stirLastAcceptedPulseMs = static_cast<uint32_t>(millis());
    stirPulseEverSeen = true;
  }
}
float stirFeedforward(float rpm) {
  if (rpm <= 0.0f) return 0.0f;
  return constrain(Config::STIR_FF_INTERCEPT + Config::STIR_FF_SLOPE * rpm,
                   static_cast<float>(Config::STIR_MIN_RUN_PWM), 255.0f);
}
void stirWrite(int pwm, uint32_t now) {
  pwm = constrain(pwm, 0, 255);
  if (!Config::STIR_COMMISSIONED || !stirRun || stirFaults) pwm = 0;
  // Updating an already driven motor must not reset the stall grace period.
  if (stirPwmOut == 0 && pwm > 0) stirDriveAt = now;
  analogWrite(Config::STIR_MOTOR_PIN, pwm); stirPwmOut = pwm;
}
// The caller validates the range. A running loop keeps its integral term,
// as in the sketch, so a new target does not restart from feedforward.
void stirSetTarget(float rpm) { stirSetpoint = rpm; }
void stirIdle(uint32_t now) {
  stirRun = false; stirRecentMotion = false; stirIntegral = 0.0f; stirWrite(0, now);
}
void stirTrip(uint32_t now) {
  stirFaults |= STIR_STALLED; stirMotionAfterFault = false; stirValid = false; stirIdle(now);
}
void stirBegin() {
  pinMode(Config::STIR_SENSOR_PIN, INPUT_PULLUP);
  pinMode(Config::STIR_MOTOR_PIN, OUTPUT);
  analogWrite(Config::STIR_MOTOR_PIN, 0);
  attachInterrupt(digitalPinToInterrupt(Config::STIR_SENSOR_PIN), stirPulseISR, RISING);
  stirWindowAt = static_cast<uint32_t>(millis());
}
bool stirCanStart() { return Config::STIR_COMMISSIONED && stirValid && stirFaults == 0; }
void stirStart(uint32_t now) {
  if (stirRun || !stirCanStart()) return;
  stirRun = true; stirIntegral = 0.0f;
  stirWrite(static_cast<int>(lroundf(stirFeedforward(stirSetpoint))), now); // start at feedforward
}
bool stirCanReset() {
  // With outputs stopped, manually turn the shaft to prove sensor motion after a stall.
  return !stirRun && stirPwmOut == 0 && stirValid &&
    (!(stirFaults & STIR_STALLED) || stirMotionAfterFault);
}
void stirResetFaults() { if (stirCanReset()) stirFaults = 0; }
bool stirMixing(uint32_t now) {
  return stirRun && stirPwmOut > 0 && !stirFaults && stirValid && stirRecentMotion &&
    !timeReached(now, stirLastPulseAt + Config::STIR_MOTION_MS + 1) && stirRpm > 0;
}
void stirControl(float dt, uint32_t now) {
  float error = stirSetpoint - stirSmoothRpm;
  float ff = stirFeedforward(stirSetpoint);
  float p = Config::STIR_KP * error;
  float tentative = ff + p + stirIntegral;
  bool saturatingHigh = tentative >= 255.0f && error > 0.0f;
  bool saturatingLow = tentative <= Config::STIR_MIN_RUN_PWM && error < 0.0f;
  if (!saturatingHigh && !saturatingLow)
    stirIntegral = constrain(stirIntegral + Config::STIR_KI * error * dt,
                             -Config::STIR_MAX_INTEGRAL_PWM, Config::STIR_MAX_INTEGRAL_PWM);
  stirWrite(constrain(static_cast<int>(lroundf(ff + p + stirIntegral)),
                      Config::STIR_MIN_RUN_PWM, 255), now);
}
void stirUpdate(uint32_t now) {
  // Timestamp and pulse count are copied together below when a window is due.
  // Between windows the atomic 32-bit timestamp keeps stall age accurate.
  noInterrupts();
  uint32_t latestPulseAt = stirLastAcceptedPulseMs;
  bool pulseSeen = stirPulseEverSeen;
  interrupts();
  if (pulseSeen) stirLastPulseAt = latestPulseAt;
  if (now - stirWindowAt >= Config::STIR_CONTROL_MS) {
    uint32_t elapsed = now - stirWindowAt; stirWindowAt = now;
    noInterrupts();
    uint32_t pulses = stirPulses;
    latestPulseAt = stirLastAcceptedPulseMs;
    pulseSeen = stirPulseEverSeen;
    stirPulses = 0;
    interrupts();
    if (pulseSeen) stirLastPulseAt = latestPulseAt;
    float rawRpm = pulses * 60000.0f / (elapsed * Config::STIR_PPR);
    stirRecentMotion = pulses > 0;
    if (!pulses) stirSmoothRpm = 0.0f;
    else {
      stirSmoothRpm = stirSmoothRpm == 0.0f ? rawRpm :
        Config::STIR_SMOOTH_OLD * stirSmoothRpm + (1.0f - Config::STIR_SMOOTH_OLD) * rawRpm;
      if (stirFaults) stirMotionAfterFault = true;
    }
    stirValid = Config::STIR_PPR > 0 && isfinite(stirSmoothRpm) &&
      (!stirFaults || stirMotionAfterFault);
    stirRpm = stirValid ? stirSmoothRpm : NAN;
    // PI runs with zero pulses too, so the loop ramps up from standstill.
    if (stirRun) stirControl(elapsed / 1000.0f, now);
  }
  // An ISR may have captured the following millisecond after this loop's 'now'.
  // Signed deadlines avoid treating that tiny future timestamp as a huge age.
  if (stirRun && stirPwmOut > 0 && timeReached(now, stirDriveAt + Config::STIR_STALL_MS) &&
      (!pulseSeen || timeReached(now, stirLastPulseAt + Config::STIR_STALL_MS))) stirTrip(now);
}
