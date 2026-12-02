#include <iostream>
#include <stdexcept>
#include <string>
#include "controller.h"
#include "gateway_protocol.h"

// Exercise the actual controller serializer and gateway validators. Only the
// GPIO/clock/serial layer is doubled; Python drives the other end of the wire.
void telemetry(uint32_t now) {
  emitTelemetry(now);
  JsonDocument packet;
  if (deserializeJson(packet, uartTx.telemetry, uartTx.telemetryLength) ||
      !GatewayProtocol::validTelemetry(packet.as<JsonVariantConst>(), Config::DEVICE_ID))
    throw std::runtime_error("Gateway rejected actual Nano telemetry");
  std::cout.write(uartTx.telemetry, uartTx.telemetryLength);
  std::cout.flush();
}

int main() {
  try {
    adcMv[Config::THERMISTOR_PIN] = 1750;
    adcMv[Config::PH_SENSOR_PIN] = 1853;
    controllerSetup();
    testMillis = 1000;
    heatUpdate(testMillis);
    phUpdate(testMillis, false);
    stirUpdate(testMillis);
    telemetry(testMillis);

    std::string command;
    if (!std::getline(std::cin, command)) return 1;
    JsonDocument request;
    if (!GatewayProtocol::isCompleteAsciiObject(
            reinterpret_cast<const uint8_t *>(command.data()), command.size()) ||
        deserializeJson(request, command) ||
        !GatewayProtocol::validateCommand(request.as<JsonVariantConst>(), true).ok)
      throw std::runtime_error("Gateway rejected Python command");
    handleCommand(command.c_str(), command.size(), uartTx, false, testMillis);
    if (uartTx.ackCount != 1) throw std::runtime_error("Missing Nano ACK");
    JsonDocument ack;
    if (deserializeJson(ack, uartTx.acks[0], uartTx.ackLengths[0]) ||
        !GatewayProtocol::validNanoAck(ack.as<JsonVariantConst>(), Config::DEVICE_ID))
      throw std::runtime_error("Gateway rejected Nano ACK");
    std::cout.write(uartTx.acks[0], uartTx.ackLengths[0]);
    std::cout.flush();
    telemetry(2000);
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
