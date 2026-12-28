import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.ts';
import { createContext, STRATEGIES, type Decided } from '../src/context.ts';
import { PROFILE, profileOf, PERSONA, type Route } from '../src/decide.ts';
import { normalize } from '../src/event.ts';
import { FakeModel, textOf, type Message } from '../src/model.ts';
import { DEV, HELDOUT, timeline } from '../bench/context-cases.ts';

let n = 0;
const d = (value: string, route: Route = 'digest', at = '09:00', source = 'notify.im', kind = 'message'): Decided => ({
  event: normalize({ id: `c${n++}`, source, kind, value }),
  route,
  time: new Date(2026, 11, 28, Number(at.slice(0, 2)), Number(at.slice(3))).getTime(),
});
const feed = (strategy: (typeof STRATEGIES)[number], list: Decided[], limits = {}) => {
  const context = createContext(strategy, limits);
  list.forEach((x) => context.add(x));
  return context;
};

test('none 什么都不带；recent 和原来一样只留最近 20 条要紧和待汇总', () => {
  assert.equal(feed('none', [d('a', 'now')]).build([d('b').event]), '');
  const list = Array.from({ length: 25 }, (_, i) => d(`第${i}条`));
  const text = feed('recent', [...list, d('广告', 'ignore'), d('急', 'now')]).build([d('排队中').event]);
  assert.equal(text.split('\n').length, 22); // 标题 + 20 + 排队的 1 条
  assert.match(text, /^最近值得注意的信号：\n- notify.im message 第6条/);
  assert.match(text, /【要紧】notify.im message 急\n- （还没处理）notify.im message 排队中$/);
  assert.doesNotMatch(text, /广告/);
});

test('flat 全部都带，超过字数丢最早的', () => {
  const list = Array.from({ length: 50 }, (_, i) => d(`第${i}条`, 'ignore'));
  const text = feed('flat', list, { budget: 200 }).build();
  assert.ok(text.length < 230);
  assert.match(text, /第49条/);
  assert.doesNotMatch(text, /第0条/);
});

test('ledger 按话题归并，状态只留最新值，噪音只计数', () => {
  const text = feed('ledger', [
    d('[张三] 会议3点', 'digest', '09:00'),
    d('[张三] 快回我', 'digest', '09:10'),
    d('[张三] 快回我', 'digest', '09:20'),
    d('[张三] 会议改到4点', 'now', '10:00'),
    d('未锁', 'now', '10:05', 'hw.door', 'lock'),
    d('已锁', 'log', '10:30', 'hw.door', 'lock'),
    d('[商城] 打折', 'ignore'),
    d('[商城] 打折', 'ignore'),
  ]).build();
  assert.match(text, /要紧：\n- 张三：09:00 会议3点；09:10 快回我（共2次，最后09:20）；10:00 会议改到4点/);
  assert.match(text, /- hw.door lock：10:05 未锁；10:30 已锁/);
  assert.match(text, /- hw.door lock：已锁（10:30，共2次）/);
  assert.match(text, /噪音（只计数）：商城 2条/);
  assert.doesNotMatch(text, /打折/);
});

test('ledger 超长时先丢旧的待汇总话题，要紧的留着', () => {
  const list = [d('[老板] 马上来', 'now'), ...Array.from({ length: 40 }, (_, i) => d(`[人${i}] 有空看看这个`))];
  const text = feed('ledger', list, { budget: 300 }).build();
  assert.match(text, /老板/);
  assert.match(text, /人39/);
  assert.doesNotMatch(text, /人0：/);
  assert.match(text, /更早的话题没列出/);
});

test('incremental 只往后追加；超过上限才整理进台账', () => {
  const context = createContext('incremental', { deltaLimit: 200 });
  context.add(d('[张三] 第一件'));
  const first = context.build();
  context.add(d('[李四] 第二件'));
  context.add(d('广告', 'ignore'));
  context.add(d('已锁', 'log', '09:00', 'hw.door', 'lock'));
  context.add(d('已锁', 'log', '09:00', 'hw.door', 'lock'));
  const second = context.build();
  assert.ok(second.startsWith(first));
  assert.equal(second.match(/已锁/g)?.length, 1); // 值没变不重复追加
  assert.doesNotMatch(second, /广告/);
  assert.doesNotMatch(second, /台账/);
  for (let i = 0; i < 10; i++) context.add(d(`[王五] 事情${i}`));
  const third = context.build();
  assert.match(third, /截至 09:00 的台账/);
  assert.match(third, /张三：09:00 第一件/);
  assert.match(third, /事情9/);
});

test('Agent 按选项整理背景，用户描述可换，默认不变', async () => {
  const seen: Message[][] = [];
  const model = () => new FakeModel(1000, (m) => (seen.push(m), '好的'));
  const before = new Agent(model());
  before.ingest(normalize({ source: 'hw.smoke', kind: 'alarm', value: '烟雾' }));
  await before.chat('怎么了');
  assert.equal(textOf(seen[0][0]), `${PROFILE}\n回答用户的问题，简短。\n最近值得注意的信号：\n- 【要紧】hw.smoke alarm 烟雾`);
  assert.equal(PROFILE, profileOf(PERSONA));

  const after = new Agent(model(), { context: 'ledger', profile: profileOf('用户是一名学生。') });
  after.ingest(normalize({ source: 'hw.smoke', kind: 'alarm', value: '烟雾' }));
  await after.chat('怎么了');
  assert.match(textOf(seen[1][0]), /用户是一名学生。\n分类标准[\s\S]*信号台账/);
  assert.doesNotMatch(textOf(seen[1][0]), /上班族/);
});

test('评测数据：题量够、时间线够长、各种做法都能跑', () => {
  const all = [...DEV, ...HELDOUT];
  assert.ok(all.reduce((sum, s) => sum + s.questions.length, 0) >= 24);
  for (const s of all) {
    const events = timeline(s);
    assert.ok(events.length >= 50);
    for (const strategy of STRATEGIES) feed(strategy, events).build();
    assert.ok(feed('ledger', events).build().length <= 2100, s.name);
    assert.ok(feed('incremental', events).build().length <= 2100, s.name);
  }
});
