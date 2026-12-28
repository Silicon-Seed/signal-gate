/*
 * 宠物食盆 / 体重秤节点：ESP32-C3（通用 ESP32 也可）+ HX711 + 称重传感器
 *
 * 功能：
 *   - 连接 2.4GHz WiFi，非阻塞轮询 HX711 原始读数
 *   - 原始值滑动平均 -> 换算 kg -> 重量滑动平均
 *   - 重量超过 MIN_REPORT_KG 且稳定 3 秒、与上次上报差值 >= REPORT_DELTA_KG 时
 *     POST /ingest 到本地桥接：{"device":"cat-scale","type":"weight","value":x,"unit":"kg"}
 *   - 猫离开（重量低于阈值）后复位，下一次称重会重新上报
 *   - 串口命令（115200，换行结尾）：
 *       t        空秤去皮
 *       c [克]   放已知重量后校准（不带数字默认 500g），系数保存到 NVS
 *       s        立即上报当前重量
 *       r        清空 NVS 校准/去皮，恢复代码顶部常量
 *       h        帮助
 *
 * 依赖：无第三方库。只用 ESP32 Arduino 核心自带的 WiFi.h / WiFiClient.h / Preferences.h。
 * 目标：arduino-esp32 2.0.x / 3.x（ESP32-C3 选 "ESP32C3 Dev Module"）。
 *
 * 接线（默认引脚，可改下面常量）：
 *   HX711 VCC -> 3.3V
 *   HX711 GND -> GND
 *   HX711 DT/DOUT -> GPIO4
 *   HX711 SCK/CLK -> GPIO5
 *   称重传感器：红 E+、黑 E-、白 A-、绿 A+（颜色以卖家资料为准）
 *
 * 校准流程：
 *   1) 秤上不放东西，串口发 t 去皮
 *   2) 放上已知重量（例如 500g 砝码 / 500ml 水），等 1~2 秒读数稳定，串口发 c 500
 *   3) 串口会打印 CALIBRATION_FACTOR，并自动存入 NVS；也可抄到下面常量作备份
 *   4) 用另一个已知重量复称验证
 *
 * 温漂说明：本示例忽略温度漂移，不做温度补偿。HX711 + 应变片会随温度缓慢漂移，
 * 建议每次上电空秤发一次 t，或长期使用定期重新去皮；需要更高精度再加 NTC/温漂校准。
 *
 * 注意：未在真实硬件上编译/实测；引脚、WiFi 和桥接地址请按实际修改。
 */

#include <WiFi.h>
#include <WiFiClient.h>
#include <Preferences.h>

// ===== 用户配置（集中改这里）=====
static const char* WIFI_SSID = "你的2.4G WiFi名";
static const char* WIFI_PASS = "你的WiFi密码";
static const char* BRIDGE_HOST = "192.168.1.10";   // 运行 bridge/server.mjs 的电脑局域网 IP
static const uint16_t BRIDGE_PORT = 8787;
static const char* DEVICE_NAME = "cat-scale";
// 桥接对 type=="weight" 且 value 为数字时会按日期覆盖写入体重曲线（同一天只留一条）。
// 如果这个秤称的是食盆/余粮而不是猫体重，建议把这里改成 "feeding"，只进事件列表，避免覆盖当天体重。
static const char* REPORT_TYPE = "weight";
// 校准系数 = 原始读数差 / 克。首次可填 1.0，用串口 c 校准后自动保存到 NVS 并优先使用 NVS。
static const float CALIBRATION_FACTOR = 1.0f;

static const int HX711_DT_PIN = 4;   // HX711 DOUT/DT
static const int HX711_SCK_PIN = 5;  // HX711 SCK/CLK

// ===== 采样 / 上报参数（按需微调）=====
static const int RAW_WINDOW = 8;                 // 原始读数滑动窗口（10Hz 模块约 0.8s）
static const int WEIGHT_WINDOW = 5;              // 换算后重量滑动窗口
static const float MIN_REPORT_KG = 0.05f;        // 低于 50g 视为空秤
static const float STABLE_TOLERANCE_KG = 0.015f; // 相邻重量波动容差
static const uint32_t STABLE_TIME_MS = 3000;     // 稳定 3 秒后上报
static const float REPORT_DELTA_KG = 0.02f;      // 与上次上报的最小差值
static const uint32_t REPORT_RETRY_MS = 5000;    // 上报失败后的重试间隔
static const float CALIBRATION_WEIGHT_G = 500.0f; // 串口 c 不带参数时的默认校准重量

// ===== HTTP 参数 =====
static const uint32_t HTTP_CONNECT_TIMEOUT_MS = 1200;
static const uint32_t HTTP_READ_TIMEOUT_MS = 1500;
static const int HTTP_MAX_ATTEMPTS = 2;          // 每次上报最多尝试 2 次（最坏阻塞约 5 秒）

// ===== 运行状态 =====
Preferences prefs;
long tareRaw = 0;                        // 去皮偏移（原始读数）
float calibrationFactor = CALIBRATION_FACTOR;

long rawBuf[RAW_WINDOW];
int rawIdx = 0;
int rawCount = 0;
float rawAvg = 0;

float weightBuf[WEIGHT_WINDOW];
int weightIdx = 0;
int weightCount = 0;
float filteredKg = 0;

float candidateKg = 0;                   // 稳定判定候选值
uint32_t stableSince = 0;                // 开始稳定的 millis()
float lastReportedKg = -1;               // 上次成功上报的重量，-1 表示空秤复位
float lastSerialKg = -1;                 // 上次从串口发出的重量（和 WiFi 上报成败无关）
uint32_t lastAttemptMs = 0;
uint32_t lastDebugMs = 0;

String cmdLine;

bool postWeight(float kg); // 前置声明，processSample 里会调用

// ===== HX711 时序（自己实现，零外部库）=====
// 读 24 位原始值：等待 DOUT 变低（转换完成），24 个时钟脉冲移出数据，
// 第 25 个脉冲把下一次转换设为 A 通道 128 倍增益。
bool hx711ReadRaw(long &out) {
  uint32_t start = millis();
  while (digitalRead(HX711_DT_PIN) == HIGH) {
    if (millis() - start > 200) return false; // 超时：HX711 未就绪或未接好
    delay(1);
  }

  uint32_t raw = 0;
  for (uint8_t i = 0; i < 24; i++) {
    digitalWrite(HX711_SCK_PIN, HIGH);
    delayMicroseconds(1);
    raw = (raw << 1) | (digitalRead(HX711_DT_PIN) ? 1UL : 0UL);
    digitalWrite(HX711_SCK_PIN, LOW);
    delayMicroseconds(1);
  }

  // 第 25 个脉冲：下一次仍选 A 通道，增益 128
  digitalWrite(HX711_SCK_PIN, HIGH);
  delayMicroseconds(1);
  digitalWrite(HX711_SCK_PIN, LOW);
  delayMicroseconds(1);

  if (raw & 0x800000UL) raw |= 0xFF000000UL; // 24 位补码符号扩展
  out = (long)(int32_t)raw;
  return true;
}

// ===== 滤波 / 稳定判定 =====
void resetWeightFilter() {
  weightIdx = 0;
  weightCount = 0;
  filteredKg = 0;
  candidateKg = 0;
  stableSince = 0;
  lastReportedKg = -1;
  lastSerialKg = -1;
  lastAttemptMs = 0;
}

void processSample(long raw) {
  rawBuf[rawIdx] = raw;
  rawIdx = (rawIdx + 1) % RAW_WINDOW;
  if (rawCount < RAW_WINDOW) rawCount++;

  long sum = 0;
  for (int i = 0; i < rawCount; i++) sum += rawBuf[i];
  rawAvg = (float)sum / (float)rawCount;

  float kg = (rawAvg - (float)tareRaw) / calibrationFactor / 1000.0f;

  weightBuf[weightIdx] = kg;
  weightIdx = (weightIdx + 1) % WEIGHT_WINDOW;
  if (weightCount < WEIGHT_WINDOW) weightCount++;
  float wsum = 0;
  for (int i = 0; i < weightCount; i++) wsum += weightBuf[i];
  filteredKg = wsum / (float)weightCount;

  // 空秤：复位，猫离开后下一次称重即使体重接近也会重新上报
  if (filteredKg < MIN_REPORT_KG) {
    candidateKg = 0;
    stableSince = 0;
    lastReportedKg = -1;
    lastSerialKg = -1;
    return;
  }

  // 稳定判定：波动在容差内累计时间，超出则重置候选值
  if (fabsf(filteredKg - candidateKg) <= STABLE_TOLERANCE_KG) {
    if (stableSince == 0) stableSince = millis();
  } else {
    candidateKg = filteredKg;
    stableSince = millis();
    return;
  }

  if (millis() - stableSince < STABLE_TIME_MS) return;
  // 串口也发一份：没有 WiFi（模拟器、USB 直连）时，电脑从串口读
  if (lastSerialKg < 0 || fabsf(filteredKg - lastSerialKg) >= REPORT_DELTA_KG) {
    Serial.printf("EVT {\"device\":\"%s\",\"type\":\"%s\",\"value\":%.3f,\"unit\":\"kg\"}\n",
                  DEVICE_NAME, REPORT_TYPE, filteredKg);
    lastSerialKg = filteredKg;
  }
  if (lastReportedKg >= 0 && fabsf(filteredKg - lastReportedKg) < REPORT_DELTA_KG) return;
  if (lastAttemptMs != 0 && millis() - lastAttemptMs < REPORT_RETRY_MS) return;

  lastAttemptMs = millis();
  Serial.printf("[上报] 稳定 %.3f kg，发送中...\n", filteredKg);
  if (postWeight(filteredKg)) {
    lastReportedKg = filteredKg;
    Serial.println("[上报] 成功");
  } else {
    Serial.printf("[上报] 失败，%lu ms 后重试\n", (unsigned long)REPORT_RETRY_MS);
  }
}

// ===== 手写 HTTP POST（WiFiClient，不依赖 HTTPClient）=====
bool postWeight(float kg) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[HTTP] WiFi 未连接");
    return false;
  }

  char body[160];
  int blen = snprintf(body, sizeof(body),
                      "{\"device\":\"%s\",\"type\":\"%s\",\"value\":%.3f,\"unit\":\"kg\"}",
                      DEVICE_NAME, REPORT_TYPE, kg);
  if (blen <= 0 || blen >= (int)sizeof(body)) {
    Serial.println("[HTTP] JSON 构造失败");
    return false;
  }

  for (int attempt = 1; attempt <= HTTP_MAX_ATTEMPTS; attempt++) {
    WiFiClient client;
    if (!client.connect(BRIDGE_HOST, BRIDGE_PORT, HTTP_CONNECT_TIMEOUT_MS)) {
      Serial.printf("[HTTP] 第 %d 次连接 %s:%u 失败\n", attempt, BRIDGE_HOST, (unsigned int)BRIDGE_PORT);
    } else {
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

      Serial.printf("[HTTP] 第 %d 次 -> %s\n", attempt,
                    statusLine.length() ? statusLine.c_str() : "超时/无响应");
      if (statusLine.indexOf(" 200") >= 0) return true;
    }
    if (attempt < HTTP_MAX_ATTEMPTS) delay(300);
  }
  return false;
}

// ===== 串口命令实现 =====
void tareScale() {
  if (rawCount == 0) {
    Serial.println("[去皮] 还没有读数，检查 HX711 接线（DT=GPIO4, SCK=GPIO5）");
    return;
  }
  tareRaw = lroundf(rawAvg);
  prefs.putLong("tare", tareRaw);
  resetWeightFilter();
  Serial.printf("[去皮] 完成，tareRaw=%ld（去皮时秤上必须无物）\n", tareRaw);
}

void calibrateScale(float knownGrams) {
  if (rawCount < RAW_WINDOW) {
    Serial.println("[校准] 原始读数还没稳定，等 1~2 秒再试");
    return;
  }
  if (knownGrams <= 0) {
    Serial.println("[校准] 已知重量必须大于 0 克，例如 c 500");
    return;
  }
  float delta = rawAvg - (float)tareRaw;
  if (fabsf(delta) < 10.0f) {
    Serial.println("[校准] 读数变化太小：请先空秤发 t 去皮，再放已知重量后发 c <克数>");
    return;
  }
  calibrationFactor = delta / knownGrams;
  if (!(fabsf(calibrationFactor) >= 1e-4f && fabsf(calibrationFactor) < 1e6f)) {
    Serial.println("[校准] 系数异常，校准取消");
    return;
  }
  prefs.putFloat("factor", calibrationFactor);
  resetWeightFilter();
  Serial.printf("[校准] 完成：%.0f g 对应原始差值 %.0f，CALIBRATION_FACTOR = %.6f（已存 NVS）\n",
                knownGrams, delta, calibrationFactor);
  Serial.println("[校准] 请用另一个已知重量复称验证；可把该系数抄到代码顶部作备份");
}

void resetCalibration() {
  prefs.clear();
  tareRaw = 0;
  calibrationFactor = CALIBRATION_FACTOR;
  resetWeightFilter();
  Serial.printf("[重置] 已清空 NVS，恢复代码默认值：CALIBRATION_FACTOR=%.6f，请重新空秤 t 去皮\n",
                calibrationFactor);
}

void reportNow() {
  if (rawCount == 0) {
    Serial.println("[上报] 还没有重量读数");
    return;
  }
  if (filteredKg <= 0.0f) {
    Serial.println("[上报] 当前重量 <= 0，跳过");
    return;
  }
  Serial.printf("[上报] 立即上报 %.3f kg ...\n", filteredKg);
  lastAttemptMs = millis();
  if (postWeight(filteredKg)) {
    lastReportedKg = filteredKg;
    Serial.println("[上报] 成功");
  } else {
    Serial.println("[上报] 失败");
  }
}

void printHelp() {
  Serial.println();
  Serial.println("===== pet-scale 串口命令（115200，换行结尾）=====");
  Serial.println("  t        去皮：空秤时发送");
  Serial.printf("  c [克]   校准：先 t，再放已知重量（默认 %.0f g），发 c 或 c 1000\n",
                CALIBRATION_WEIGHT_G);
  Serial.println("  s        立即上报当前重量到桥接");
  Serial.println("  r        清空 NVS 校准/去皮，恢复代码常量");
  Serial.println("  h        显示本帮助");
  Serial.println("================================================");
}

void processCommand(String line) {
  line.trim();
  if (line.length() == 0) return;

  char cmd = line.charAt(0);
  if (cmd >= 'A' && cmd <= 'Z') cmd = (char)(cmd - 'A' + 'a');
  String arg = line.substring(1);
  arg.trim();

  switch (cmd) {
    case 't':
      tareScale();
      break;
    case 'c': {
      float grams = arg.length() ? arg.toFloat() : CALIBRATION_WEIGHT_G;
      calibrateScale(grams);
      break;
    }
    case 's':
      reportNow();
      break;
    case 'r':
      resetCalibration();
      break;
    case 'h':
    case '?':
      printHelp();
      break;
    default:
      Serial.printf("未知命令：%s（发 h 看帮助）\n", line.c_str());
      break;
  }
}

void handleSerial() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      processCommand(cmdLine);
      cmdLine = "";
    } else if (cmdLine.length() < 48) {
      cmdLine += c;
    }
  }
}

// ===== WiFi 连接 / 重连（失败不重启，5 秒后重试）=====
void ensureWifi() {
  static uint32_t lastTryMs = 0;
  if (WiFi.status() == WL_CONNECTED) return;
  if (lastTryMs != 0 && millis() - lastTryMs < 5000) return;
  lastTryMs = millis();

  Serial.printf("[WiFi] 正在连接 %s ...\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 10000) {
    delay(200);
    handleSerial(); // 连接期间仍可响应串口命令
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[WiFi] 已连接 IP=%s RSSI=%d dBm\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else {
    Serial.println("[WiFi] 连接失败（只支持 2.4GHz，检查 SSID/密码/信号），5 秒后重试");
    WiFi.disconnect();
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);

  pinMode(HX711_SCK_PIN, OUTPUT);
  digitalWrite(HX711_SCK_PIN, LOW);
  pinMode(HX711_DT_PIN, INPUT_PULLUP);

  prefs.begin("pet-scale", false);
  tareRaw = prefs.getLong("tare", 0);
  calibrationFactor = prefs.getFloat("factor", CALIBRATION_FACTOR);
  if (!(fabsf(calibrationFactor) >= 1e-4f && fabsf(calibrationFactor) < 1e6f)) {
    calibrationFactor = CALIBRATION_FACTOR;
  }

  Serial.println();
  Serial.println("pet-scale 启动（ESP32 + HX711，零第三方库）");
  Serial.printf("当前去皮偏移=%ld，校准系数=%.6f\n", tareRaw, calibrationFactor);
  printHelp();

  ensureWifi();
}

void loop() {
  handleSerial();
  ensureWifi();

  // HX711 转换完成时 DOUT 变低；10Hz 模块约每 100ms 一次，轮询即可
  if (digitalRead(HX711_DT_PIN) == LOW) {
    long raw;
    if (hx711ReadRaw(raw)) processSample(raw);
  }

  uint32_t now = millis();
  if (now - lastDebugMs >= 2000) {
    lastDebugMs = now;
    if (rawCount == 0) {
      Serial.println("[提示] 还没读到 HX711：检查供电 3.3V/GND、DT=GPIO4、SCK=GPIO5");
    } else {
      Serial.printf("[读数] raw=%.0f 重量=%.3f kg 系数=%.6f WiFi=%s\n",
                    rawAvg, filteredKg, calibrationFactor,
                    WiFi.status() == WL_CONNECTED ? "已连接" : "未连接");
    }
  }

  delay(10);
}
