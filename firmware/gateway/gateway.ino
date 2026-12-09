/*
 * Group 31: UART <-> MQTT gateway on a second Arduino Nano ESP32.
 * Board: Arduino Nano ESP32 (Pin Numbering: By Arduino pin), Espressif Arduino core 3.x.
 * Libraries: ArduinoJson 7, PubSubClient 2.8.
 * Protocol: ../../docs/PROTOCOL.md. The Nano owns every physical control loop.
 * Controller D1/TX -> gateway D0/RX; controller D0/RX <- gateway D1/TX; shared GND, 3.3 V logic.
 * Serial0 is the D0/D1 UART, as on the controller; Serial is USB, for messages to a person.
 * Reconnect attempts are bounded but synchronous, NOT wholly non-blocking.
 */
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include "gateway_config.h"
#include "gateway_protocol.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif
#ifndef WIFI_CONFIGURED
#define WIFI_CONFIGURED 1
#endif
#ifndef WIFI_USE_ENTERPRISE
#define WIFI_USE_ENTERPRISE 1
#endif
#ifndef WIFI_CA_CERT
#define WIFI_CA_CERT nullptr
#endif
#ifndef WIFI_SERVER_NAME
#define WIFI_SERVER_NAME nullptr
#endif
#if WIFI_USE_ENTERPRISE
#include <esp_eap_client.h>
#endif

HardwareSerial &nano = Serial0;
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);
char nanoLine[GATEWAY_MAX_FRAME + 1];
size_t nanoLength = 0;
bool droppingFrame = false;
bool sawCarriageReturn = false;
char gatewayClientId[48];
char lastNanoBoot[9] = "";
bool bufferReady = false;
bool wifiReported = false;
bool mqttAttempted = false;
uint32_t lastWiFiAttempt = 0;
uint32_t lastMQTTAttempt = 0;
uint32_t badFrames = 0;
uint32_t droppedPublishes = 0;

// PubSubClient reuses its receive buffer during publish(), so decoded command
// strings must be owned by the JsonDocument before publishing a rejection.
void rejectCommand(const JsonDocument &command, const char *code,
                   const char *message) {
  JsonDocument reply;
  reply["v"] = 1;
  reply["type"] = "ack";
  reply["source"] = "gateway";
  reply["device_id"] = CONTROLLER_DEVICE_ID;
  const char *id = command["id"].is<const char *>() ? command["id"].as<const char *>() : "";
  const char *boot = command["boot_id"].is<const char *>() ? command["boot_id"].as<const char *>() : "";
  reply["id"] = GatewayProtocol::printableString(command["id"], 48) &&
      GatewayProtocol::validId(id, false) ? id : "";
  reply["boot_id"] = GatewayProtocol::printableString(command["boot_id"], 8) &&
      GatewayProtocol::validBoot(boot) ? boot : lastNanoBoot;
  reply["ok"] = false;
  reply["code"] = code;
  reply["message"] = message;
  char output[512];
  if (measureJson(reply) >= sizeof(output)) return;
  const size_t length = serializeJson(reply, output, sizeof(output));
  if (!mqtt.publish(TOPIC_ACK, reinterpret_cast<const uint8_t *>(output), length, false)) ++droppedPublishes;
}

void onMqttMessage(char *topic, byte *payload, unsigned int length) {
  const bool setpointsTopic = strcmp(topic, TOPIC_SETPOINTS) == 0;
  const bool controlTopic = strcmp(topic, TOPIC_COMMAND) == 0;
  if (!setpointsTopic && !controlTopic) return;
  JsonDocument command;
  if (length == 0 || length > GATEWAY_MAX_COMMAND ||
      !GatewayProtocol::isCompleteAsciiObject(payload, length)) {
    rejectCommand(command, "invalid_frame", "Command must be one JSON object of at most 512 bytes");
    return;
  }
  // Const input makes ArduinoJson own strings, safe across nested publish().
  const auto error = deserializeJson(command, static_cast<const uint8_t *>(payload), length,
      DeserializationOption::NestingLimit(6));
  if (error) {
    rejectCommand(command, "invalid_json", "Command JSON could not be parsed");
    return;
  }
  const GatewayProtocol::Result result = GatewayProtocol::validateCommand(
      command.as<JsonVariantConst>(), setpointsTopic);
  if (!result.ok) {
    rejectCommand(command, result.code, result.message);
    return;
  }
  // Forward unchanged. The Nano checks freshness, duplicate IDs, commissioning,
  // current operating mode and physical interlocks before applying anything.
  const size_t written = nano.write(payload, length);
  const size_t ended = nano.write('\n');
  if (written != length || ended != 1)
    rejectCommand(command, "uart_write_failed", "Command could not be fully written to the Nano");
  // No successful gateway ACK: only a Nano ACK confirms application.
}

void processNanoFrame() {
  if (!GatewayProtocol::isCompleteAsciiObject(
          reinterpret_cast<const uint8_t *>(nanoLine), nanoLength)) { ++badFrames; return; }
  JsonDocument packet;
  const auto error = deserializeJson(packet, static_cast<const char *>(nanoLine), nanoLength,
      DeserializationOption::NestingLimit(8));
  if (error) { ++badFrames; return; }
  const char *type = packet["type"] | "";
  const char *topic = nullptr;
  if (strcmp(type, "telemetry") == 0 &&
      GatewayProtocol::validTelemetry(packet.as<JsonVariantConst>(), CONTROLLER_DEVICE_ID)) {
    topic = TOPIC_TELEMETRY;
    strncpy(lastNanoBoot, packet["boot_id"].as<const char *>(), sizeof(lastNanoBoot));
    lastNanoBoot[8] = '\0';
  } else if (strcmp(type, "ack") == 0 &&
             GatewayProtocol::validNanoAck(packet.as<JsonVariantConst>(), CONTROLLER_DEVICE_ID)) {
    topic = TOPIC_ACK;
  } else { ++badFrames; return; }
  if (mqtt.connected() && !mqtt.publish(topic,
      reinterpret_cast<const uint8_t *>(nanoLine), nanoLength, false)) ++droppedPublishes;
  // No offline queue: replaying old samples would hide a link failure.
}

void readNano() {
  size_t budget = GATEWAY_UART_RX_BUFFER; // Bounded work even with a broken sender.
  while (nano.available() && budget-- > 0) {
    const int raw = nano.read();
    if (raw < 0) break;
    const char c = static_cast<char>(raw);
    if (c == '\n') {
      if (!droppingFrame && nanoLength > 0) {
        nanoLine[nanoLength] = '\0';
        processNanoFrame();
      } else if (droppingFrame) ++badFrames;
      nanoLength = 0;
      droppingFrame = false;
      sawCarriageReturn = false;
      continue;
    }
    if (droppingFrame) continue;
    if (c == '\r' && !sawCarriageReturn) {
      sawCarriageReturn = true; // Allowed only immediately before LF.
      continue;
    }
    if (sawCarriageReturn || raw < 32 || raw > 126 || nanoLength >= GATEWAY_MAX_FRAME) {
      droppingFrame = true;
      continue;
    }
    nanoLine[nanoLength++] = c;
  }
}

void startWiFi() {
  lastWiFiAttempt = millis();
  wifiReported = false;
  WiFi.mode(WIFI_STA);
#if WIFI_USE_ENTERPRISE
  const char *serverName = WIFI_SERVER_NAME;
  if (serverName && serverName[0] != '\0') {
    const esp_err_t result = esp_eap_client_set_domain_name(serverName);
    if (result != ESP_OK) {
      Serial.printf("EAP server-name configuration failed (%d); Wi-Fi attempt cancelled\n", result);
      return;
    }
  }
  WiFi.begin(WIFI_SSID, WPA2_AUTH_PEAP, WIFI_IDENTITY, WIFI_USERNAME, WIFI_PASSWORD, WIFI_CA_CERT);
#else
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
#endif
  Serial.println("Wi-Fi connection requested");
}

void connectMqtt() {
  mqttAttempted = true;
  lastMQTTAttempt = millis();
  if (!mqtt.connect(gatewayClientId, TOPIC_STATUS, 0, true, STATUS_OFFLINE)) {
    Serial.printf("MQTT connection failed (%d)\n", mqtt.state());
    return;
  }
  if (!mqtt.subscribe(TOPIC_SETPOINTS, 1) || !mqtt.subscribe(TOPIC_COMMAND, 1)) {
    mqtt.publish(TOPIC_STATUS, STATUS_OFFLINE, true);
    mqtt.disconnect();
    Serial.println("MQTT subscription request failed");
    return;
  }
  if (!mqtt.publish(TOPIC_STATUS, STATUS_ONLINE, true)) {
    mqtt.disconnect();
    Serial.println("MQTT availability publish failed");
    return;
  }
  Serial.println("MQTT connected; awaiting Nano telemetry");
}

void setup() {
  Serial.begin(115200);
  const uint64_t mac = ESP.getEfuseMac();
  snprintf(gatewayClientId, sizeof(gatewayClientId), "group31-gateway-%04x%08x",
           static_cast<unsigned int>((mac >> 32) & 0xFFFF),
           static_cast<unsigned int>(mac & 0xFFFFFFFF));
  nano.setRxBufferSize(GATEWAY_UART_RX_BUFFER);
  nano.begin(115200, SERIAL_8N1, NANO_RX_PIN, NANO_TX_PIN);
  wifiClient.setConnectionTimeout(1000); // TCP attempt; DNS can add latency.
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setKeepAlive(15);
  mqtt.setSocketTimeout(1);
  bufferReady = mqtt.setBufferSize(GATEWAY_MQTT_BUFFER);
  if (!bufferReady) Serial.println("MQTT buffer allocation failed; networking disabled");
#if WIFI_CONFIGURED
  if (bufferReady) startWiFi();
#else
  Serial.println("Copy secrets.example.h to secrets.h and configure Wi-Fi first");
#endif
}

void loop() {
  readNano(); // Always drain UART, including while Wi-Fi/MQTT are unavailable.
  if (!bufferReady) return;
#if !WIFI_CONFIGURED
  return;
#endif
  const uint32_t now = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (mqtt.connected()) mqtt.disconnect();
    if (static_cast<uint32_t>(now - lastWiFiAttempt) >= 10000) {
      WiFi.disconnect();
      startWiFi();
    }
    return;
  }
  if (!wifiReported) { wifiReported = true; Serial.println("Wi-Fi connected"); }
  if (!mqtt.connected()) {
    if (!mqttAttempted || static_cast<uint32_t>(now - lastMQTTAttempt) >= 5000) connectMqtt();
    readNano();
    return;
  }
  mqtt.loop();
  readNano();
  static uint32_t lastDiagnostics = 0;
  if (static_cast<uint32_t>(now - lastDiagnostics) >= 10000) {
    lastDiagnostics = now;
    if (badFrames || droppedPublishes)
      Serial.printf("Rejected UART frames: %lu; failed publishes: %lu\n",
                    static_cast<unsigned long>(badFrames), static_cast<unsigned long>(droppedPublishes));
  }
}
