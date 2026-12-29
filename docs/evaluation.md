# 评测办法

## 回放数据（`bench/scenarios.ts`）

约 3 分钟：传感器持续上报；40–100 秒群聊刷屏（约 5 条/秒，里面混着 4 件急事）；100–140 秒同一条通知每秒重复；140–180 秒 4 件急事插队；期间用户问 6 个问题。

取值在写事件调度程序**之前**定下并单独提交。理由：第一版数据只有 74 条，Qwen3.5-9B 在 M5 Pro 上处理一条不到 1 秒，对照组完全不堵（见 `baseline-2026-12-28.md`），测不出差别。风暴速率取到明显超过单个本地模型的处理速度，对应“几个群同时刷屏”。

seed=1 用于开发，seed=2 措辞不同，只用于最后测量。

## 公平性

- 两组用同一模型、同一并发、同一份背景提示（`src/decide.ts`）。
- 对照组：每条信号调一次模型，聊天和事件排同一个队。
- Token 用模型服务返回的实际用量。

## 急事判断（盲测题）

`bench/blind*.json` 由未读本仓库的 AI 子代理出题。每套只在代码冻结后考一次，看过错题就降为开发题。验收标准和每一轮的改动见 [protocol.md](protocol.md)。

## 指标

Token（输入+输出）、急事提醒延迟（从到达起）、聊天首字延迟、漏报数、误打扰数。Token 下降不能脱离漏报和误打扰单独报告。

## 局限

数据和标注目前由同一方编写，需要两名队员复核标注；最好再由没看过程序的人另写一份测试集。

## 标注复核

打开 `docs/label-review.csv`（表格软件可直接打开）。两人各自填一列：now / digest / log / ignore，先不看对方的。不一致的讨论定下来，再改 `bench/scenarios.ts`。内容相同的信号只列一次；同一条重复通知会出现 digest 和 ignore 两行（第一次应汇总，之后应忽略）。

## 复现

```bash
export MODEL_NAME=Qwen3.5-9B-4bit MODEL_BASE_URL=http://127.0.0.1:8000/v1 MODEL_API_KEY=<如果需要>
node bench/run.ts --model openai --mode ours --seed 2 [--concurrency 2] [--varied]
node bench/run.ts --model openai --mode baseline --seed 2 --off context   # 去掉 --off context 为带背景的对照
node bench/report.ts bench/out/*.json
```

真模型按实际时间回放，一组约 3–8 分钟。机器上不要同时跑别的模型。结果见 [report.md](report.md)。
