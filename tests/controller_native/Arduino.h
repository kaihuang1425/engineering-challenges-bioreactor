#pragma once
// Host-only test doubles. This directory is never part of the Arduino sketch.
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <deque>
#include <string>
constexpr int A0=14, A1=15, D0=0, D1=1, D2=2, D3=3, D5=5, D6=6, D8=8, D9=9, D10=10;
constexpr int OUTPUT=1, INPUT_PULLUP=2, RISING=3, LOW=0, HIGH=1, ADC_11db=3, SERIAL_8N1=0;
#define IRAM_ATTR
inline uint32_t testMillis=0, testMicros=0;
inline std::array<uint32_t, 64> adcMv{};
inline std::array<int, 64> pins{};
inline unsigned long millis() { return testMillis; }
inline unsigned long micros() { return testMicros; }
inline void pinMode(int,int) {}
inline void analogSetPinAttenuation(int,int) {}
// Optional disturbance: every adcSpikeEvery-th read returns adcSpikeMv instead (motor-PWM-like).
inline unsigned adcSpikeEvery=0, adcReadCount=0;
inline uint32_t adcSpikeMv=0;
inline uint32_t analogReadMilliVolts(int pin) {
  ++adcReadCount;
  if(adcSpikeEvery && adcReadCount%adcSpikeEvery==0) return adcSpikeMv;
  return adcMv.at(pin);
}
inline void delayMicroseconds(unsigned) {}
inline void digitalWrite(int pin,int value) { pins.at(pin)=value; }
inline void analogWrite(int pin,int value) { pins.at(pin)=value; }
inline int digitalPinToInterrupt(int pin) { return pin; }
inline void attachInterrupt(int,void(*)(),int) {}
inline void noInterrupts() {}
inline void interrupts() {}
inline void yield() {}
template<typename T> T constrain(T value,T minimum,T maximum) { return std::min(std::max(value,minimum),maximum); }
inline size_t strlcpy(char *dest,const char *src,size_t cap) {
  size_t n=std::strlen(src); if(cap) { size_t copy=std::min(n,cap-1); std::memcpy(dest,src,copy); dest[copy]=0; } return n;
}
struct TestPort {
  std::deque<uint8_t> rx;
  std::string sent;
  int writable=64;
  bool connected=true;
  template<class... Args> void begin(Args...) {}
  void setRxBufferSize(size_t) {}
  explicit operator bool() const { return connected; }
  int available() const { return static_cast<int>(rx.size()); }
  int availableForWrite() const { return writable; }
  int read() { if(rx.empty()) return -1; int c=rx.front(); rx.pop_front(); return c; }
  size_t write(const uint8_t *data,size_t length) { sent.append(reinterpret_cast<const char*>(data),length); return length; }
  void feed(const std::string &text) { for(unsigned char c:text) rx.push_back(c); }
};
inline TestPort Serial, Serial0;
