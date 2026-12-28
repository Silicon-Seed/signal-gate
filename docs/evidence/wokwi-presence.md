# 虚拟板验证：人体感应（2026-12-28）

环境：VS Code 的 Wokwi 插件，ESP32-C3 + 人体感应虚拟接线，固件用 esp32 4.0.0 编译。串口经 `firmware/wokwi-bridge.mjs` 送进 signal-gate（假模型；运动读数走本地过滤，本来就不问模型）。

传感器触发由人在界面上点 `Simulate motion`。

串口原文：

```
已连上虚拟板串口 4000
ESP-ROM:esp32c3-api1-20210207
Build:Feb  7 2021
rst:0x1 (POWERON),boot:0xc (SPI_FAST_FLASH_BOOT)
SPIWP:0xee
mode:DIO, clock div:1
load:0x3fcd5830,len:0x108c
load:0x403cbf10,len:0xba0
load:0x403ce710,len:0x2f80
entry 0x403cbf10
===== cat-presence 启动 =====
[PIR] 引脚 GPIO3，高电平触发，预热 30 秒，最短上报间隔 30 秒
[WiFi] 连接 你的2.4G WiFi名 ...
[WiFi] 未连接，重试...
…（省略 49 行 WiFi 重试）
[PIR] 检测到移动，上报中...
EVT {"device":"cat-presence","type":"motion","value":1,"unit":""}
[HTTP] WiFi 未连接，跳过本次上报
[上报] 失败，不重试，等待下一次触发
  → signal-gate 200
```

signal-gate 数据库里的记录：`done`，来源 `hw.cat-presence`，类型 `motion`，值 1。

没有验证：固件的 WiFi 上报（虚拟板用的是占位 WiFi）、真实硬件、称重固件。
