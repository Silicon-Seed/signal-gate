// 电脑上编译固件用的替身：只实现固件用到的那几个函数。时间是假的，由 delay() 推进。
#pragma once
#include <cmath>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>

#define HIGH 1
#define LOW 0
#define INPUT 0
#define OUTPUT 1
#define INPUT_PULLUP 2

extern uint32_t fakeNow;
extern int (*fakePin)(uint32_t now);

inline uint32_t millis() { return fakeNow; }
inline void delay(uint32_t ms) { fakeNow += ms; }
inline void pinMode(int, int) {}
inline int digitalRead(int) { return fakePin(fakeNow); }
inline void (*fakeWrite)(int pin, int level) = nullptr;
inline void digitalWrite(int pin, int level) { if (fakeWrite) fakeWrite(pin, level); }
inline void delayMicroseconds(uint32_t) {}
using std::fabsf;
using std::lroundf;

class String {
  std::string s;
 public:
  String() = default;
  String(const char* t) : s(t) {}
  char charAt(unsigned int i) const { return i < s.size() ? s[i] : 0; }
  String substring(unsigned int from) const { return from < s.size() ? String(s.substr(from).c_str()) : String(); }
  void trim() {
    auto a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    s = a == std::string::npos ? "" : s.substr(a, b - a + 1);
  }
  float toFloat() const { return std::strtof(s.c_str(), nullptr); }
  String& operator+=(char c) { s += c; return *this; }
  unsigned int length() const { return s.size(); }
  const char* c_str() const { return s.c_str(); }
  int indexOf(const char* needle) const { auto p = s.find(needle); return p == std::string::npos ? -1 : (int)p; }
};

struct SerialStub {
  void begin(long) {}
  int available() { return 0; }
  int read() { return -1; }
  void println(const char* t = "") { std::printf("%s\n", t); }
  void printf(const char* format, ...) {
    va_list args;
    va_start(args, format);
    std::vprintf(format, args);
    va_end(args);
  }
};
extern SerialStub Serial;
