# signal-gate（暂用名）

魔搭 AI 公开赛 2027 课题 5.1：低并发本地模型下的事件驱动 Personal Agent。

**目前进度**：事件格式、落盘、模型接口、合成回放、“直接推送”基线。合并、攒批、调度、规则还没做。

需要 Node 24 以上，没有第三方依赖。

```bash
npm test        # 单元测试
npm run demo    # 假模型跑一遍流程（数字不是实验结果）
MODEL_NAME=<模型名> MODEL_BASE_URL=http://127.0.0.1:8000/v1 npm run bench -- --concurrency 1
```

回放数据里的 `expect` 是初稿标注，需两人复核。
