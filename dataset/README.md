# 多源高频信号回放集

给事件驱动个人助理做评测用：一段约 3 分钟的混合信号流，带标准处理方式。**全部是合成数据**，不含任何真实个人信息。

| 文件 | 内容 |
|---|---|
| `dev.jsonl` | 开发集（seed 1） |
| `test.jsonl` | 测试集（seed 2，措辞不同） |
| `dev-hard.jsonl`、`test-hard.jsonl` | 群聊每句话都不同，去重占不到便宜 |

每行一条，`at` 是开始后的秒数：

| 字段 | 含义 |
|---|---|
| `type` | `event`（信号）或 `chat`（用户提问） |
| `scene` | 场景：日常低频、消息风暴、重复通知、急事插队等 |
| `event` | `{id, ts, source, kind, value, unit, payload, privacy}` |
| `expect` | 应该怎么处理：`now` 马上提醒、`digest` 晚点汇总、`log` 只记录、`ignore` 忽略 |
| `text` | 提问内容（仅 `chat`） |

读取和重新生成：

```js
const rows = readFileSync('test.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
```

```bash
node scripts/export-dataset.mjs   # 从生成脚本重新导出，结果相同
```

**局限**：数据和标注由项目作者一方编写，尚未经第三方复核；急事只有 8 件且措辞直白。引用成绩时请一并说明。

代码：<https://github.com/Silicon-Seed/signal-gate>

许可证：待定。
