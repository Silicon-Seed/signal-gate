# 接入 Linger（实验性）

signal-gate 在本地把信号筛完，只有“立刻提醒”和定时汇总会作为消息送进 Linger，原始信号不出 signal-gate。

**状态：按 Linger 公开的插件说明（`examples/plugins/README.md`）编写，只用测试模拟过调用方，还没有在 Linger 里实际安装运行。**

安装（在 Linger 代码目录里打包）：

```bash
node examples/plugins/bundle-channel.mjs <本仓库>/integrations/linger/signal-gate /tmp/signal-gate.zip
```

然后在 Linger 的 Settings → Plugins 导入、启用，再到 Channels 里配对。需要先运行 `node src/cli.ts`。

限制：待发送的消息只存在内存里，signal-gate 重启会丢掉还没被取走的提醒。
