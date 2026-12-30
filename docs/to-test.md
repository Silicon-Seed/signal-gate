# 待测清单

2026-12-30。列出还没验证过的东西和怎么测。测完把结果补进 `report.md`。需要 Node ≥24。

真模型评测前先设三个环境变量：`MODEL_BASE_URL`、`MODEL_NAME`、`MODEL_API_KEY`（密钥不要写进仓库）。

| 待测项 | 怎么测 | 怎样算过 |
|---|---|---|
| 换一台机器复现真模型结果 | `node bench/run.ts --model openai --mode ours --seed 2`（难场景加 `--varied`） | 急事零漏报；Token 比直接推送省 80% 以上 |
| 急事判断（换人出题） | 照 `bench/blind7.json` 的格式另写一份，不看现有题；`node bench/judge-eval.ts --file 你的题.json --size 30`，再跑 `--size 8` | 漏报、误打扰与逐条判比较，写入报告 |
| 真实消息 | 按 `data-template.csv` 整理，用 `scripts/anonymize.mjs` 脱敏；原始文件放 `data/`（不会进仓库） | 脱敏结果经本人确认后再用 |
| 称重固件虚拟板 | 见 `../firmware/README.md`，只编译过 | 放重量后电脑端收到称重事件 |
| 人体感应固件 WiFi 上报 | 同上，串口链路已跑通 | 电脑端经网络收到事件 |
| 真板（ESP32-C3、HC-SR501、HX711） | 烧录后 `node src/cli.ts --serial /dev/cu.xxx` | 事件进入系统，无误触发风暴 |
| Linger 接入 | 见 `../integrations/linger/README.md`，目前只有模拟测试 | 在 Linger 里实际触发提醒 |
| 加概率门槛后的拆解实验 | 按报告“各部分的作用”重跑（`--off dedupe/batch/triage/priority`） | 结论与加门槛前一致 |

已经能直接跑的检查：`npm test`（单元测试）、`npm run story`（演示）。
