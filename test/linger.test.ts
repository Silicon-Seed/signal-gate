// 模拟 Linger 一行行地调用插件
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import { serve } from '../src/adapters/http.ts';
import { Outbox } from '../src/outbox.ts';

test('Linger 渠道：配对、按游标取提醒、确认回复', async () => {
  const outbox = new Outbox();
  outbox.add('门没锁');
  outbox.add('水管漏水');
  const server = serve(0, '127.0.0.1', () => {}, async () => '', undefined, (after) => outbox.next(after));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const plugin = spawn('integrations/linger/signal-gate/bin/channel.mjs', { env: { ...process.env, SIGNAL_GATE_URL: url } });
  const lines = createInterface({ input: plugin.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method: string, params: object = {}) => {
    plugin.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    return reply.result ?? reply.error;
  };
  try {
    assert.deepEqual(await call('channel/pair'), { state: 'paired', peer: 'self' });
    const first = await call('channel/receive', { peer: 'self' });
    assert.equal(first.text, '门没锁');
    const second = await call('channel/receive', { peer: 'self', cursor: first.cursor });
    assert.equal(second.text, '水管漏水');
    assert.deepEqual(await call('channel/receive', { peer: 'self', cursor: second.cursor }), { state: 'idle' });
    assert.deepEqual(await call('channel/send', { peer: 'self', text: '知道了' }), { state: 'sent' });
    assert.equal((await call('channel/nope')).code, -32601);
  } finally {
    plugin.kill();
    server.close();
  }
});
