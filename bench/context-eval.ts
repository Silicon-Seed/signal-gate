// 几种背景整理方式哪个答得准、哪个省。
// 用法：node bench/context-eval.ts [--heldout] [--budget 2000] [--delta 600] [--fake]
// 用标准路由喂给各种做法，只比整理方式，不掺分类模型的对错。--fake 只验证流程，准确率没有意义。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createContext, STRATEGIES, type ContextLimits } from '../src/context.ts';
import { chatMessages, profileOf } from '../src/decide.ts';
import { FakeModel, OpenAIModel, type Model } from '../src/model.ts';
import { DEV, HELDOUT, timeline, type Question } from './context-cases.ts';

const { values } = parseArgs({
  options: {
    heldout: { type: 'boolean', default: false },
    file: { type: 'string' }, // 外部题目（JSON 里的 scenarios），盲测用
    fake: { type: 'boolean', default: false },
    budget: { type: 'string', default: '2000' },
    delta: { type: 'string', default: '600' },
    busy: { type: 'string', default: '0' }, // 插入多少条不相干的待汇总消息，模拟忙碌的一天
  },
});
const limits: ContextLimits = { budget: Number(values.budget), deltaLimit: Number(values.delta) };

let model: Model;
if (values.fake) model = new FakeModel(1000, () => '不知道');
else {
  const name = process.env.MODEL_NAME;
  if (!name) throw new Error('请设置 MODEL_NAME（只验证流程用 --fake）');
  model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
}

const tidy = (s: string) => s.replace(/\s+/g, '').replace(/：/g, ':').toUpperCase();
function correct(answer: string, { must, mustNot }: Question): boolean {
  const text = tidy(answer);
  const bare = text.replace(/[。.！!“”"]/g, '');
  const has = (w: string) => (w.startsWith('=') ? bare === w.slice(1) : text.includes(tidy(w)));
  return must.every((group) => group.some(has)) && !mustNot.some(has);
}

// 出题方有时把发送人写在“来源.类型”的位置上。只归一格式，不动题目和答案
function external(list: typeof DEV): typeof DEV {
  const fix = (r: (typeof DEV)[number]['rows'][number]): typeof r => {
    const [at, from, value, route] = r;
    if (from.includes(' ')) return r;
    return /^(hw|device)\./.test(from) ? [at, `${from} reading`, value, route] : [at, 'notify.im message', `[${from}] ${value}`, route];
  };
  return list.map((s) => ({ ...s, rows: s.rows.map(fix), noise: s.noise.map(fix) }));
}

const set = values.file ? 'blind' : values.heldout ? 'heldout' : 'dev';
const base: typeof DEV = values.file ? external(JSON.parse(readFileSync(values.file, 'utf8')).scenarios) : values.heldout ? HELDOUT : DEV;
// 均匀插在原有事件之间；发送人各不相同，内容与题目无关
function crowd(list: typeof DEV, count: number): typeof DEV {
  const topics = ['周刊第 N 期已发布', '积分规则第 N 次更新', '问卷 N 有空填一下', '课程第 N 讲已上线', '版本 N 更新说明'];
  return list.map((s) => {
    const times = s.rows.map((r) => r[0]);
    const extra = Array.from({ length: count }, (_, i): (typeof s.rows)[number] =>
      [times[Math.floor((i * times.length) / count)], 'notify.mail message', `[订阅号${i + 1}] ${topics[i % topics.length].replace('N', String(i + 1))}`, 'digest']);
    return { ...s, rows: [...s.rows, ...extra].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) };
  });
}
const busy = Number(values.busy);
const scenarios = busy ? crowd(base, busy) : base;
const records = [];
const summaries = [];
for (const strategy of STRATEGIES) {
  let right = 0, total = 0, tokens = 0, reused = 0, length = 0;
  for (const s of scenarios) {
    const context = createContext(strategy, limits);
    let previous = '';
    for (const d of timeline(s)) {
      context.add(d);
      // 每来一条事件后，背景开头有多少和上一版一样（前缀缓存能用上的部分）
      const next = context.build();
      let same = 0;
      while (same < previous.length && previous[same] === next[same]) same++;
      reused += same;
      length += next.length;
      previous = next;
    }
    const background = context.build();
    for (const question of s.questions) {
      const reply = await model.complete({ messages: chatMessages(question.ask, background, profileOf(s.persona)), maxTokens: 200 });
      const ok = correct(reply.text, question);
      right += Number(ok);
      total++;
      tokens += reply.promptTokens;
      records.push({ strategy, scenario: s.name, ask: question.ask, answer: reply.text, ok, promptTokens: reply.promptTokens, context: background });
    }
  }
  summaries.push({
    model: model.name, set, strategy, ...limits,
    correct: `${right}/${total}`, accuracy: Number((right / total).toFixed(3)),
    avgPromptTokens: Math.round(tokens / total),
    prefixReuse: length ? Number((reused / length).toFixed(3)) : 0,
  });
  console.log(JSON.stringify(summaries.at(-1)));
}

mkdirSync(new URL('out/', import.meta.url), { recursive: true });
writeFileSync(new URL(`out/context-eval-${set}-${values.fake ? 'fake-' : ''}${Date.now()}.json`, import.meta.url), JSON.stringify({ summaries, records }, null, 2));
console.log(JSON.stringify(records.filter((r) => !r.ok).map((r) => `${r.strategy} ${r.scenario}｜${r.ask}｜${r.answer}`)));
