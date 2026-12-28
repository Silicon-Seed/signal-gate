// 替身：永远连不上 WiFi，模拟“只插 USB 线”的情况。
#pragma once
#include "Arduino.h"
#define WL_CONNECTED 3
#define WIFI_STA 1
struct WiFiStub {
  void disconnect() {}
  void begin(const char*, const char*) {}
  int status() { return 0; }
  void mode(int) {}
  void setAutoReconnect(bool) {}
};
extern WiFiStub WiFi;
