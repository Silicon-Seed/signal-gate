// 用替身跑 esp32-scale 固件本身，HX711 按它的时序模拟（默认系数 1.0 时，原始值 = 克数）。
// 秤上依次：4200 g（10–20 秒）→ 4500 g（20–30 秒）→ 空 → 4500 g（45–55 秒）→ 只放 1.5 秒的 3000 g（60 秒）。
#include "../esp32-scale/esp32-scale.ino"

uint32_t fakeNow = 0;
SerialStub Serial;
WiFiStub WiFi;

static int pulses = 0;
static uint32_t lastRead = 0, sample = 0;

static uint32_t grams(uint32_t now) {
  if (now >= 10000 && now < 20000) return 4200;
  if (now >= 20000 && now < 30000) return 4500;
  if (now >= 45000 && now < 55000) return 4500;
  if (now >= 60000 && now < 61500) return 3000;
  return 0;
}
static int data(uint32_t now) {
  if (pulses == 0) return now - lastRead >= 100 ? LOW : HIGH;
  return pulses <= 24 ? (sample >> (24 - pulses)) & 1 : HIGH;
}
static void clockPin(int, int level) {
  if (level == HIGH) {
    if (pulses == 0) sample = grams(fakeNow);
    pulses++;
  } else if (pulses == 25) {
    pulses = 0;
    lastRead = fakeNow;
  }
}
int (*fakePin)(uint32_t) = data;

int main() {
  fakeWrite = clockPin;
  setup();
  while (fakeNow < 70000) loop();
}
