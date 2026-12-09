#pragma once
#include <Arduino.h>

// =============================================================================
//  PIN MAP: Arduino Nano ESP32 (Tools > Board > Arduino Nano ESP32,
//  Tools > Pin Numbering > By Arduino pin).
//
//  If you move a wire, change the matching line here and nowhere else.
//  The checks at the bottom stop the build with a plain message if two jobs
//  share a pin, a sensor isn't on an analog pin, or a job uses the UART pins.
//
//  The Nano ESP32 runs at 3.3 V. Nothing may put more than 3.3 V on any pin:
//  power the thermistor divider, Hall sensor and pH board signal from 3V3, not 5V.
// =============================================================================
namespace Config {
// Sensors
constexpr int THERMISTOR_PIN = A0;   // heating: middle of the 10k + thermistor divider
constexpr int PH_SENSOR_PIN = A1;    // pH board analog output (PO)
constexpr int STIR_SENSOR_PIN = D2;  // Hall speed sensor digital output (OUT)
// Outputs (PWM)
constexpr int HEATER_PIN = D9;       // heater MOSFET gate via 220R, 10k gate-to-GND pull-down
constexpr int STIR_MOTOR_PIN = D3;   // motor MOSFET gate (was D5 until 9 Dec), 10k gate-to-GND pull-down
constexpr int PH_ACID_PIN = D6;      // acid pump driver input
constexpr int PH_BASE_PIN = D8;      // base pump driver input
constexpr int FAULT_LED_PIN = D10;   // on while any subsystem has a fault
// D0 (RX) and D1 (TX) are the UART link to the gateway, a second Nano ESP32
// running firmware/gateway. The wires cross:
//   this D1/TX -> gateway D0/RX,  this D0/RX <- gateway D1/TX,  GND <-> GND.
}

// ----- build-time checks: you shouldn't need to edit below this line ----------
// Both boards are Nano ESP32s, so these checks cannot tell them apart: label the
// boards CONTROLLER and GATEWAY and check the label before every upload.
#if defined(ARDUINO) && !defined(ARDUINO_NANO_ESP32)
#error "This is the CONTROLLER sketch: choose Tools > Board > Arduino Nano ESP32."
#endif

namespace PinCheck {
constexpr int USED[] = {Config::THERMISTOR_PIN, Config::PH_SENSOR_PIN, Config::STIR_SENSOR_PIN,
                        Config::HEATER_PIN, Config::STIR_MOTOR_PIN, Config::PH_ACID_PIN,
                        Config::PH_BASE_PIN, Config::FAULT_LED_PIN};
constexpr int COUNT = sizeof(USED) / sizeof(USED[0]);
constexpr bool allDifferent(int i = 0, int j = 1) {
  return i >= COUNT - 1 ? true
       : j >= COUNT     ? allDifferent(i + 1, i + 2)
       : USED[i] != USED[j] && allDifferent(i, j + 1);
}
constexpr bool avoidsUart(int i = 0) {
  return i >= COUNT ? true : USED[i] != D0 && USED[i] != D1 && avoidsUart(i + 1);
}
static_assert(allDifferent(), "pins.h: two jobs share the same pin. Give each job its own pin.");
static_assert(avoidsUart(), "pins.h: D0 and D1 are the UART link to the gateway Nano. Move that job to another pin.");
#if defined(ARDUINO_NANO_ESP32)
constexpr bool analogPin(int p) {
  return p == A0 || p == A1 || p == A2 || p == A3 || p == A4 || p == A5 || p == A6 || p == A7;
}
static_assert(analogPin(Config::THERMISTOR_PIN), "pins.h: THERMISTOR_PIN must be one of A0..A7.");
static_assert(analogPin(Config::PH_SENSOR_PIN), "pins.h: PH_SENSOR_PIN must be one of A0..A7.");
#endif
}
