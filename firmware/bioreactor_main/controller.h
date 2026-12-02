#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include <esp_random.h>
#include <string.h>
#include "heat_control.h"
#include "stir_control.h"
#include "ph_control.h"

// Only the Nano decides whether a command was applied. UART carries JSON only.
// Queued, bounded writes prevent a disconnected USB host or slow UART from
// delaying pump-off/stall/sensor checks. At most 128 bytes are written per loop.
constexpr size_t ACK_BYTES = 768;
constexpr size_t ACK_SLOTS = 8;
struct TxState {
  char active[Config::MAX_FRAME_BYTES + 2] = {};
  size_t activeLength = 0, activePosition = 0;
  char telemetry[Config::MAX_FRAME_BYTES + 2] = {};
  size_t telemetryLength = 0;
  char acks[ACK_SLOTS][ACK_BYTES] = {};
  size_t ackLengths[ACK_SLOTS] = {};
  size_t ackHead = 0, ackCount = 0;
};
struct RxState {
  char data[Config::MAX_COMMAND_BYTES + 1] = {};
  size_t length = 0;
  bool discard = false;
  bool sawCR = false;
};
struct CachedCommand {
  bool used = false;
  char id[49] = {};
  char body[Config::MAX_COMMAND_BYTES + 1] = {};
  char ack[ACK_BYTES] = {};
  size_t ackLength = 0;
};
TxState usbTx, uartTx;
RxState usbRx, uartRx;
CachedCommand commandHistory[Config::COMMAND_HISTORY];
size_t nextHistory = 0;
char bootId[9] = {};
uint32_t telemetrySequence = 0, lastTelemetryAt = 0;

bool queueAck(TxState &tx, const char *bytes, size_t length) {
  if (tx.ackCount >= ACK_SLOTS || length >= ACK_BYTES) return false;
  size_t index = (tx.ackHead + tx.ackCount) % ACK_SLOTS;
  memcpy(tx.acks[index], bytes, length);
  tx.ackLengths[index] = length;
  ++tx.ackCount;
  return true;
}
template<class Port> void drainTx(Port &port, TxState &tx) {
  if (tx.activePosition >= tx.activeLength) {
    tx.activePosition = tx.activeLength = 0;
    if (tx.ackCount) {
      tx.activeLength = tx.ackLengths[tx.ackHead];
      memcpy(tx.active, tx.acks[tx.ackHead], tx.activeLength);
      tx.ackHead = (tx.ackHead + 1) % ACK_SLOTS; --tx.ackCount;
    } else if (tx.telemetryLength) {
      tx.activeLength = tx.telemetryLength;
      memcpy(tx.active, tx.telemetry, tx.activeLength);
      tx.telemetryLength = 0;
    }
  }
  if (!tx.activeLength) return;
  int available = port.availableForWrite();
  if (available <= 0) return;
  size_t count = tx.activeLength - tx.activePosition;
  if (count > 128) count = 128;
  if (count > static_cast<size_t>(available)) count = static_cast<size_t>(available);
  tx.activePosition += port.write(reinterpret_cast<const uint8_t *>(tx.active + tx.activePosition), count);
}
void addApplied(JsonObject applied) {
  applied["sp_temp"] = heatSetpoint;
  applied["sp_ph"] = phSetpoint;
  applied["sp_rpm"] = stirSetpoint;
  applied["motor"] = stirPwmOut / 255.0f; // Actual PI output duty.
}
void outcome(TxState &tx, const char *id, bool ok, const char *code,
             const char *message, uint32_t now, const char *cacheBody = nullptr) {
  JsonDocument reply;
  reply["v"] = 1; reply["type"] = "ack"; reply["source"] = "nano";
  reply["device_id"] = Config::DEVICE_ID; reply["boot_id"] = bootId;
  reply["id"] = id; reply["ok"] = ok; reply["code"] = code;
  reply["message"] = message; reply["uptime_ms"] = now;
  addApplied(reply["applied"].to<JsonObject>());
  char bytes[ACK_BYTES];
  if (measureJson(reply) + 1 >= sizeof(bytes)) return;
  size_t length = serializeJson(reply, bytes, sizeof(bytes)); bytes[length++] = '\n';
  if (!queueAck(tx, bytes, length)) return;
  if (cacheBody && id[0]) {
    CachedCommand &entry = commandHistory[nextHistory];
    entry.used = true;
    strlcpy(entry.id, id, sizeof(entry.id));
    strlcpy(entry.body, cacheBody, sizeof(entry.body));
    memcpy(entry.ack, bytes, length); entry.ackLength = length;
    nextHistory = (nextHistory + 1) % Config::COMMAND_HISTORY;
  }
}
bool validId(const char *id) {
  if (!id || !id[0] || strlen(id) > 48) return false;
  for (const char *p = id; *p; ++p)
    if (!((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
          (*p >= '0' && *p <= '9') || *p == '_' || *p == '-')) return false;
  return true;
}
bool printableString(JsonVariantConst value, size_t maximum) {
  if (!value.is<const char *>()) return false;
  JsonString string = value.as<JsonString>();
  if (string.size() > maximum || strlen(string.c_str()) != string.size()) return false;
  for (size_t i = 0; i < string.size(); ++i)
    if (static_cast<unsigned char>(string.c_str()[i]) < 32 ||
        static_cast<unsigned char>(string.c_str()[i]) > 126) return false;
  return true;
}
bool completeAsciiObject(const char *data, size_t length) {
  size_t first = 0;
  while (first < length && data[first] == ' ') ++first;
  if (first == length || data[first] != '{') return false;
  bool quoted = false, escaped = false;
  unsigned depth = 0;
  for (size_t i = 0; i < length; ++i) {
    unsigned char c = static_cast<unsigned char>(data[i]);
    if (c < 32 || c > 126) return false;
    if (i < first) continue;
    if (quoted) {
      if (escaped) escaped = false;
      else if (c == '\\') escaped = true;
      else if (c == '"') quoted = false;
      continue;
    }
    if (c == '"') { quoted = true; continue; }
    if (c == '{' || c == '[') ++depth;
    if (c == '}' || c == ']') {
      if (!depth) return false;
      --depth;
      if (!depth) {
        if (c != '}') return false;
        for (size_t j = i + 1; j < length; ++j) if (data[j] != ' ') return false;
        return true;
      }
    }
  }
  return false;
}
bool numeric(JsonVariantConst value, float low, float high, float &result) {
  if (value.is<bool>() || value.is<const char *>() || value.isNull() || !value.is<double>()) return false;
  double number = value.as<double>();
  if (!isfinite(number) || number < low || number > high) return false;
  result = static_cast<float>(number); return true;
}
bool keyIn(const char *key, const char *const *allowed, size_t count) {
  for (size_t i = 0; i < count; ++i) if (!strcmp(key, allowed[i])) return true;
  return false;
}
void idleTarget(bool heat, bool ph, bool stir, uint32_t now) {
  if (heat) heatIdle();
  if (ph) phIdle(now);
  if (stir) { stirIdle(now); phPumpsOff(now); }
}
void handleCommand(const char *line, size_t length, TxState &tx, bool usb, uint32_t now) {
  if (usb && !strcmp(line, "idle")) {
    idleTarget(true, true, true, now);
    outcome(tx, "usb-idle", true, "applied", "All outputs stopped locally", now);
    return;
  }
  if (!completeAsciiObject(line, length)) {
    outcome(tx, "", false, "invalid_frame", "Expected one complete printable-ASCII JSON object", now); return;
  }
  JsonDocument command;
  auto error = deserializeJson(command, line, length, DeserializationOption::NestingLimit(6));
  if (error || !command.is<JsonObject>()) {
    outcome(tx, "", false, "invalid_json", "Expected one JSON command object", now); return;
  }
  JsonObjectConst object = command.as<JsonObjectConst>();
  const char *id = object["id"].is<const char *>() ? object["id"].as<const char *>() : nullptr;
  if (!printableString(object["id"], 48) || !validId(id)) { outcome(tx, "", false, "invalid_id", "Command id must be 1..48 safe characters", now); return; }
  if (object["v"].is<bool>() || !object["v"].is<unsigned>() || object["v"].as<unsigned>() != 1 ||
      !printableString(object["type"], 7) || strcmp(object["type"].as<const char *>(), "command")) {
    outcome(tx, id, false, "invalid_envelope", "Expected v=1 and type=command", now); return;
  }
  if (!printableString(object["boot_id"], 8) || strcmp(object["boot_id"].as<const char *>(), bootId)) {
    outcome(tx, id, false, "wrong_boot", "Use the boot_id from fresh telemetry", now); return;
  }
  // Boot is checked first. The bounded history returns the original result and
  // original uptime, even after expiry, without repeating any actuator change.
  for (const auto &entry : commandHistory) if (entry.used && !strcmp(entry.id, id)) {
    if (!strcmp(entry.body, line)) queueAck(tx, entry.ack, entry.ackLength);
    else outcome(tx, id, false, "id_reused", "Command id was already used for another body", now);
    return;
  }
  if (object["expires_uptime_ms"].is<bool>() || !object["expires_uptime_ms"].is<uint32_t>()) {
    outcome(tx, id, false, "invalid_expiry", "Expiry must be an unsigned 32-bit integer", now); return;
  }
  int32_t remaining = static_cast<int32_t>(object["expires_uptime_ms"].as<uint32_t>() - now);
  if (remaining <= 0 || remaining > 10000) {
    outcome(tx, id, false, "expired", "Command deadline is expired or more than 10 seconds ahead", now); return;
  }
  auto reject = [&](const char *code, const char *message) { outcome(tx, id, false, code, message, now, line); };
  const char *const envelopeKeys[] = {"v", "type", "id", "boot_id", "expires_uptime_ms", "action", "target", "values"};
  for (JsonPairConst pair : object) if (strlen(pair.key().c_str()) != pair.key().size() ||
      !keyIn(pair.key().c_str(), envelopeKeys, 8)) {
    reject("unknown_field", "Unknown command envelope field"); return;
  }
  if (!printableString(object["action"], 20)) { reject("invalid_action", "Action must be a supported string"); return; }
  const char *action = object["action"].as<const char *>();
  bool hasTarget = !object["target"].isUnbound(), hasValues = !object["values"].isUnbound();
  if (!strcmp(action, "setpoints")) {
    if (hasTarget || !object["values"].is<JsonObjectConst>()) { reject("invalid_values", "Setpoints needs values and no target"); return; }
    JsonObjectConst values = object["values"].as<JsonObjectConst>();
    if (!values.size() || values.size() > 3) { reject("invalid_values", "Setpoints requires 1..3 values"); return; }
    float nextTemp = heatSetpoint, nextPh = phSetpoint, nextRpm = stirSetpoint;
    for (JsonPairConst pair : values) {
      const char *key = pair.key().c_str();
      if (strlen(key) != pair.key().size()) { reject("unknown_field", "Invalid setpoint field name"); return; }
      if (!strcmp(key, "temp")) {
        if (!numeric(pair.value(), Config::HEAT_TARGET_MIN_C, Config::HEAT_TARGET_MAX_C, nextTemp)) {
          reject("invalid_value", "Temperature target must be numeric 25..32.5 C"); return;
        }
      } else if (!strcmp(key, "ph")) {
        if (!numeric(pair.value(), 3, 7, nextPh)) { reject("invalid_value", "pH target must be numeric 3..7"); return; }
      } else if (!strcmp(key, "rpm")) {
        if (!numeric(pair.value(), Config::STIR_RPM_MIN, Config::STIR_RPM_MAX, nextRpm)) {
          reject("invalid_value", "RPM target must be numeric 500..1500"); return;
        }
      } else { reject("unknown_field", "Unknown setpoint field"); return; }
    }
    // Atomic after every value has passed.
    heatSetpoint = nextTemp; phSetpoint = nextPh; stirSetTarget(nextRpm);
  } else if (!strcmp(action, "stir_pwm")) {
    reject("unsupported_mode", "Stirring uses RPM PI control; send an rpm setpoint"); return;
  } else if (!strcmp(action, "start") || !strcmp(action, "idle") || !strcmp(action, "reset_faults")) {
    if (hasValues || (hasTarget && !printableString(object["target"], 5))) {
      reject("invalid_target", "This action takes a target and no values"); return;
    }
    const char *target = hasTarget ? object["target"].as<const char *>() : "all";
    bool heat = !strcmp(target, "all") || !strcmp(target, "heat");
    bool ph = !strcmp(target, "all") || !strcmp(target, "ph");
    bool stir = !strcmp(target, "all") || !strcmp(target, "stir");
    if (!heat && !ph && !stir) { reject("invalid_target", "Target must be all, heat, ph or stir"); return; }
    if (!strcmp(action, "idle")) idleTarget(heat, ph, stir, now);
    else if (!strcmp(action, "start")) {
      if ((heat && !Config::HEAT_COMMISSIONED) || (ph && !Config::PH_COMMISSIONED) ||
          (stir && !Config::STIR_COMMISSIONED)) { reject("not_commissioned", "Requested subsystem wiring/calibration is not confirmed"); return; }
      if ((heat && heatFaults) || (ph && phFaults) || (stir && stirFaults)) {
        reject("fault_latched", "Stop, resolve the cause and reset faults before starting"); return;
      }
      if ((heat && !heatCanStart()) || (ph && !phCanStart()) || (stir && !stirCanStart())) {
        reject("invalid_sensor", "Requested subsystem does not have valid inputs or available budget"); return;
      }
      if (stir) stirStart(now);
      if (heat) heatStart();
      if (ph) phStart(now);
    } else {
      if ((heat && !heatCanReset()) || (ph && !phCanReset()) || (stir && !stirCanReset())) {
        reject("reset_blocked", "Subsystem must be idle and its underlying fault condition cleared"); return;
      }
      if (heat) heatResetFaults();
      if (ph) phResetFaults();
      if (stir) stirResetFaults();
    }
  } else { reject("invalid_action", "Supported actions: setpoints, start, idle, reset_faults"); return; }
  outcome(tx, id, true, "applied", "Command applied by Nano", now, line);
}
template<class Port> void readCommands(Port &port, RxState &rx, TxState &tx, bool usb) {
  unsigned budget = 256;
  while (budget-- && port.available() && tx.ackCount < ACK_SLOTS) {
    int raw = port.read(); if (raw < 0) break;
    unsigned char c = static_cast<unsigned char>(raw);
    if (c == '\n') {
      if (rx.discard) outcome(tx, "", false, "invalid_frame", "Discarded oversized or non-ASCII command frame", static_cast<uint32_t>(millis()));
      else if (rx.length) {
        rx.data[rx.length] = '\0';
        handleCommand(rx.data, rx.length, tx, usb, static_cast<uint32_t>(millis()));
      }
      rx.length = 0; rx.discard = false; rx.sawCR = false;
    } else if (rx.sawCR) {
      // CR is accepted only immediately before LF, never inside a command.
      rx.discard = true; rx.length = 0; rx.sawCR = false;
    } else if (c == '\r') {
      rx.sawCR = true;
    } else if (!rx.discard) {
      if (c > 126 || c < 32 || rx.length >= Config::MAX_COMMAND_BYTES) {
        rx.discard = true; rx.length = 0;
      } else rx.data[rx.length++] = static_cast<char>(c);
    }
  }
}
void stageTelemetry(TxState &tx, const JsonDocument &doc) {
  if (measureJson(doc) > Config::MAX_FRAME_BYTES) return;
  tx.telemetryLength = serializeJson(doc, tx.telemetry, sizeof(tx.telemetry));
  tx.telemetry[tx.telemetryLength++] = '\n';
}
void emitTelemetry(uint32_t now) {
  JsonDocument doc;
  doc["v"] = 1; doc["type"] = "telemetry"; doc["device_id"] = Config::DEVICE_ID;
  doc["boot_id"] = bootId; doc["seq"] = telemetrySequence++; doc["uptime_ms"] = now;
  if (heatValid && isfinite(heatC)) doc["temp"] = heatC; else doc["temp"] = nullptr;
  if (phValid && isfinite(phValue)) doc["ph"] = phValue; else doc["ph"] = nullptr;
  if (stirValid && isfinite(stirRpm)) doc["rpm"] = stirRpm; else doc["rpm"] = nullptr;
  JsonObject valid = doc["valid"].to<JsonObject>();
  valid["temp"] = heatValid && isfinite(heatC); valid["ph"] = phValid && isfinite(phValue);
  valid["rpm"] = stirValid && isfinite(stirRpm);
  doc["sp_temp"] = heatSetpoint; doc["sp_ph"] = phSetpoint; doc["sp_rpm"] = stirSetpoint;
  doc["heater"] = heatDuty; doc["motor"] = stirPwmOut / 255.0f;
  doc["acid"] = phAcidOn ? 1 : 0; doc["base"] = phBaseOn ? 1 : 0;
  doc["acid_ms"] = phAcidElapsed(now); doc["base_ms"] = phBaseElapsed(now);
  JsonObject run = doc["run"].to<JsonObject>();
  run["heat"] = heatRun; run["ph"] = phRun; run["stir"] = stirRun;
  doc["mixing"] = stirMixing(now); doc["stir_mode"] = "pi"; doc["simulation"] = false;
  JsonObject configured = doc["configured"].to<JsonObject>();
  configured["heat"] = Config::HEAT_COMMISSIONED;
  configured["ph"] = Config::PH_COMMISSIONED; configured["stir"] = Config::STIR_COMMISSIONED;
  JsonObject faults = doc["faults"].to<JsonObject>();
  JsonArray heating = faults["heating"].to<JsonArray>();
  if (heatFaults & HEAT_SENSOR_INVALID) heating.add("sensor_invalid");
  if (heatFaults & HEAT_OVER_TEMP) heating.add("over_temperature");
  JsonArray ph = faults["ph"].to<JsonArray>();
  if (phFaults & PH_SENSOR_INVALID) ph.add("sensor_invalid");
  if (phFaults & PH_DOSE_LIMIT) ph.add("dose_limit");
  JsonArray stirring = faults["stirring"].to<JsonArray>();
  if (stirFaults & STIR_STALLED) stirring.add("stall");
  faults["system"].to<JsonArray>();
  JsonObject diagnostics = doc["diagnostics"].to<JsonObject>();
  if (isfinite(heatRawC)) diagnostics["raw_temp"] = heatRawC; else diagnostics["raw_temp"] = nullptr;
  // Raw sensor signals for the dashboard's Calibrate page.
  if (isfinite(heatMV)) diagnostics["temp_mv"] = heatMV; else diagnostics["temp_mv"] = nullptr;
  if (isfinite(heatOhm)) diagnostics["temp_ohm"] = heatOhm; else diagnostics["temp_ohm"] = nullptr;
  if (isfinite(phMV)) diagnostics["ph_mv"] = phMV; else diagnostics["ph_mv"] = nullptr;
  diagnostics["stir_integral_pwm"] = stirIntegral;
  stageTelemetry(uartTx, doc);
  if (Serial) stageTelemetry(usbTx, doc);
}
void controllerSetup() {
  // Outputs are made safe before any communication is initialised.
  phBegin(); stirBegin(); heatBegin();
  pinMode(Config::FAULT_LED_PIN, OUTPUT); digitalWrite(Config::FAULT_LED_PIN, LOW);
  snprintf(bootId, sizeof(bootId), "%08lx", static_cast<unsigned long>(esp_random()));
  Serial.begin(115200);
  Serial0.setRxBufferSize(2048);
  Serial0.begin(115200, SERIAL_8N1, D0, D1);
}
void controllerLoop() {
  uint32_t now = static_cast<uint32_t>(millis());
  stirUpdate(now); heatUpdate(now); phUpdate(now, stirMixing(now));
  digitalWrite(Config::FAULT_LED_PIN, (heatFaults || phFaults || stirFaults) ? HIGH : LOW);
  readCommands(Serial0, uartRx, uartTx, false);
  if (Serial) readCommands(Serial, usbRx, usbTx, true);
  now = static_cast<uint32_t>(millis());
  // Revisit the pump cutoff after parsing, before any output processing.
  phUpdate(now, stirMixing(now));
  if (now - lastTelemetryAt >= Config::TELEMETRY_MS) {
    lastTelemetryAt = now; emitTelemetry(now);
  }
  drainTx(Serial0, uartTx);
  if (Serial) drainTx(Serial, usbTx);
  else { usbTx.activeLength = usbTx.activePosition = usbTx.telemetryLength = 0; usbTx.ackCount = 0; }
  yield();
}
