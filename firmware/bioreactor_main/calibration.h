#pragma once

// =============================================================================
//  SENSOR CALIBRATION: every number that turns a raw sensor signal into a
//  reading lives in this file.
//
//  Easiest way to recalibrate: run the dashboard, open Settings (gear icon) >
//  Calibrate sensors, hold a reference next to the sensor, and press
//  "Add point". The page shows the lines to paste here. Then upload this
//  sketch to the Nano ESP32 again. Keep the names; change only the numbers.
// =============================================================================
namespace Config {

// ----- Temperature (heating): thermistor in a divider on THERMISTOR_PIN ------
// Source: heating team's Nano ESP32 PI controller (7 Dec 2026).
// Wiring that these numbers assume:  3V3 -- 10k fixed -- A0 -- thermistor -- GND,
// with 100 nF from A0 to GND to steady the reading.
// Quick check: hold the probe in your hand. The dashboard's "sensor voltage"
// should FALL as it warms. If it rises, the divider is the other way round:
// set THERMISTOR_TO_GND = false (that means 3V3 -- thermistor -- A0 -- 10k -- GND).
// To calibrate: put the probe and a reference thermometer side by side in
// stirred water. One point corrects the offset; two or more points at least
// 3 C apart refit R0 and BETA.
constexpr bool THERMISTOR_TO_GND = true;
constexpr float DIVIDER_SUPPLY_MV = 3300.0f;  // measure the 3V3 pin with a multimeter
constexpr float R_SERIES = 10000.0f;          // the fixed resistor, in ohms
constexpr float R0 = 9796.0f;                 // thermistor ohms at T0
constexpr float BETA = 3788.0f;
constexpr float T0_K = 298.15f;               // 25 C
// Correction added to the beta-model reading: OFFSET_LOW_C below BLEND_START_C,
// OFFSET_HIGH_C above BLEND_END_C, sliding linearly in between.
constexpr float OFFSET_LOW_C = -0.5f;
constexpr float OFFSET_HIGH_C = -0.75f;
constexpr float BLEND_START_C = 27.5f;
constexpr float BLEND_END_C = 29.5f;
// Readings outside this voltage window mean an open or shorted probe.
constexpr float ADC_VALID_MIN_MV = 50.0f;
constexpr float ADC_VALID_MAX_MV = 3000.0f;

// ----- pH: probe board voltage at three buffer solutions --------------------
// To calibrate: rinse the probe, put it in pH 4, 7 and 10 buffers in turn, and
// note the dashboard's "probe voltage" once it stops drifting (about a minute).
// The current numbers were measured on an Uno at 5 V. Measure again on the
// Nano ESP32 at 3.3 V before setting PH_COMMISSIONED.
constexpr float PH_MV4 = 1600.0f;
constexpr float PH_MV7 = 1930.0f;
constexpr float PH_MV10 = 2238.0f;
// Probe-board voltages outside this window are treated as no reading.
constexpr float PH_MV_MIN = 150.0f;
constexpr float PH_MV_MAX = 3000.0f;

// ----- Stirring speed: IR sensor pulses per shaft revolution ----------------
// To calibrate: run the stirrer at a steady speed, measure the real RPM with a
// tachometer (or count turns of a marked shaft for 30 s and multiply by 2),
// and compare with the dashboard. new PPR = PPR x dashboard RPM / real RPM.
// Team test value; 70 vs 72 PPR and the gearbox position are unconfirmed.
constexpr float STIR_PPR = 72.0f;

}
