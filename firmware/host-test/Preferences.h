// 替身：什么都不保存，读出来就是默认值。
#pragma once
struct Preferences {
  void begin(const char*, bool) {}
  long getLong(const char*, long fallback) { return fallback; }
  float getFloat(const char*, float fallback) { return fallback; }
  void putLong(const char*, long) {}
  void putFloat(const char*, float) {}
  void clear() {}
};
