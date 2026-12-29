// 两个模型各给“件事”标一遍急不急，人只裁决有分歧的，再加随机抽查一批没分歧的。
// 用法：node bench/label.ts run    （需要 MODEL_NAME，每个模型跑一次）
//       node bench/label.ts build  （生成待裁决表格）
//       node bench/label.ts score  （表格填完后算一致率）
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { OpenAIModel } from '../src/model.ts';
import { DEV } from './matters-cases.ts';
import { matterGold, prepare, wilson } from './matters-score.ts';

const SHEET = new URL('../docs/matters-review.csv', import.meta.url);
const KEY = new URL('../data/matters-review-key.json', import.meta.url);
const OUT = new URL('out/', import.meta.url);
const WORD: Record<string, string> = { urgent: '急', not: '不急', either: '两可' };
const SAMPLE = 30;

const matters = prepare(DEV).flatMap((s) =>
  [...new Set(s.events.flatMap((e) => (e.matter ? [e.matter] : [])))].map((id) => {
    const events = s.events.filter((e) => e.matter === id);
    return { id: `${s.name}/${id}`, persona: s.persona, gold: matterGold(events), text: events.map((e) => `${e.time} ${e.text}`).join('；') };
  }));

// 定义照抄 docs/protocol.md
const RULE = `判断一件事急不急。“急”指：在用户下一次自然看消息之前（按 30 分钟算）不处理，就会出现任一后果：有人身体或安全受影响；丢钱、丢账号、丢东西且事后难追回；有具体的人此刻在等用户且等不了；会错过一个时点（关闭、出发、作废）。不看措辞多急，只看后果。
这件事的消息里只要有任何一条到达时需要立刻提醒，就算急。只回答一个词：急、不急、两可。`;

async function run() {
  const name = process.env.MODEL_NAME;
  if (!name) throw new Error('请设置 MODEL_NAME');
  const model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
  const labels: Record<string, string> = {};
  for (const m of matters) {
    const reply = await model.complete({
      messages: [{ role: 'system', content: RULE }, { role: 'user', content: `${m.persona}\n这件事的消息：${m.text}` }],
      maxTokens: 10,
    });
    labels[m.id] = /不急/.test(reply.text) ? '不急' : /两可/.test(reply.text) ? '两可' : /急/.test(reply.text) ? '急' : '读不出';
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(new URL(`labels-${name}.json`, OUT), JSON.stringify(labels, null, 2));
  console.log(JSON.stringify({ model: name, labelled: matters.length, unreadable: Object.values(labels).filter((l) => l === '读不出').length }));
}

/** 固定种子打乱，每次生成同一张表 */
function shuffle<T>(list: T[], seed = 7): T[] {
  const a = [...list];
  let x = seed;
  for (let i = a.length - 1; i > 0; i--) {
    x = (x * 48271) % 2147483647;
    const j = x % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function build() {
  if (existsSync(SHEET)) throw new Error('docs/matters-review.csv 已存在，先移走再生成，免得冲掉已填的答案');
  const files = readdirSync(OUT).filter((f) => f.startsWith('labels-'));
  if (files.length !== 2) throw new Error(`需要两个模型的标注，现在有 ${files.length} 个`);
  const byModel = files.map((f) => JSON.parse(readFileSync(new URL(f, OUT), 'utf8')) as Record<string, string>);
  const all = matters.map((m) => ({ ...m, labels: [WORD[m.gold], ...byModel.map((l) => l[m.id])] }));
  const agreed = all.filter((m) => new Set(m.labels).size === 1);
  const split = all.filter((m) => new Set(m.labels).size > 1);
  const rows = shuffle([...split, ...shuffle(agreed, 11).slice(0, SAMPLE)]);
  const cell = (s: string) => `"${s.replaceAll('"', '""')}"`;
  writeFileSync(SHEET, '\uFEFF' + ['序号,用户,这件事的消息,你的判断（急/不急/两可）', ...rows.map((m, i) => [i + 1, cell(m.persona), cell(m.text), ''].join(','))].join('\n') + '\n');
  mkdirSync(new URL('.', KEY), { recursive: true });
  writeFileSync(KEY, JSON.stringify({ total: all.length, agreed: agreed.length, sources: ['原标注', ...files], rows: rows.map((m) => ({ id: m.id, agreed: new Set(m.labels).size === 1, labels: m.labels })) }, null, 2));
  console.log(JSON.stringify({ total: all.length, agreed: agreed.length, split: split.length, toReview: rows.length }));
}

function score() {
  const { rows, sources } = JSON.parse(readFileSync(KEY, 'utf8')) as { sources: string[]; rows: { id: string; agreed: boolean; labels: string[] }[] };
  const lines = readFileSync(SHEET, 'utf8').trim().split('\n').slice(1);
  // 答案是最后一列；Excel 另存时可能加引号或行尾回车
  const answers = lines.map((l) => l.trim().split(',').at(-1)!.replaceAll('"', '').trim());
  const bad = answers.flatMap((a, i) => (['急', '不急', '两可'].includes(a) ? [] : [i + 1]));
  if (answers.length !== rows.length || bad.length) throw new Error(`还没填完或填法不对，序号：${bad.join('、')}`);
  const sample = rows.map((r, i) => ({ r, a: answers[i] })).filter((x) => x.r.agreed);
  const wrong = sample.filter((x) => x.a !== x.r.labels[0]).length;
  console.log(JSON.stringify({ sampleAgreed: sample.length, humanDisagrees: wrong, errorRate95: wilson(wrong, sample.length) }));
  sources.forEach((source, k) => {
    const split = rows.map((r, i) => ({ r, a: answers[i] })).filter((x) => !x.r.agreed);
    console.log(JSON.stringify({ source, splitRows: split.length, matchesHuman: split.filter((x) => x.r.labels[k] === x.a).length }));
  });
}

const commands: Record<string, () => unknown> = { run, build, score };
await commands[process.argv[2]]!();
