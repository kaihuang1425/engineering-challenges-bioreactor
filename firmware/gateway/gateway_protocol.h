#pragma once
#include <ArduinoJson.h>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <initializer_list>

// Pure validation, separated from Wi-Fi/serial for host-side protocol tests.
namespace GatewayProtocol {
struct Result { bool ok; const char *code; const char *message; };
inline Result success() { return {true, "ok", ""}; }
inline Result failure(const char *code, const char *message) { return {false, code, message}; }
inline bool validId(const char *s, bool allowEmpty = false) {
  if (!s) return false;
  const size_t n = std::strlen(s);
  if (n > 48 || (!allowEmpty && n == 0)) return false;
  for (size_t i = 0; i < n; ++i) {
    const char c = s[i];
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
          (c >= '0' && c <= '9') || c == '_' || c == '-')) return false;
  }
  return true;
}
inline bool validBoot(const char *s) {
  if (!s || std::strlen(s) != 8) return false;
  for (size_t i = 0; i < 8; ++i) {
    const char c = s[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
          (c >= 'A' && c <= 'F'))) return false;
  }
  return true;
}
inline bool printableString(JsonVariantConst value, size_t maximum) {
  if (!value.is<const char *>()) return false;
  const JsonString str = value.as<JsonString>();
  if (str.size() > maximum) return false;
  for (size_t i = 0; i < str.size(); ++i)
    if (str.c_str()[i] < 32 || str.c_str()[i] > 126) return false;
  return true;
}
inline bool number(JsonVariantConst value) {
  return !value.is<bool>() && value.is<double>() && std::isfinite(value.as<double>());
}
inline bool numberIn(JsonVariantConst value, double low, double high) {
  return number(value) && value.as<double>() >= low && value.as<double>() <= high;
}
inline bool uint32(JsonVariantConst value) { return !value.is<bool>() && value.is<uint32_t>(); }
inline bool sameString(JsonVariantConst value, const char *expected) {
  return value.is<const char *>() && value.as<JsonString>().size() == std::strlen(expected) &&
      std::strcmp(value.as<const char *>(), expected) == 0;
}
inline bool versioned(JsonVariantConst value, const char *type) {
  return value.is<JsonObjectConst>() && uint32(value["v"]) && value["v"].as<uint32_t>() == 1 &&
      sameString(value["type"], type);
}
// Require exactly one printable-ASCII object, not a valid JSON prefix followed
// by another object or garbage. The JSON parser checks the internal grammar.
inline bool isCompleteAsciiObject(const uint8_t *data, size_t length) {
  if (!data || length == 0) return false;
  size_t first = 0;
  while (first < length && data[first] == ' ') ++first;
  if (first == length || data[first] != '{') return false;
  bool quoted = false, escaped = false;
  unsigned int depth = 0;
  for (size_t i = 0; i < length; ++i) {
    const uint8_t c = data[i];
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
      if (depth == 0) return false;
      --depth;
      if (depth == 0) {
        if (c != '}') return false;
        for (size_t j = i + 1; j < length; ++j) if (data[j] != ' ') return false;
        return true;
      }
    }
  }
  return false;
}
inline Result validateCommand(JsonVariantConst packet, bool setpointsTopic) {
  if (!versioned(packet, "command"))
    return failure("bad_envelope", "Expected protocol v1 command object");
  const JsonObjectConst object = packet.as<JsonObjectConst>();
  for (JsonPairConst item : object) {
    const char *k = item.key().c_str();
    if (std::strlen(k) != item.key().size()) return failure("unknown_field", "Invalid field name");
    if (std::strcmp(k, "v") && std::strcmp(k, "type") && std::strcmp(k, "id") &&
        std::strcmp(k, "boot_id") && std::strcmp(k, "expires_uptime_ms") &&
        std::strcmp(k, "action") && std::strcmp(k, "target") && std::strcmp(k, "values"))
      return failure("unknown_field", "Unknown command envelope field");
  }
  if (!printableString(packet["id"], 48) || !validId(packet["id"].as<const char *>()) ||
      !printableString(packet["boot_id"], 8) || !validBoot(packet["boot_id"].as<const char *>()) ||
      !uint32(packet["expires_uptime_ms"]))
    return failure("bad_identity", "Command requires id, boot_id and unsigned deadline");
  if (!printableString(packet["action"], 20)) return failure("bad_action", "Command action is invalid");
  const char *action = packet["action"].as<const char *>();
  if ((std::strcmp(action, "setpoints") == 0) != setpointsTopic)
    return failure("wrong_topic", "Command action does not match MQTT topic");
  if (std::strcmp(action, "setpoints") == 0 || std::strcmp(action, "stir_pwm") == 0) {
    if (!packet["values"].is<JsonObjectConst>() || !object["target"].isUnbound())
      return failure("bad_values", "Setpoint and PWM commands require values and no target");
    const JsonObjectConst values = packet["values"].as<JsonObjectConst>();
    if (std::strcmp(action, "stir_pwm") == 0) {
      if (values.size() != 1 || !numberIn(values["motor"], 0, 1))
        return failure("bad_values", "Motor duty must be a number from 0 to 1");
    } else {
      if (values.size() < 1 || values.size() > 3) return failure("bad_values", "Provide one to three setpoints");
      for (JsonPairConst item : values) {
        const char *k = item.key().c_str();
    if (std::strlen(k) != item.key().size()) return failure("unknown_field", "Invalid field name");
        // Transport sanity range only. The Nano enforces the real limit (25..32.5 C, config.h),
        // so this board needn't be reflashed when that limit changes.
        if (std::strcmp(k, "temp") == 0 && numberIn(item.value(), 25, 35)) continue;
        if (std::strcmp(k, "ph") == 0 && numberIn(item.value(), 3, 7)) continue;
        if (std::strcmp(k, "rpm") == 0 && numberIn(item.value(), 500, 1500)) continue;
        return failure("bad_values", "Unknown setpoint or value outside agreed range");
      }
    }
    return success();
  }
  if (std::strcmp(action, "start") && std::strcmp(action, "idle") && std::strcmp(action, "reset_faults"))
    return failure("bad_action", "Command action is not permitted");
  if (!object["values"].isUnbound()) return failure("bad_values", "This action does not accept values");
  if (!object["target"].isUnbound() && !sameString(packet["target"], "all") &&
      !sameString(packet["target"], "heat") && !sameString(packet["target"], "ph") &&
      !sameString(packet["target"], "stir"))
    return failure("bad_target", "Target must be all, heat, ph or stir");
  return success();
}
inline bool threeBooleans(JsonVariantConst packet, const char *a, const char *b, const char *c) {
  return packet.is<JsonObjectConst>() && packet.size() == 3 &&
      packet[a].is<bool>() && packet[b].is<bool>() && packet[c].is<bool>();
}
inline bool faultArray(JsonVariantConst value) {
  if (!value.is<JsonArrayConst>()) return false;
  for (JsonVariantConst code : value.as<JsonArrayConst>())
    if (!printableString(code, 64) || code.as<JsonString>().size() == 0) return false;
  return true;
}
inline bool identity(JsonVariantConst value, const char *device) {
  return sameString(value["device_id"], device) && printableString(value["boot_id"], 8) &&
      validBoot(value["boot_id"].as<const char *>()) && uint32(value["uptime_ms"]);
}
inline bool validTelemetry(JsonVariantConst packet, const char *device) {
  if (!versioned(packet, "telemetry") || !identity(packet, device) || !uint32(packet["seq"])) return false;
  if (!threeBooleans(packet["valid"], "temp", "ph", "rpm")) return false;
  for (const char *key : {"temp", "ph", "rpm"}) {
    if (packet.as<JsonObjectConst>()[key].isUnbound()) return false;
    if (packet["valid"][key].as<bool>()) { if (!number(packet[key])) return false; }
    else if (!packet[key].isNull()) return false;
  }
  if (!numberIn(packet["sp_temp"], 25, 35) || !numberIn(packet["sp_ph"], 3, 7)) return false;
  if (sameString(packet["stir_mode"], "pi")) {
    if (!numberIn(packet["sp_rpm"], 500, 1500)) return false;
  } else if (sameString(packet["stir_mode"], "pwm")) {
    if (packet.as<JsonObjectConst>()["sp_rpm"].isUnbound() || !packet["sp_rpm"].isNull()) return false;
  } else return false;
  if (!numberIn(packet["heater"], 0, 1) || !numberIn(packet["motor"], 0, 1)) return false;
  for (const char *key : {"acid", "base"})
    if (!uint32(packet[key]) || packet[key].as<uint32_t>() > 1) return false;
  for (const char *key : {"acid_ms", "base_ms"})
    if (!uint32(packet[key])) return false;
  if (!threeBooleans(packet["run"], "heat", "ph", "stir") ||
      !threeBooleans(packet["configured"], "heat", "ph", "stir") ||
      !packet["mixing"].is<bool>() || !packet["simulation"].is<bool>() ||
      !packet["faults"].is<JsonObjectConst>() || packet["faults"].size() != 4) return false;
  for (const char *key : {"heating", "ph", "stirring", "system"})
    if (!faultArray(packet["faults"][key])) return false;
  return true;
}
inline bool validNanoAck(JsonVariantConst packet, const char *device) {
  if (!versioned(packet, "ack") || !identity(packet, device) || !sameString(packet["source"], "nano") ||
      !printableString(packet["id"], 48) || !validId(packet["id"].as<const char *>(), true) ||
      !packet["ok"].is<bool>() || !printableString(packet["code"], 64) ||
      !printableString(packet["message"], 192) || !packet["applied"].is<JsonObjectConst>()) return false;
  const JsonObjectConst applied = packet["applied"].as<JsonObjectConst>();
  return numberIn(applied["sp_temp"], 25, 35) && numberIn(applied["sp_ph"], 3, 7) &&
      !applied["sp_rpm"].isUnbound() && (applied["sp_rpm"].isNull() || numberIn(applied["sp_rpm"], 500, 1500)) &&
      numberIn(applied["motor"], 0, 1);
}
} // namespace GatewayProtocol
