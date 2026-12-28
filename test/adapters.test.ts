import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { fromBody, imageFromBody, serve } from '../src/adapters/http.ts';
import { readLines } from '../src/adapters/serial.ts';
import type { SignalEvent } from '../src/event.ts';

test('认得养宠固件的格式', () => {
  const e = fromBody({ device: 'cat-presence', type: 'motion', value: 1 });
  assert.equal(e.source, 'hw.cat-presence');
  assert.equal(e.kind, 'motion');
});

test('串口只读 EVT 开头的行', async () => {
  const got: SignalEvent[] = [];
  const input = new PassThrough();
  readLines(input, (e) => got.push(e));
  input.end('[PIR] 调试输出\nEVT {"device":"p","type":"motion","value":1}\n');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.length, 1);
});

test('网页接口：收事件、聊天、拒绝非 JSON', async (t) => {
  const got: SignalEvent[] = [];
  const server = serve(0, '127.0.0.1', (e) => got.push(e), async (text) => `收到：${text}`);
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: string, type = 'application/json') =>
    fetch(url + path, { method: 'POST', headers: { 'Content-Type': type }, body });
  assert.equal((await post('/ingest', '{"source":"notify.im","kind":"message","value":"hi"}')).status, 200);
  assert.equal((await post('/ingest', '{}', 'text/plain')).status, 415);
  assert.deepEqual(await (await post('/chat', '{"text":"在吗"}')).json(), { reply: '收到：在吗' });
  assert.equal(got.length, 1);
});

test('快照只接受 JPEG 和 PNG', () => {
  assert.match(imageFromBody({ device: 'cam', image: 'iVBORw0KGgo=' }).url, /^data:image\/png/);
  assert.throws(() => imageFromBody({ image: 'aGVsbG8=' }));
  assert.throws(() => imageFromBody({ image: 'http://example.com/a.jpg' }));
});
