#pragma once
#include <stddef.h>
#include <stdint.h>
// This is the Wi-Fi/MQTT RELAY sketch for the second Arduino Nano ESP32, the gateway
// (Tools > Board > Arduino Nano ESP32, Pin Numbering > By Arduino pin).
// Both boards are Nano ESP32s, so the build cannot tell them apart: label them
// CONTROLLER and GATEWAY and check the label before every upload.
#if defined(ARDUINO) && !defined(ARDUINO_NANO_ESP32)
#error "This is the GATEWAY sketch: choose Tools > Board > Arduino Nano ESP32."
#endif
// Keep this root identical to the PC configuration.
#ifndef MQTT_TOPIC_ROOT
#define MQTT_TOPIC_ROOT "group31/bioreactor"
#endif
#ifndef CONTROLLER_DEVICE_ID
#define CONTROLLER_DEVICE_ID "group31-nano"
#endif
constexpr const char *MQTT_HOST = "engf0001.cs.ucl.ac.uk";
constexpr uint16_t MQTT_PORT = 1883;
constexpr const char *TOPIC_TELEMETRY = MQTT_TOPIC_ROOT "/telemetry";
constexpr const char *TOPIC_SETPOINTS = MQTT_TOPIC_ROOT "/setpoints/set";
constexpr const char *TOPIC_COMMAND = MQTT_TOPIC_ROOT "/command";
constexpr const char *TOPIC_ACK = MQTT_TOPIC_ROOT "/ack";
constexpr const char *TOPIC_STATUS = MQTT_TOPIC_ROOT "/status";
constexpr const char *STATUS_ONLINE = "{\"v\":1,\"type\":\"status\",\"source\":\"gateway\",\"online\":true}";
constexpr const char *STATUS_OFFLINE = "{\"v\":1,\"type\":\"status\",\"source\":\"gateway\",\"online\":false}";
// UART link to the controller Nano. The wires cross:
//   controller D1/TX -> gateway D0/RX,  controller D0/RX <- gateway D1/TX,  GND <-> GND.
constexpr int NANO_RX_PIN = D0;
constexpr int NANO_TX_PIN = D1;
constexpr size_t GATEWAY_MAX_FRAME = 2048;
constexpr size_t GATEWAY_MAX_COMMAND = 512;
constexpr size_t GATEWAY_UART_RX_BUFFER = 8192;
constexpr uint16_t GATEWAY_MQTT_BUFFER = 4096;
