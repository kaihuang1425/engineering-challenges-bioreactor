// Arduino Nano ESP32; Pin Numbering: By Arduino pin. Requires ArduinoJson 7.
// All commissioning flags are false in config.h until bench checks are complete.
#include "controller.h"
void setup() { controllerSetup(); }
void loop() { controllerLoop(); }
