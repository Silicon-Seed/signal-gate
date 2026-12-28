#pragma once
#include <cstddef>
#include "Arduino.h"
struct WiFiClient {
  bool connect(const char*, uint16_t, uint32_t) { return false; }
  template <class T> void print(T) {}
  void write(const uint8_t*, size_t) {}
  int available() { return 0; }
  int read() { return -1; }
  void stop() {}
};
