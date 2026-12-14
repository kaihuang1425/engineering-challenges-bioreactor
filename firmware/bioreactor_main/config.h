#pragma once
#include <Arduino.h>
#include <stdint.h>
#include "pins.h"         // which pin does which job
#include "calibration.h"  // sensor calibration numbers

// Target: Arduino Nano ESP32, Tools > Pin Numbering > By Arduino pin.
// Enable each flag only after its wiring, calibration and actuator checks.
// Telemetry remains available with all flags false. No actuator can start.
namespace Config {
constexpr bool HEAT_COMMISSIONED = false;
constexpr bool PH_COMMISSIONED = false;
constexpr bool STIR_COMMISSIONED = false;
// Heating control from the heating team's FinalPIControl.txt. Their 33.5 C cutoff was raised to 36.5 C
// on 14 Dec so targets cover the module's 25..35 C (Eric). Check the thermistor near 35 C before heating to it.
constexpr float HEAT_DEFAULT_C = 30.0f;        // tuned target
constexpr float HEAT_TARGET_MIN_C = 25.0f;
constexpr float HEAT_TARGET_MAX_C = 35.0f;     // top of the module's range; 1.5 C under the cutoff
constexpr float HEAT_CUTOFF_C = 36.5f;         // hard cutoff on the filtered reading; latches
constexpr float HEAT_RESET_BELOW_C = 35.5f;    // a latched cutoff can be reset once below this
constexpr float HEAT_KP = 22.0f;               // percent per degree C
constexpr float HEAT_KI = 0.08f;               // percent per (degree C * second)
constexpr float HEAT_UNWIND_GAIN = 3.0f;       // integral unwinds 3x faster above target
constexpr float HEAT_INTEGRAL_BAND_C = 1.2f;   // integrate only within +/-1.2 C of target
constexpr float HEAT_INTEGRAL_MAX_PCT = 12.0f; // integral clamp, 0..12 percent
constexpr float HEAT_MAX_DUTY = 0.60f;         // ~28.8 W, under the 30 W heater rating
constexpr uint32_t HEAT_SAMPLE_MS = 1000;
constexpr int HEAT_ADC_READS = 16;             // ADC reads averaged per sample
constexpr float PH_DEFAULT = 5.0f;
constexpr float PH_DEADBAND = 0.2f;    // no dose within +/-0.2 of the target (pH team's tolerance)
constexpr float PH_VALID_MIN = 2.0f;
constexpr float PH_VALID_MAX = 12.0f;
constexpr uint32_t PH_SAMPLE_MS = 100;
// pH noise filter (10 Dec): the motor PWM (~1 kHz) and pumps disturb the probe signal.
// Each sample spreads PH_READS reads PH_READ_GAP_US apart (about 3 ms, several PWM
// periods) and keeps their median: shown live on the dashboard. Dosing decisions use the
// median of the last PH_FILTER_MS of samples. Works while disturbed reads are under half,
// i.e. stirrer duty below about 50%.
constexpr unsigned PH_READS = 20;
constexpr uint32_t PH_READ_GAP_US = 150;
constexpr uint32_t PH_FILTER_MS = 3000;
constexpr uint32_t PH_BAD_MS = 3000;
constexpr uint32_t PH_START_WAIT_MS = 1000; // wait after Start before the first dose; stirring not required (9 Dec: Eric's 1 s; pH team's settle was 30 s)
constexpr uint32_t PH_PULSE_MS = 1000;  // one dose (9 Dec: 1 s; team tuning was 500 ms)
constexpr uint32_t PH_MIX_MS = 10000;   // idle wait after each dose (9 Dec: Eric, 10 s to try faster dosing; pH team's value was 60 s)
// Actual on-time per pump since boot. Commands never reset this budget.
constexpr uint32_t PH_DOSE_LIMIT_MS = 60000;
// Stirring: closed-loop RPM control from stirringSystem.ino (wet calibration).
constexpr uint32_t STIR_DEBOUNCE_US = 200;   // filters <200 us brush/PWM spikes
constexpr uint32_t STIR_CONTROL_MS = 200;    // 5 Hz speed measurement + PI update
constexpr float STIR_SMOOTH_OLD = 0.35f;     // RPM filter: 0.35 old + 0.65 new
constexpr uint32_t STIR_MOTION_MS = 500;     // pulse age that still counts as mixing
constexpr uint32_t STIR_STALL_MS = 2000;     // no pulses while driven -> stall fault
constexpr float STIR_RPM_MIN = 500.0f;       // protocol/brief range
constexpr float STIR_RPM_MAX = 1500.0f;
constexpr float STIR_RPM_DEFAULT = 800.0f;   // inside the wet-log range (300-800 RPM)
constexpr int STIR_MIN_RUN_PWM = 32;         // PWM floor while running
// Feedforward from the wet log: 300 RPM -> 51.5 PWM, 800 RPM -> 101.5 PWM.
constexpr float STIR_FF_INTERCEPT = 21.5f;
constexpr float STIR_FF_SLOPE = 0.100f;      // PWM per RPM
constexpr float STIR_KP = 0.035f;            // PWM per RPM of error
constexpr float STIR_KI = 0.12f;             // PWM per (RPM * second)
constexpr float STIR_MAX_INTEGRAL_PWM = 120.0f; // anti-windup clamp
constexpr char DEVICE_ID[] = "group31-nano";
constexpr uint32_t TELEMETRY_MS = 1000;
constexpr size_t MAX_COMMAND_BYTES = 512;
constexpr size_t MAX_FRAME_BYTES = 2048;
constexpr size_t COMMAND_HISTORY = 16;
static_assert(HEAT_TARGET_MAX_C < HEAT_CUTOFF_C, "Every heating target must sit below the cutoff");
static_assert(PH_MIX_MS > PH_FILTER_MS, "The dosing filter must not see readings taken while a pump ran");
static_assert(PH_FILTER_MS >= PH_SAMPLE_MS && PH_READS >= 3, "pH filter needs several samples");
static_assert(HEAT_DEFAULT_C >= HEAT_TARGET_MIN_C && HEAT_DEFAULT_C <= HEAT_TARGET_MAX_C, "Default heating target out of range");
}
inline bool timeReached(uint32_t now, uint32_t deadline) {
  return static_cast<int32_t>(now - deadline) >= 0;
}
