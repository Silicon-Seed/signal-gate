# signal-gate（暂用名）

让一个跑得慢的本地模型，也能应付不停涌进来的消息和传感器信号。

本地先筛一遍，只把需要判断的攒成一批交给模型，让它对每一条都给结论。急事马上提醒，聊天随时插队，一句话就能改规则。

（魔搭 AI 公开赛 2027 · 课题 5.1）

## 一分钟试用

需要 Node 24 以上，不用装任何依赖，也不用模型。

```bash
npm run story    # 看演示
npm test         # 跑测试
npm run reproduce  # 一键复现：测试、演示、对照实验（设了 MODEL_NAME 就用真模型，约 20 分钟）
```

## 成绩

和“来一条问一次模型”比（合成数据，Mac M5 Pro；9B 和 35B 两个模型结果相近）：

| Token | 急事提醒 | 聊天开始回话 |
|---|---|---|
| 省 81%–92% | 1.3–3 秒 | 不到 0.4 秒 |

数据是我们自己编的，还没有第三方复核。详见[实验报告](docs/report.md)。

## 正式使用

```bash
export MODEL_BASE_URL=http://127.0.0.1:8000/v1 MODEL_NAME=<模型名>   # 任何 OpenAI 兼容接口
node src/cli.ts --model openai --macos --notify
```

然后直接打字：

| 你说 | 它做 |
|---|---|
| `要是老板找我就立刻叫我` | 加规则 |
| `晚上11点到早上8点别打扰我` | 静默时段（安全告警照常） |
| `为什么` / `撤销` / `规则列表` | 解释、撤销、查看 |
| `汇总` | 看不急的事 |

发一条信号试试：

```bash
curl -X POST http://127.0.0.1:8787/ingest -H 'Content-Type: application/json' \
  -d '{"source":"notify.im","kind":"message","value":"[家人] 门没锁好"}'
```

## 能接什么

| 来源 | 方式 |
|---|---|
| 电脑状态 | `--macos` |
| 传感器（网络） | `POST /ingest`，加 `--host 0.0.0.0` |
| 传感器（USB） | `--serial /dev/cu.xxx` |
| 摄像头 | `POST /snapshot`（需要能看图的模型） |
| Linger | [插件](integrations/linger/README.md)（实验性） |

⚠️ `--host 0.0.0.0` 后没有身份验证，同一网络的设备可以发假告警，只在可信网络用。

## 还不行的地方

- 不明说的急事仍可能漏：AI 出的盲测 60 件急事里漏 0–2 件（逐条单独判漏 0–1 件，但费约 5 倍 Token）。
- 人体感应固件在[虚拟板上跑通](docs/evidence/wokwi-presence.md)；称重固件通过电脑上的逻辑测试，虚拟板未跑；都没上过真板。
- 看图和 Linger 插件只做过简单测试，没有实际验证。
- 开源许可证：Apache-2.0（见 `LICENSE`）。

## 更多

[架构](docs/architecture.md) · [实验报告](docs/report.md) · [评测办法](docs/evaluation.md) · [赛题要求对照](docs/checklist.md)
