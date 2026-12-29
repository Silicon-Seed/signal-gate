import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEV } from '../bench/matters-cases.ts';
import { openMatters } from '../bench/matters-eval.ts';
import { costOf, matterGold, prepare, scoreTimeline, wilson, type MatterEvent } from '../bench/matters-score.ts';
import { anonymize, parseCsv, scrub } from '../scripts/anonymize.mjs';

const ev = (matter: string | null, gold: MatterEvent['gold'], extra: Partial<MatterEvent> = {}): MatterEvent =>
  ({ time: '09:00', source: 'im', text: `${matter}`, matter, gold, ...extra });

test('按件事计分：漏报、误打扰、重复打扰、升级、两可', () => {
  const events = [
    ev('a', 'urgent'), ev('a', 'urgent'), ev('a', 'urgent', { escalate: true }), // 0-2
    ev('b', 'urgent'), // 3 漏掉
    ev('c', 'not'), ev('c', 'not'), // 4-5
    ev('d', 'either'), // 6
    ev(null, 'not'), ev(null, 'either'), // 7-8
  ];
  const s = scoreTimeline(events, new Set([0, 1, 2, 4, 5, 6, 7, 8]));
  assert.deepEqual([s.urgentMatters, s.missed, s.falseAlarms, s.repeats], [2, 1, 3, 1]);
  assert.equal(costOf(s), 14);
});

test('升级那条没提醒，之后第一次提醒不算重复', () => {
  const events = [ev('a', 'urgent'), ev('a', 'urgent', { escalate: true }), ev('a', 'urgent'), ev('a', 'urgent')];
  assert.equal(scoreTimeline(events, new Set([0, 2, 3])).repeats, 1);
});

test('只在了结消息上提醒：不算漏报，单独记下', () => {
  const s = scoreTimeline([ev('a', 'urgent'), ev('a', 'not', { resolve: true })], new Set([1]));
  assert.deepEqual([s.missed, s.lateOnly], [0, 1]);
});

test('Wilson 区间', () => {
  const [low, high] = wilson(0, 60);
  assert.equal(low, 0);
  assert.ok(Math.abs(high - 0.0602) < 0.001);
  assert.deepEqual(wilson(5, 10).map((x) => x.toFixed(3)), ['0.237', '0.763']);
});

test('清单只含之前未了结的事，提醒状态按实际发出的算', () => {
  const events = [ev('a', 'urgent', { text: '甲事' }), ev('b', 'not', { text: '乙事' }), ev('b', 'not', { resolve: true }), ev(null, 'not', { text: '噪音' }), ev('c', 'urgent', { text: '丙事' })];
  assert.equal(openMatters(events, 4, new Set([0])), '- （已提醒过）09:00 甲事');
  assert.match(openMatters(events, 4, new Set()), /还没提醒过/);
});

test('开发题够数', () => {
  const timelines = prepare(DEV);
  const urgent = timelines.reduce((n, s) => {
    const ids = new Set(s.events.map((e) => e.matter).filter(Boolean));
    return n + [...ids].filter((id) => matterGold(s.events.filter((e) => e.matter === id)) === 'urgent').length;
  }, 0);
  assert.ok(timelines.length >= 6);
  assert.ok(urgent >= 60);
});

test('脱敏：号码、邮箱、链接', () => {
  assert.equal(scrub('打 138 1234 5678 或 010-12345678'), '打 [电话] 或 [电话]');
  assert.equal(scrub('发到 a.b@example.com，看 https://x.cn/p?id=1 和 foo.com/a'), '发到 [邮箱]，看 [链接] 和 [链接]');
  assert.equal(scrub('卡号 6222 0212 3456 7890 订单 20261229001'), '卡号 [号码] 订单 [号码]');
  assert.equal(scrub('2026-12-29 下午 3 点，1200 元'), '2026-12-29 下午 3 点，1200 元');
});

test('脱敏：人名代号一致，称呼保留，事项名换编号', () => {
  const csv = 'time,source,sender,text,matter,label\n9:05,im,王小明,"帮我问下李雷, 急",王小明借钱,急+升级\n09:10,im,妈妈,王小明找你,,不急\n';
  const { scenarios } = anonymize([csv], ['李雷']);
  assert.deepEqual(scenarios[0].events, [
    { time: '09:05', source: 'im', text: '[人1] 帮我问下人2, 急', matter: 'm1', gold: 'urgent', escalate: true },
    { time: '09:10', source: 'im', text: '[妈妈] 人1找你', matter: null, gold: 'not' },
  ]);
  prepare(scenarios);
});

test('模板能直接转换', () => {
  const template = readFileSync(new URL('../docs/data-template.csv', import.meta.url), 'utf8');
  assert.equal(parseCsv(template).length, 6);
  assert.equal(prepare(anonymize([template]).scenarios)[0].events.length, 5);
});

test('CSV 引号', () => {
  assert.deepEqual(parseCsv('a,"b ""c"",\nd"\r\ne,f'), [['a', 'b "c",\nd'], ['e', 'f']]);
});
