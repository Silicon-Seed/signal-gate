import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalize } from '../src/event.ts';
import { Store } from '../src/store.ts';
import { FakeModel } from '../src/model.ts';
import { nowSet, batchList, parseRoute } from '../src/decide.ts';
import { scenarios } from '../bench/scenarios.ts';
import { runBaseline, usageOf } from '../bench/baseline.ts';
import { score } from '../bench/score.ts';

const raw = { source: 'hw.pir', kind: 'motion', value: 1, ts: '2027-01-15T09:00:00Z' };

test('normalize：默认私密，同一内容得到同一 id，缺字段报错', () => {
  assert.equal(normalize(raw).privacy, 'private');
  assert.equal(normalize(raw).id, normalize(raw).id);
  assert.throws(() => normalize({ kind: 'motion' }), /source required/);
});

test('store：重复不入库，处理到一半退出后能找回', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'e.db');
  let store = new Store(path);
  const event = normalize(raw);
  assert.equal(store.add(event), true);
  assert.equal(store.add(event), false);
  assert.equal(store.claim()?.id, event.id);
  assert.equal(store.claim(), null);
  store.close(); // 没有 done 就退出
  store = new Store(path);
  assert.equal(store.claim()?.id, event.id);
  store.done(event.id);
  assert.equal(store.count('done'), 1);
  store.close();
});

test('假模型可以被中断', async () => {
  const stop = new AbortController();
  const pending = new FakeModel(1).complete({ messages: [{ role: 'user', content: 'x' }], maxTokens: 10, signal: stop.signal });
  stop.abort();
  await assert.rejects(pending);
});

test('parseRoute 读不出时返回 null', () => {
  assert.equal(parseRoute('好的 {"route": "now"}'), 'now');
  assert.equal(parseRoute('我觉得很急'), null);
});

test('回放数据固定且按时间排序', () => {
  assert.deepEqual(scenarios(1), scenarios(1));
  const at = scenarios(1).map((i) => i.at);
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
});

test('开发集和测试集措辞不同', () => {
  const texts = (seed: number) => scenarios(seed).flatMap((i) => (i.type === 'event' && i.expect === 'now' ? [i.event.value] : []));
  assert.equal(texts(1).filter((v) => texts(2).includes(v)).length, 0);
});

test('varied 数据里群聊几乎不重复，标注不变', () => {
  const plain = scenarios(1);
  const varied = scenarios(1, { varied: true });
  assert.equal(varied.length, plain.length);
  const chatter = varied.flatMap((i) => (i.type === 'event' && String(i.event.value).startsWith('[闲聊群]') ? [i.event.value] : []));
  assert.ok(new Set(chatter).size > 250);
});

test('基线：每一项正好调用一次模型', async () => {
  const items = scenarios(1);
  const results = await runBaseline(items, new FakeModel(2000), 1, 2000);
  const s = score(results, usageOf(results));
  assert.equal(s.modelCalls, items.length);
  assert.equal(s.errors, 0);
  assert.equal(s.urgentTotal, 8);
});

test('同一发送人连着三条以上，名字只写一次', () => {
  const list = batchList(['[群] 甲', '[群] 乙', '[群] 丙', '[房东] 漏水了'].map((value, i) => normalize({ id: `b${i}`, source: 'notify.im', kind: 'message', value })));
  assert.equal(list, '【notify.im message｜[群]】\n1. 甲\n2. 乙\n3. 丙\n【notify.im message】\n4. [房东] 漏水了');
});

test('给 now 的把握过了门槛也提醒；门槛 0.5 时只看结论', () => {
  const step = (token: string, p = 1) => ({ token, top: [{ token: 'now', logprob: Math.log(p) }] });
  const steps = [step('{"'), step('1'), step('":"'), step('digest', 0.3), step('","'), step('2'), step('":"'), step('digest', 0.05)];
  const text = '{"1":"digest","2":"digest"}';
  assert.deepEqual([...nowSet(text, steps, 2, 0.135)], [1]);
  assert.deepEqual([...nowSet(text, steps, 2, 0.5)], []);
});
