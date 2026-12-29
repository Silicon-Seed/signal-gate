import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent.ts';
import { normalize } from '../src/event.ts';
import { FakeModel, type Message, type Model } from '../src/model.ts';
import { isUrgentHint, parseCommand, Rules } from '../src/rules.ts';
import { Store } from '../src/store.ts';
import { batchList, parseBatch } from '../src/decide.ts';
import { looksLikeRule, parseDrafts } from '../src/nlrules.ts';
import { runOurs } from '../bench/ours.ts';
import { scenarios } from '../bench/scenarios.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (value: string, id = value) => normalize({ id, source: 'notify.im', kind: 'message', value });
/** 按批里每一行给一个结论 */
function verdicts(messages: Message[], route: (line: string) => string) {
  const lines = String(messages[1].content).split('\n').filter((l) => /^\d/.test(l));
  return JSON.stringify(Object.fromEntries(lines.map((l) => [l.split('.')[0], route(l)])));
}
/** 批次里含“急”的判为立刻 */
const answer = (messages: Message[]) => {
  // 只有一条时走单条判断的提示
  if (messages[0].content.includes('"route"')) return JSON.stringify({ route: String(messages[1].content).split('现在这一条：')[1].includes('急') ? 'now' : 'ignore' });
  if (!messages[0].content.includes('编号的一批')) return '好的';
  return verdicts(messages, (l) => (l.includes('急') ? 'now' : 'ignore'));
};

test('告警和常规读数不调模型，重复只算一次', async () => {
  const agent = new Agent(new FakeModel(1000, answer), { batchWaitMs: 5 });
  agent.ingest(normalize({ source: 'hw.smoke', kind: 'alarm', value: '烟雾' }));
  agent.ingest(normalize({ source: 'hw.pir', kind: 'motion', value: 1 }));
  assert.deepEqual(agent.decisions.map((d) => d.route), ['now', 'log']);
  assert.equal(agent.usage.calls, 0);
  agent.ingest(msg('哈哈', 'a'));
  agent.ingest(msg('哈哈', 'b'));
  agent.ingest(msg('急事', 'c'));
  await agent.drain();
  assert.equal(agent.usage.calls, 1);
  assert.equal(agent.decisions.length, 5);
  assert.equal(agent.decisions.find((d) => d.event.id === 'c')?.route, 'now');
});

test('一句话加规则、立即生效、能解释和撤销', async () => {
  const agent = new Agent(new FakeModel(1000, answer));
  await agent.chat('以后快递的消息马上告诉我');
  agent.ingest(msg('快递到了'));
  assert.equal(agent.decisions[0].route, 'now');
  assert.match((await agent.chat('为什么')).text, /规则 #1/);
  assert.match((await agent.chat('撤销')).text, /已撤销/);
  assert.equal(agent.rules.all().length, 0);
});

test('用户规则盖不掉安全告警', async () => {
  const agent = new Agent(new FakeModel(1000, answer));
  await agent.chat('别提醒我烟雾');
  agent.ingest(normalize({ source: 'hw.smoke', kind: 'alarm', value: '烟雾' }));
  assert.equal(agent.decisions[0].route, 'now');
});

test('规则冲突：更具体的优先，同样具体时新的优先', () => {
  const rules = new Rules();
  rules.add('ignore', { source: 'notify.' }, '不要消息');
  rules.add('now', { keyword: '老板' }, '老板马上');
  assert.equal(rules.match(msg('老板找你'))?.route, 'now');
  rules.add('digest', { keyword: '老板' }, '老板晚点');
  assert.equal(rules.match(msg('老板找你'))?.route, 'digest');
});

test('parseCommand 不把普通问题当规则', () => {
  assert.equal(parseCommand('帮我想三个周末活动'), null);
  assert.equal(parseCommand('今天有什么需要我注意的吗？'), null);
  assert.deepEqual(parseCommand('以后邮件晚点汇总'), { type: 'add', route: 'digest', source: 'notify.mail' });
});

test('聊天打断后台请求，后台事情之后仍会处理', async () => {
  const agent = new Agent(new FakeModel(5, answer), { batchWaitMs: 0 });
  agent.ingest(msg('急事'));
  await sleep(5);
  const reply = await agent.chat('在吗');
  assert.equal(reply.text, '好的');
  assert.equal(agent.decisions.length, 0); // 聊天先回来了
  await agent.drain();
  assert.equal(agent.usage.abortedCalls, 1);
  assert.equal(agent.decisions[0].route, 'now');
});

test('模型答非所问时进汇总，不丢', async () => {
  const agent = new Agent(new FakeModel(1000, () => '不知道'), { batchWaitMs: 0 });
  agent.ingest(msg('重要'));
  await agent.drain();
  assert.equal(agent.decisions[0].route, 'digest');
  assert.equal(agent.usage.failedBatches, 1);
  assert.equal(parseBatch('{"9":"now"}', 2), null, '一条都没答到就算读不出来');
  const partial = parseBatch('{"1":"now","2":"随便"}', 3)!;
  assert.deepEqual([[...partial.now], [...partial.digest]], [[1], [2, 3]], '漏答和乱答的进汇总');
});

test('重启后接着处理没做完的事件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'a.db');
  const first = new Store(path);
  first.add(msg('急事'));
  first.close();
  const store = new Store(path);
  const agent = new Agent(new FakeModel(1000, answer), { batchWaitMs: 0 }, store);
  await agent.drain();
  assert.equal(agent.decisions[0].route, 'now');
  assert.equal(store.count('done'), 1);
  store.close();
});

test('整套回放：每条事件和聊天都有结果', async () => {
  const items = scenarios(1);
  const { results, usage } = await runOurs(items, new FakeModel(100), {}, 100);
  assert.equal(results.length, items.length);
  assert.ok(usage.calls < items.length / 5);
});

test('批次列表：同一来源只写一次标题，编号不变', () => {
  const list = batchList([msg('甲'), msg('乙'), normalize({ source: 'notify.mail', kind: 'message', value: '丙' })]);
  assert.equal(list, '【notify.im message】\n1. 甲\n2. 乙\n【notify.mail message】\n3. 丙');
});

test('换种说法由模型理解成规则，可整句撤销', async () => {
  const model = new FakeModel(1000, () => '{"rules":[{"route":"now","keyword":"老板"},{"route":"now","keyword":"客户"}]}');
  const agent = new Agent(model);
  const reply = await agent.chat('要是老板或者客户找我就立刻叫我');
  assert.match(reply.text, /老板/);
  assert.equal(agent.rules.all().length, 2);
  await agent.chat('撤销');
  assert.equal(agent.rules.all().length, 0);
});

test('模型给的规则要检查：单字关键词、乱写的动作不生效', () => {
  assert.deepEqual(parseDrafts('{"rules":[{"route":"now","keyword":"的"},{"route":"delete","keyword":"老板"}]}'), []);
  assert.deepEqual(parseDrafts('{"rules":[{"route":"ignore","source":"mail"}]}'), [{ route: 'ignore', source: 'notify.mail' }]);
});

test('回放里的提问都不会被当成规则', () => {
  for (const seed of [1, 2]) {
    for (const item of scenarios(seed)) if (item.type === 'chat') assert.equal(looksLikeRule(item.text), false, item.text);
  }
});

test('静默时段：不急的提醒改汇总，安全告警照常', async () => {
  const agent = new Agent(new FakeModel(1000, answer), { batchWaitMs: 0 });
  agent.hour = () => 23;
  await agent.chat('晚上11点到早上8点别打扰我');
  agent.ingest(msg('急事'));
  agent.ingest(normalize({ source: 'hw.smoke', kind: 'alarm', value: '烟雾' }));
  await agent.drain();
  assert.deepEqual(agent.decisions.map((d) => d.route).sort(), ['digest', 'now']);
});

test('摄像头画面：看图判断、限制频率、图片不入库', async () => {
  const agent = new Agent(new FakeModel(1000, () => '{"summary":"门口有陌生人","route":"now"}'));
  const snap = (id: string) => normalize({ id, source: 'hw.cam', kind: 'snapshot', value: '画面' });
  agent.ingestImage(snap('a'), 'data:image/png;base64,iVBORw0KGgo=');
  agent.ingestImage(snap('b'), 'data:image/png;base64,iVBORw0KGgo=');
  await agent.drain();
  assert.equal(agent.usage.calls, 1);
  const seen = agent.decisions.find((d) => d.event.id === 'a')!;
  assert.equal(seen.route, 'now');
  assert.equal(seen.event.value, '门口有陌生人');
  assert.equal(agent.decisions.find((d) => d.event.id === 'b')!.route, 'log');
});

test('汇总：少的直接列，多的让模型归纳，出错也不丢', async () => {
  const agent = new Agent(new FakeModel(1000, () => '归纳结果'), { batchWaitMs: 0 });
  assert.equal(await agent.summarize(), null);
  await agent.chat('以后周报晚点汇总');
  agent.ingest(msg('周报一'));
  assert.match((await agent.summarize())!, /周报一/);
  assert.equal(agent.usage.calls, 0);
  for (let i = 0; i < 5; i++) agent.ingest(msg(`周报${i}`, `w${i}`));
  assert.equal(await agent.summarize(), '归纳结果');
  const broken = new Agent({ name: 'x', complete: () => Promise.reject(new Error('down')) });
  await broken.chat('以后周报晚点汇总');
  for (let i = 0; i < 5; i++) broken.ingest(msg(`周报${i}`, `b${i}`));
  assert.match((await broken.summarize())!, /周报4/);
});

test('固定句式只接单个对象，复杂说法交给模型', () => {
  assert.deepEqual(parseCommand('日历的事都要马上提醒我'), { type: 'add', route: 'now', source: 'notify.calendar' });
  assert.equal(parseCommand('房东和物业的消息都要立刻通知我'), null);
  assert.ok(looksLikeRule('房东和物业的消息都要立刻通知我'));
  assert.ok(looksLikeRule('孩子学校发来的一定要马上喊我'));
});

test('重启后：没汇总的事还在；没处理完的告警直接提醒，画面不当文字判', async () => {
  const path = `${mkdtempSync(`${tmpdir()}/sg-`)}/e.db`;
  const first = new Store(path);
  const before = new Agent(new FakeModel(1000, answer), {}, first);
  await before.chat('以后周报晚点汇总');
  before.ingest(msg('周报甲', 'r1'));
  // 模拟落盘后、处理前就退出
  first.add(normalize({ id: 'r2', source: 'hw.smoke', kind: 'alarm', value: '烟雾' }));
  first.add(normalize({ id: 'r3', source: 'hw.cam', kind: 'snapshot', value: '画面' }));
  first.close();

  const second = new Store(path);
  const model = new FakeModel(1000, answer);
  const after = new Agent(model, {}, second);
  await after.drain();
  assert.equal(after.decisions.find((d) => d.event.id === 'r2')!.route, 'now');
  assert.equal(after.decisions.find((d) => d.event.id === 'r3')!.route, 'log');
  assert.equal(after.usage.calls, 0);
  assert.match((await after.summarize())!, /周报甲/);
  second.close();
  const third = new Store(path);
  assert.equal(await new Agent(model, {}, third).summarize(), null);
  third.close();
});


const from = (source: string, value: string) => normalize({ id: value, source, kind: 'message', value });

test('urgentHints：只认快开始的日程和正在等人的消息，默认关闭', async () => {
  const yes = [from('notify.calendar', '[日程] 评审会 10分钟后开始'), from('notify.calendar', '[日程] 登机口即将关闭'), from('notify.im', '[同事] 会议室都在等你了'), from('notify.im', '[朋友] 我在楼下等你')];
  const no = [
    from('notify.calendar', '[日程] 90分钟后开始培训'), from('notify.calendar', '[日程] 下周三开始报名'),
    from('notify.mail', '[商城] 活动即将结束'), from('notify.im', '[群] 就等你了'),
    from('notify.im', '[朋友] 等你有空聊'), from('notify.im', '[朋友] 明天我在楼下等你'), from('notify.im', '[朋友] 红包就差你了'),
  ];
  assert.deepEqual(yes.map(isUrgentHint), yes.map(() => true));
  assert.deepEqual(no.map(isUrgentHint), no.map(() => false));
  const on = new Agent(new FakeModel(1000, answer), { urgentHints: true });
  const off = new Agent(new FakeModel(1000, answer));
  on.ingest(yes[0]);
  off.ingest(yes[0]);
  assert.equal(on.decisions[0]?.route, 'now');
  assert.equal(off.decisions.length, 0);
  await off.drain();
});

/** 批量一律放进汇总；单条复查时带“急”的升为立刻 */
const lazy = (messages: Message[]) => {
  if (messages[0].content.includes('编号的一批')) {
    return verdicts(messages, () => 'digest');
  }
  if (messages[0].content.includes('"route"')) return JSON.stringify({ route: messages[1].content.includes('急') ? 'now' : 'ignore' });
  return '好的';
};

test('recheck：只复查带时间或催促的汇总项，只升不降，默认关闭', async () => {
  for (const recheck of [true, false]) {
    const agent = new Agent(new FakeModel(1000, lazy), { recheck });
    for (const v of ['急事', '今天交表', '版本更新']) agent.ingest(msg(v));
    await agent.drain();
    const routes = Object.fromEntries(agent.decisions.map((d) => [d.event.id, d.route]));
    assert.deepEqual(routes, { 急事: recheck ? 'now' : 'digest', 今天交表: 'digest', 版本更新: 'digest' });
    assert.equal(agent.decisions.length, 3);
    assert.equal(agent.usage.calls, recheck ? 3 : 1);
  }
});

test('recheck：聊天能插到复查前面，被打断的复查会重做', async () => {
  const agent = new Agent(new FakeModel(20, lazy), { recheck: true, batchWaitMs: 1 });
  agent.ingest(msg('急事一'));
  agent.ingest(msg('急事二'));
  const done = agent.drain();
  while (agent.usage.calls < 1) await sleep(1);
  await agent.chat('你好');
  assert.equal(agent.decisions.length, 0);
  await done;
  assert.equal(agent.usage.abortedCalls, 1);
  assert.deepEqual(agent.decisions.map((d) => d.route), ['now', 'now']);
});

test('急事边生成边提醒；被聊天打断后，提醒过的不重判', async () => {
  const seen: string[] = [];
  let release!: () => void;
  const first = new Promise<void>((r) => (release = r));
  let batches = 0;
  const model: Model = {
    name: 't',
    async complete({ messages, signal, onText }) {
      const reply = (text: string) => ({ text, promptTokens: 1, completionTokens: 1, firstTokenMs: 1, totalMs: 1 });
      // 打断后只剩一条，走单条判断的提示
      if (messages[0].content.includes('"route"')) {
        seen.push(String(messages[1].content).split('现在这一条：')[1]);
        return reply('{"route":"digest"}');
      }
      if (!messages[0].content.includes('编号的一批')) return reply('好的');
      seen.push(String(messages[1].content));
      if (batches++) return reply('{"1":"digest"}');
      onText!('{"1":"now",');
      release();
      await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
      return reply('');
    },
  };
  const agent = new Agent(model, { batchWaitMs: 5 });
  agent.ingest(msg('甲急'));
  agent.ingest(msg('乙'));
  await first;
  assert.deepEqual(agent.decisions.map((d) => d.route), ['now'], '没等整批写完就提醒了');
  await agent.chat('在吗');
  await agent.drain();
  assert.deepEqual(agent.decisions.map((d) => d.event.value), ['甲急', '乙']);
  assert.ok(!seen[1].includes('甲急'), '重做时不带已经提醒过的');
});

test('刷屏的群不挡别人：后到的单条消息排进下一批最前面', async () => {
  const batches: string[] = [];
  const model = new FakeModel(1000, (messages) => {
    if (messages[0].content.includes('编号的一批')) batches.push(String(messages[1].content));
    return verdicts(messages, () => 'ignore');
  });
  const agent = new Agent(model, { batchWaitMs: 5, batchSize: 3 });
  for (let i = 0; i < 12; i++) agent.ingest(msg(`[群] 闲聊${i}`));
  agent.ingest(msg('[房东] 漏水了'));
  await agent.drain();
  const at = batches.findIndex((b) => b.includes('漏水了'));
  assert.ok(at <= 1 && batches[at].indexOf('漏水了') < batches[at].indexOf('闲聊'), '房东排在群消息前面');
  assert.equal(agent.decisions.length, 13);
});

test('整批回答读不出来时逐条补判，急事照样提醒', async () => {
  const model = new FakeModel(1000, (messages) => {
    if (messages[0].content.includes('编号的一批')) return 'Let me analyze each message';
    return JSON.stringify({ route: String(messages[1].content).split('现在这一条：')[1].includes('急') ? 'now' : 'ignore' });
  });
  const agent = new Agent(model, { batchWaitMs: 5 });
  agent.ingest(msg('甲急'));
  agent.ingest(msg('乙'));
  await agent.drain();
  assert.deepEqual(agent.decisions.map((d) => d.route), ['now', 'digest']);
  assert.equal(agent.usage.failedBatches, 1);
});

test('只有一条时用单条判断的提示，用户规则照样带上', async () => {
  const systems: string[] = [];
  const agent = new Agent(new FakeModel(1000, (messages) => {
    systems.push(String(messages[0].content));
    return '{"route":"ignore"}';
  }), { batchWaitMs: 0 });
  agent.ingest(msg('哈哈'));
  await agent.drain();
  assert.ok(systems[0].includes('"route"') && !systems[0].includes('编号的一批'));
  assert.equal(agent.decisions[0].route, 'ignore');
});
