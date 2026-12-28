// 电脑上编译固件用的替身：只实现固件用到的那几个函数。时间是假的，由 delay() 推进。
#pragma once
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <string>

#define HIGH 1
#define LOW 0
#define INPUT 0

extern uint32_t fakeNow;
extern int (*fakePin)(uint32_t now);

inline uint32_t millis() { return fakeNow; }
inline void delay(uint32_t ms) { fakeNow += ms; }
inline void pinMode(int, int) {}
inline int digitalRead(int) { return fakePin(fakeNow); }

class String {
  std::string s;
 public:
  String& operator+=(char c) { s += c; return *this; }
  unsigned int length() const { return s.size(); }
  const char* c_str() const { return s.c_str(); }
  int indexOf(const char* needle) const { auto p = s.find(needle); return p == std::string::npos ? -1 : (int)p; }
};

struct SerialStub {
  void begin(long) {}
  void println(const char* t = "") { std::printf("%s\n", t); }
  void printf(const char* format, ...) {
    va_list args;
    va_start(args, format);
    std::vprintf(format, args);
    va_end(args);
  }
};
extern SerialStub Serial;
