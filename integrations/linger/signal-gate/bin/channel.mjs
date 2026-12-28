#!/usr/bin/env node
// Linger 消息渠道插件：一行一个 JSON-RPC，只应答，不主动推送。
import { createInterface } from 'node:readline';

const base = new URL(process.env.SIGNAL_GATE_URL || 'http://127.0.0.1:8787');
// 提醒内容是私事，只从本机取
if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error('SIGNAL_GATE_URL must be local');

async function fetchJson(path) {
  const res = await fetch(new URL(path, base), { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`signal-gate ${res.status}`);
  return res.json();
}

const methods = {
  async 'channel/pair'() {
    await fetchJson('/health');
    return { state: 'paired', peer: 'self' };
  },
  async 'channel/receive'({ cursor = '' } = {}) {
    const { item } = await fetchJson(`/outbox?after=${encodeURIComponent(cursor)}`);
    if (!item) return { state: 'idle' };
    return { state: 'message', peer: 'self', external_id: item.id, text: item.text, cursor: item.id };
  },
  // Linger 的回复留在它自己的房间里看，这里只确认收到
  async 'channel/send'() {
    return { state: 'sent' };
  },
};

function write(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return write({ id: null, error: { code: -32700, message: 'parse error' } });
  }
  const handler = methods[request.method];
  if (!handler) return write({ id: request.id, error: { code: -32601, message: 'method not found' } });
  try {
    write({ id: request.id, result: await handler(request.params) });
  } catch {
    write({ id: request.id, result: { state: 'failed' } });
  }
});
