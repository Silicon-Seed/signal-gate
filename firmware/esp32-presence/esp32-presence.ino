/*
 * 宠物活动检测节点：ESP32-C3（通用 ESP32 也可）+ PIR 人体红外模块（HC-SR501 等）
 *
 * 功能：
 *   - 连接 2.4GHz WiFi，轮询 PIR 数字输出（默认高电平触发）
 *   - 检测到一次移动（高电平持续 CONFIRM_MS 确认）后，POST /ingest 到本地桥接：
 *       {"device":"cat-presence","type":"motion","value":1,"unit":""}
 *   - 去抖：DEBOUNCE_SECONDS（默认 30 秒）内不重复上报；上电 WARMUP_SECONDS 秒内忽略触发
 *   - WiFi 断线自动重连；上报失败只打日志，不重试、不阻塞主循环
 *
 * 依赖：无第三方库。只用 ESP32 Arduino 核心自带的 WiFi.h / WiFiClient.h。
 * 目标：arduino-esp32 2.0.x / 3.x（ESP32-C3 选 "ESP32C3 Dev Module"，打开 USB CDC On Boot）。
 *
 * 接线（默认引脚，可改下面常量）：
 *   HC-SR501 VCC -> 5V（模块需要 5V 供电，输出约 3.3V，可直接进 ESP32 GPIO）
 *   HC-SR501 GND -> GND
 *   HC-SR501 OUT -> GPIO3
 *
 * 关于 LD2410C 毫米波：
 *   本固件不做 UART 解析。可以把 LD2410C 的 OUT 引脚接到同一 PIR_PIN 当数字输入用
 *   （高电平视为检测到存在/移动）；在模块 App 里把检测阈值调高可减少误报，但雷达
 *   分不清人和猫，只适合做记录，不要当安全告警。需要距离/静止目标等细节时，用
 *   firmware/esphome/presence.yaml 里的 ld2410 组件。
 *
 * 注意：
 *   - PIR 上电有 30~60 秒预热时间，期间可能乱触发；固件默认预热 30 秒内不上报。
 *   - PIR 只对移动敏感，猫静止不动时可能漏报；LD2410C 对静止存在更敏感但分不清人猫。
 *   - 未在真实硬件上编译/实测；引脚、WiFi 和桥接地址请按实际修改。
 */

#include <WiFi.h>
#include <WiFiClient.h>

// ===== 用户配置（集中改这里）=====
static const char* WIFI_SSID = "你的2.4G WiFi名";
static const char* WIFI_PASS = "你的WiFi密码";
static const char* BRIDGE_HOST = "192.168.1.10";   // 运行 bridge/server.mjs 的电脑局域网 IP
static const uint16_t BRIDGE_PORT = 8787;
static const char* DEVICE_NAME = "cat-presence";
static const char* REPORT_TYPE = "motion";         // 也可改成 "presence"
static const int REPORT_VALUE = 1;

static const int PIR_PIN = 3;                      // HC-SR501 OUT / LD2410C OUT -> GPIO3
static const int PIR_ACTIVE_LEVEL = HIGH;          // 高电平触发；低电平模块改成 LOW
static const uint32_t DEBOUNCE_SECONDS = 30;       // 最短上报间隔：30 秒内不重复上报
static const uint32_t WARMUP_SECONDS = 30;         // 上电预热：期间忽略触发（PIR 建议 30~60）
static const uint32_t CONFIRM_MS = 200;            // 高电平持续多久才算一次有效触发
static const uint32_t WIFI_RETRY_MS = 10000;       // WiFi 断线重连尝试间隔

// ===== HTTP 参数（失败不阻塞：单次尝试 + 短超时，最坏约 2.7 秒）=====
static const uint32_t HTTP_CONNECT_TIMEOUT_MS = 1200;
static const uint32_t HTTP_READ_TIMEOUT_MS = 1500;

// ===== 运行状态 =====
uint32_t bootMs = 0;
uint32_t highSince = 0;            // 本次高电平开始时间，0 表示当前不是高电平
bool triggered = false;            // 本次高电平是否已处理过，避免一直高电平时重复上报
bool hasReported = false;          // 是否成功上报过（用于 30 秒去抖）
uint32_t lastReportMs = 0;
uint32_t lastWifiAttemptMs = 0;

bool postMotion(); // 前置声明

void connectWifi() {
  lastWifiAttemptMs = millis();
  Serial.printf("[WiFi] 连接 %s ...\n", WIFI_SSID);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

void ensureWifi(uint32_t now) {
  if (WiFi.status() == WL_CONNECTED) return;
  if (now - lastWifiAttemptMs >= WIFI_RETRY_MS) {
    Serial.println("[WiFi] 未连接，重试...");
    connectWifi();
  }
}

// 手写 HTTP POST（WiFiClient，不依赖 HTTPClient）；只尝试一次，失败返回 false
bool postMotion() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[HTTP] WiFi 未连接，跳过本次上报");
    return false;
  }

  char body[192];
  int blen = snprintf(body, sizeof(body),
                      "{\"device\":\"%s\",\"type\":\"%s\",\"value\":%d,\"unit\":\"\"}",
                      DEVICE_NAME, REPORT_TYPE, REPORT_VALUE);
  if (blen <= 0 || blen >= (int)sizeof(body)) {
    Serial.println("[HTTP] JSON 构造失败");
    return false;
  }

  WiFiClient client;
  if (!client.connect(BRIDGE_HOST, BRIDGE_PORT, HTTP_CONNECT_TIMEOUT_MS)) {
    Serial.printf("[HTTP] 连接 %s:%u 失败（检查 IP/防火墙/HOST=0.0.0.0）\n",
                  BRIDGE_HOST, (unsigned int)BRIDGE_PORT);
    return false;
  }

  client.print("POST /ingest HTTP/1.1\r\n");
  client.print("Host: ");
  client.print(BRIDGE_HOST);
  client.print(":");
  client.print((unsigned int)BRIDGE_PORT);
  client.print("\r\n");
  client.print("Content-Type: application/json\r\n");
  client.print("Content-Length: ");
  client.print((unsigned long)blen);
  client.print("\r\n");
  client.print("Connection: close\r\n\r\n");
  client.write((const uint8_t*)body, (size_t)blen);

  // 手动超时读状态行，避免默认超时阻塞太久
  String statusLine;
  uint32_t deadline = millis() + HTTP_READ_TIMEOUT_MS;
  bool gotLine = false;
  while (millis() < deadline && !gotLine) {
    while (client.available()) {
      char c = (char)client.read();
      if (c == '\n') {
        gotLine = true;
        break;
      }
      if (c != '\r') statusLine += c;
    }
    if (!gotLine) delay(1);
  }
  client.stop();

  Serial.printf("[HTTP] /ingest -> %s\n",
                statusLine.length() ? statusLine.c_str() : "超时/无响应");
  return statusLine.indexOf(" 200") >= 0;
}

void setup() {
  Serial.begin(115200);
  pinMode(PIR_PIN, INPUT);
  bootMs = millis();
  lastWifiAttemptMs = bootMs;

  Serial.println();
  Serial.println("===== cat-presence 启动 =====");
  Serial.printf("[PIR] 引脚 GPIO%d，%s触发，预热 %lu 秒，最短上报间隔 %lu 秒\n",
                PIR_PIN, PIR_ACTIVE_LEVEL == HIGH ? "高电平" : "低电平",
                (unsigned long)WARMUP_SECONDS, (unsigned long)DEBOUNCE_SECONDS);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  connectWifi();
}

void loop() {
  uint32_t now = millis();
  ensureWifi(now);

  bool active = (digitalRead(PIR_PIN) == PIR_ACTIVE_LEVEL);
  if (!active) {
    highSince = 0;
    triggered = false;
  } else {
    if (highSince == 0) highSince = now;
    if (!triggered && now - highSince >= CONFIRM_MS) {
      triggered = true;

      if (now - bootMs < WARMUP_SECONDS * 1000UL) {
        Serial.println("[PIR] 预热中，忽略本次触发");
      } else if (hasReported && now - lastReportMs < DEBOUNCE_SECONDS * 1000UL) {
        Serial.printf("[PIR] %lu 秒内已上报过，跳过\n",
                      (unsigned long)((now - lastReportMs) / 1000UL));
      } else {
        Serial.println("[PIR] 检测到移动，上报中...");
        // 串口也发一份：没有 WiFi（模拟器、USB 直连）时，电脑从串口读
        Serial.printf("EVT {\"device\":\"%s\",\"type\":\"%s\",\"value\":%d,\"unit\":\"\"}\n",
                      DEVICE_NAME, REPORT_TYPE, REPORT_VALUE);
        hasReported = true;   // 串口已发出，去抖从这里算
        lastReportMs = now;
        if (postMotion()) {
          Serial.println("[上报] 成功");
        } else {
          Serial.println("[上报] 失败，不重试，等待下一次触发");
        }
      }
    }
  }

  delay(20);
}
