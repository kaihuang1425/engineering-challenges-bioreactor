// Pin Definitions (TTGO T-Display ESP32)
const int hallPin = 27;
const int motorPin = 26;

// --- Verified Sensor & Calibration Parameters ---
const unsigned long debounceUs = 200; // Filter <200us brush/PWM spikes
const float pulsesPerRevolution = 72.0;

// --- User Input Limits ---
const float minTargetRPM = 300.0;
const float maxTargetRPM = 1500.0;

// --- Timing & Safety Constants ---
const unsigned long controlIntervalMs = 200; // 5 Hz control loop
const int minRunPWM = 32;                    // Floor while RUNNING
const unsigned long stallTimeoutMs = 2000;   // Allow PI time to recover before declaring stall

// --- Calibrated Wet Feedforward + PI Parameters ---
// Derived from wet log: 300 RPM -> 51.5 PWM, 800 RPM -> 101.5 PWM
const float ffIntercept = 21.5;
const float ffSlope = 0.100;

float kp = 0.035;
float ki = 0.12;
const float maxIntegralPWM = 120.0; // Anti-windup clamp (in PWM units)

// --- State Machine ---
enum MotorState { IDLE, RUNNING, STALLED };
MotorState state = IDLE;

volatile unsigned long pulseCount = 0;
volatile unsigned long lastPulseUs = 0;

float targetRPM = 0.0;
float smoothRPM = 0.0;
float integralTerm = 0.0;
int currentPWM = 0;

unsigned long lastControlMs = 0;
unsigned long zeroPulseStartMs = 0;

void IRAM_ATTR countPulse() {
  unsigned long now = micros();
  if (now - lastPulseUs >= debounceUs) {
    pulseCount++;
    lastPulseUs = now;
  }
}

float computeFeedforward(float rpm) {
  if (rpm <= 0.0f) return 0.0f;
  return constrain(ffIntercept + ffSlope * rpm, (float)minRunPWM, 255.0f);
}

void startMotor(float newTargetRPM) {
  zeroPulseStartMs = 0;

  if (newTargetRPM <= 0.0f) {
    targetRPM = 0.0f;
    state = IDLE;
    integralTerm = 0.0f;
    currentPWM = 0;
    analogWrite(motorPin, 0);
    return;
  }

  bool wasStopped = (state != RUNNING);
  targetRPM = constrain(newTargetRPM, minTargetRPM, maxTargetRPM);
  state = RUNNING;

  if (wasStopped) {
    integralTerm = 0.0f;
    currentPWM = constrain((int)round(computeFeedforward(targetRPM)), minRunPWM, 255);
    analogWrite(motorPin, currentPWM);
  }
}

void handleSerial() {
  if (Serial.available() <= 0) return;

  String input = Serial.readStringUntil('\n');
  input.trim();
  if (input.length() == 0) return;

  char prefix = toupper(input.charAt(0));
  if (prefix == 'P') {
    kp = max(0.0f, input.substring(1).toFloat());
    Serial.print("# Updated Kp = ");
    Serial.println(kp, 4);
  } else if (prefix == 'I') {
    ki = max(0.0f, input.substring(1).toFloat());
    Serial.print("# Updated Ki = ");
    Serial.println(ki, 4);
  } else if (isDigit(prefix) || prefix == '-') {
    float rpmCmd = input.toFloat();
    if (rpmCmd == 0.0f) {
      startMotor(0.0f);
      Serial.println("# Motor stopped (Target RPM = 0.0)");
    } else if (rpmCmd < minTargetRPM || rpmCmd > maxTargetRPM) {
      Serial.println("# Out of range! Enter 300-1500 RPM (or 0 to stop).");
    } else {
      startMotor(rpmCmd);
      Serial.print("# Target RPM = ");
      Serial.println(targetRPM, 1);
    }
  }
}

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);

  pinMode(hallPin, INPUT_PULLUP);
  pinMode(motorPin, OUTPUT);
  analogWrite(motorPin, 0);

  attachInterrupt(digitalPinToInterrupt(hallPin), countPulse, RISING);
  lastControlMs = millis();

  Serial.println("# Stirrer Closed-Loop PI Ready (No Kick-Start).");
  Serial.println("# Commands: 300-1500 (RPM), 0 (stop), P<val>, I<val>");
}

void loop() {
  handleSerial();

  unsigned long now = millis();

  // Periodic speed measurement + PI update
  if (now - lastControlMs >= controlIntervalMs) {
    unsigned long elapsedMs = now - lastControlMs;
    float dt = elapsedMs / 1000.0f;
    lastControlMs = now;

    noInterrupts();
    unsigned long pulses = pulseCount;
    pulseCount = 0;
    interrupts();

    float rawHz = (pulses * 1000.0f) / elapsedMs;
    float rawRPM = (rawHz * 60.0f) / pulsesPerRevolution;

    if (pulses == 0) {
      smoothRPM = 0.0f;
    } else if (smoothRPM == 0.0f) {
      smoothRPM = rawRPM;
    } else {
      smoothRPM = 0.35f * smoothRPM + 0.65f * rawRPM;
    }

    if (state == RUNNING) {
      // Stall guard timer
      if (pulses == 0) {
        if (zeroPulseStartMs == 0) {
          zeroPulseStartMs = now;
        } else if (now - zeroPulseStartMs >= stallTimeoutMs) {
          state = STALLED;
          targetRPM = 0.0f;
          integralTerm = 0.0f;
          currentPWM = 0;
          analogWrite(motorPin, 0);
          Serial.println("# STALL FAULT: motor stopped. Send 300-1500 RPM to restart.");
        }
      } else {
        zeroPulseStartMs = 0;
      }

      // Run PI even if pulses == 0 so the controller actively ramps up from standstill
      if (state == RUNNING) {
        float error = targetRPM - smoothRPM;
        float ff = computeFeedforward(targetRPM);
        float pTerm = kp * error;

        float tentativeOut = ff + pTerm + integralTerm;
        bool saturatingHigh = (tentativeOut >= 255.0f && error > 0.0f);
        bool saturatingLow  = (tentativeOut <= (float)minRunPWM && error < 0.0f);
        if (!saturatingHigh && !saturatingLow) {
          integralTerm = constrain(integralTerm + (ki * error * dt),
                                   -maxIntegralPWM, maxIntegralPWM);
        }

        currentPWM = constrain((int)round(ff + pTerm + integralTerm), minRunPWM, 255);
        analogWrite(motorPin, currentPWM);
      }
    }

    // Serial Plotter compatible output
    Serial.print("Target:");
    Serial.print(targetRPM, 1);
    Serial.print(",RPM:");
    Serial.print(smoothRPM, 1);
    Serial.print(",PWM:");
    Serial.println(currentPWM);
  }
}