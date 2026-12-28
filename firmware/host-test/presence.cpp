// 用替身跑 esp32-presence 固件本身：人体感应在第 10 秒（预热中）、40 秒、50 秒（去抖期内）、80 秒各触发一次。
#include "../esp32-presence/esp32-presence.ino"

uint32_t fakeNow = 0;
SerialStub Serial;
WiFiStub WiFi;

static int pin(uint32_t now) {
  for (uint32_t start : {10000u, 40000u, 50000u, 80000u}) {
    if (now >= start && now < start + 1000) return HIGH;
  }
  return LOW;
}
int (*fakePin)(uint32_t) = pin;

int main() {
  setup();
  while (fakeNow < 90000) loop();
}
