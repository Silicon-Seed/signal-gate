# 固件

| 目录 | 板子 | 状态 |
|---|---|---|
| `esp32-presence/` | ESP32-C3 + HC-SR501 人体感应 | 虚拟板跑通（串口 → signal-gate）；WiFi 上报未验证；没上过真板 |
| `esp32-scale/` | ESP32-C3 + HX711 称重 | 用 esp32 4.0.0 编译通过；虚拟板待运行；没上过真板 |

`host-test/` 用几十行替身代码在电脑上编译两份固件源码，检查预热、去抖、称重稳定判定和串口输出格式。称重固件曾因连 WiFi 时原地等待而在没有网络时读不到数，是这个测试发现并修掉的。它不能发现引脚、供电、WiFi、编译工具链方面的问题。

电脑端读取：`node src/cli.ts --serial /dev/cu.xxx`。

## 编译和虚拟运行

```bash
arduino-cli core install esp32:esp32@4.0.0
arduino-cli compile --fqbn esp32:esp32:esp32c3 --output-dir firmware/esp32-presence/build firmware/esp32-presence
```

然后用 VS Code 打开 `firmware/esp32-presence` 文件夹（装 Wokwi 插件并填许可密钥），按 F1 选 `Wokwi: Start Simulator`。称重那份同理；默认校准系数是占位值，模拟时先在串口发 `t` 去皮，放重量后发 `c <克数>`。

虚拟板运行时，另开终端执行 `node src/cli.ts` 和 `node firmware/wokwi-bridge.mjs 4000`（称重用 4001），串口事件会进入 signal-gate。
