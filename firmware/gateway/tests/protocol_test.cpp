// Compile from repo root with ArduinoJson's src directory on the include path.
#include "../gateway_protocol.h"
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>

int checks = 0;
void expect(bool condition, const char *name) {
  ++checks;
  if (!condition) { std::cerr << "FAIL: " << name << '\n'; std::exit(1); }
}
JsonDocument parse(const std::string &text) {
  JsonDocument d;
  const auto error = deserializeJson(d, text);
  if (error) { std::cerr << "Fixture JSON failed\n"; std::exit(1); }
  return d;
}
std::string file(const char *path) {
  std::ifstream input(path);
  if (!input) { std::cerr << "Missing fixture " << path << '\n'; std::exit(1); }
  return {std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
}
JsonDocument command() {
  return parse(R"({"v":1,"type":"command","id":"test-123","boot_id":"1234abcd","expires_uptime_ms":63000,"action":"setpoints","values":{"temp":33.5}})");
}
bool valid(const JsonDocument &d, bool setpoint = true) {
  return GatewayProtocol::validateCommand(d.as<JsonVariantConst>(), setpoint).ok;
}
int main() {
  using namespace GatewayProtocol;
  auto d = command();
  expect(valid(d), "valid command");
  expect(!valid(d, false), "setpoints cannot use command topic");
  d["values"]["ph"] = 5.0;
  d["values"]["rpm"] = 1000;
  expect(valid(d), "all three setpoints accepted atomically");
  d["values"]["ph"] = 9;
  expect(!valid(d), "one invalid setpoint rejects whole command");
  d = command(); d["values"]["temp"] = "33.5";
  expect(!valid(d), "numeric string rejected");
  d = command(); d["values"]["temp"] = true;
  expect(!valid(d), "boolean rejected");
  d = command(); d["values"]["temp"] = nullptr;
  expect(!valid(d), "null rejected");
  d = command(); d["values"]["other"] = 1;
  expect(!valid(d), "unknown setpoint rejected");
  d = command(); d["target"] = "all";
  expect(!valid(d), "setpoints target rejected");
  d = command(); d["extra"] = 1;
  expect(!valid(d), "unknown envelope field rejected");
  d = command(); d["id"] = "bad id";
  expect(!valid(d), "invalid command id rejected");
  d = command(); d["boot_id"] = "xyz";
  expect(!valid(d), "invalid boot rejected");
  d = command(); d["expires_uptime_ms"] = 5.5;
  expect(!valid(d), "fractional deadline rejected");
  d = command(); d["expires_uptime_ms"] = 4294967296ULL;
  expect(!valid(d), "overflow deadline rejected");
  d = command(); d["expires_uptime_ms"] = true;
  expect(!valid(d), "boolean deadline rejected");
  d = command(); d["action"] = "start"; d.remove("values");
  expect(valid(d, false), "start defaults target to all");
  expect(!valid(d, true), "start cannot use setpoints topic");
  d["target"] = nullptr;
  expect(!valid(d, false), "explicit null target rejected");
  d = command(); d["action"] = "stir_pwm"; d["values"].clear(); d["values"]["motor"] = 0.3;
  expect(valid(d, false), "valid open-loop duty");
  d["values"]["motor"] = 1.01;
  expect(!valid(d, false), "excessive motor duty rejected");
  d = parse(file("protocol/command.example.json"));
  expect(valid(d, std::string(d["action"].as<const char *>()) == "setpoints"), "shared command fixture");

  const auto frame = [](const std::string &s) { return isCompleteAsciiObject(reinterpret_cast<const uint8_t *>(s.data()), s.size()); };
  expect(frame(R"({"x":"}[]\\\"","y":[1,2]})"), "quoted braces and escapes");
  expect(!frame("{}{}"), "multiple JSON objects rejected");
  expect(!frame("{}garbage"), "trailing garbage rejected");
  expect(!frame("{\n}"), "embedded newline rejected");
  expect(!frame(std::string("{}\0", 3)), "embedded NUL rejected");
  expect(!frame("[]"), "nonobject root rejected");
  expect(!frame("{\"x\":1"), "incomplete frame rejected");

  auto t = parse(file("protocol/telemetry.example.json"));
  expect(validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "shared telemetry fixture");
  t["temp"] = nullptr; t["valid"]["temp"] = false;
  expect(validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "invalid reading carries explicit null");
  t["temp"] = 0;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "invalid reading cannot fabricate zero");
  t = parse(file("protocol/telemetry.example.json")); t.remove("sp_rpm");
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "explicit null setpoint cannot be omitted");
  t = parse(file("protocol/telemetry.example.json")); t["heater"] = 60;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "effort fractions enforced");
  t = parse(file("protocol/telemetry.example.json")); t["acid"] = true;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "pump snapshots are numeric 0 or 1");
  t = parse(file("protocol/telemetry.example.json")); t["acid"] = 1.0;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "pump snapshot floats rejected");
  t = parse(file("protocol/telemetry.example.json")); t["acid_ms"] = 4294967296ULL;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "pump counter overflow rejected");
  t = parse(file("protocol/telemetry.example.json")); t["run"]["extra"] = true;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "nested run keys exact");
  t = parse(file("protocol/telemetry.example.json")); t["faults"].remove("system");
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "missing fault channel rejected");
  t = parse(file("protocol/telemetry.example.json")); t["seq"] = 1.1;
  expect(!validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "fractional sequence rejected");
  t = parse(file("protocol/telemetry.example.json")); t["debug_extra"] = 123;
  expect(validTelemetry(t.as<JsonVariantConst>(), "group31-nano"), "extra diagnostic fields allowed");

  auto a = parse(R"({"v":1,"type":"ack","source":"nano","device_id":"group31-nano","boot_id":"1234abcd","uptime_ms":1000,"id":"test-123","ok":true,"code":"applied","message":"Targets updated","applied":{"sp_temp":33.5,"sp_ph":5,"sp_rpm":null,"motor":0}})");
  expect(validNanoAck(a.as<JsonVariantConst>(), "group31-nano"), "Nano ack accepted");
  a["source"] = "gateway";
  expect(!validNanoAck(a.as<JsonVariantConst>(), "group31-nano"), "gateway ack cannot masquerade as Nano reply");
  std::cout << checks << " gateway protocol checks passed\n";
}
