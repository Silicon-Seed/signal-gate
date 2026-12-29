// 找一个“攒批省 Token、又不漏急事”的办法。只用开发题（前两套盲测），不碰第三套。
// 用法：MODEL_NAME=... node bench/recall-lab.ts [变体名 ...]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { batchList, batchMessages, decisionMessages, parseBatch, parseRoute, PROFILE } from '../src/decide.ts';
import { normalize, type SignalEvent } from '../src/event.ts';
import { OpenAIModel, type Message } from '../src/model.ts';

type Item = { urgent: boolean; event: SignalEvent };
// --pool=文件名 只跑指定的一套
const only = process.argv.find((a) => a.startsWith('--pool='))?.slice(7);
const pool = (only ? [only] : ['blind.json', 'blind2.json', 'blind3.json', 'blind4.json', 'blind5.json']).flatMap((f) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8')).messages) as { source: string; text: string; route: string }[];
const items: Item[] = pool.map((_, i) => pool[(i * 37) % pool.length /* 37 与总数互质 */]).map((m, i) => ({
  urgent: m.route === 'now',
  event: normalize({ id: `r${i}`, source: `notify.${m.source}`, kind: 'message', value: m.text }),
}));

const name = process.env.MODEL_NAME!;
const model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
let tokens = 0;
let shown = 0;
let misaligned = 0;
const ask = async (messages: Message[], maxTokens = 300) => {
  const r = await model.complete({ messages, maxTokens });
  if (process.env.SHOW && shown++ < 1) console.log(JSON.stringify({ label: 'sample', completionTokens: r.completionTokens, items: String(messages[1].content).split('\n').filter((l) => /^\d/.test(l)).length, reply: r.text.slice(0, 160) }));
  tokens += r.promptTokens + r.completionTokens;
  return r.text;
};

const LOSS = '半小时内不处理会出这些事的才算要立刻提醒：有人身体或安全受影响；丢钱、丢账号、丢东西且难追回；有人此刻在等用户；错过关闭、出发或作废的时点。不看语气急不急，只看后果。';
const withSystem = (m: Message[], f: (s: string) => string): Message[] => [{ ...m[0], content: f(String(m[0].content)) }, ...m.slice(1)];
const numbers = (text: string, key: string, size: number) => {
  const found = new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`).exec(text);
  return new Set((found?.[1].match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= size));
};

/** 每个变体收一批，返回要立刻提醒的下标（从 0 起） */
type Variant = (group: Item[]) => Promise<boolean[]>;
const batch = (edit: (s: string) => string = (s) => s): Variant => async (group) => {
  const p = parseBatch(await ask(withSystem(batchMessages(group.map((g) => g.event)), edit)), group.length);
  return group.map((_, i) => p?.now.has(i + 1) ?? false);
};
const second = (first: Variant, prompt: string): Variant => async (group) => {
  const now = await first(group);
  const rest = group.map((g, i) => ({ g, i })).filter((x) => !now[x.i]);
  if (!rest.length) return now;
  const text = await ask([
    { role: 'system', content: `${PROFILE.split('\n')[0]}\n${prompt}\n只输出 JSON：{"now":[]}` },
    { role: 'user', content: batchList(rest.map((x) => x.g.event)) },
  ]);
  for (const n of numbers(text, 'now', rest.length)) now[rest[n - 1].i] = true;
  return now;
};
const one = async (e: SignalEvent) => parseRoute(await ask(decisionMessages(e), 100)) === 'now';

const perItem = (format: string, route: (v: unknown) => unknown): Variant => async (group) => {
  const messages = withSystem(batchMessages(group.map((g) => g.event)), (s) => s.replace(/只输出 JSON，列出.*$/s, format));
  const found = /\{[\s\S]*\}/.exec(await ask(messages, 100 + 20 * group.length));
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(found?.[0] ?? '{}'); } catch {}
  return group.map((_, i) => route(json[String(i + 1)]) === 'now');
};

const reformat = (group: Item[], format: string) =>
  withSystem(batchMessages(group.map((g) => g.event)), (s) => s.replace(/按编号逐条给结论.*$/s, format));
const partition = (format: string): Variant => async (group) => {
  const now = numbers(await ask(reformat(group, format), 100 + 8 * group.length), 'now', group.length);
  return group.map((_, i) => now.has(i + 1));
};
const codes = (format: string): Variant => async (group) => {
  const text = await ask(reformat(group, format), 100 + 12 * group.length);
  return group.map((_, i) => new RegExp(`"${i + 1}"\\s*:\\s*"n"`).test(text));
};

const VARIANTS: Record<string, Variant> = {
  single: async (group) => { const out = []; for (const g of group) out.push(await one(g.event)); return out; },
  now: batch(),
  loss: batch((s) => `${s}\n${LOSS}`),
  'loss-doubt': batch((s) => `${s}\n${LOSS}\n拿不准的放进 now。`),
  doubt: batch((s) => `${s}\n拿不准是 now 还是 digest 时，写 now。`),
  old: batch((s) => s.replace(/now=立刻提醒（看后果.*$/m, 'now=立刻提醒：人身或财产安全、有人正在等用户、几小时内到期且错过有损失；几分钟或几小时内就开始的会议和到点的截止也算；')),
  merged: batch((s) => s.replace(/now=立刻提醒：.*$/m, 'now=立刻提醒（看后果不看语气，半小时内不处理就会）：伤到人或不安全、丢钱丢账号丢东西、让正在等的人干等、错过关门出发作废等时点；')),
  'short-loss': batch((s) => `${s}\n看后果不看语气：会伤人、丢钱丢号、让人干等或错过时点的是 now。`),
  'two-pass': second(batch(), `下面的信号刚被判为不用立刻提醒，请复查有没有判漏的。${LOSS}没有就返回空。`),
  'loss-two-pass': second(batch((s) => `${s}\n${LOSS}`), `下面的信号刚被判为不用立刻提醒，请复查有没有判漏的。${LOSS}没有就返回空。`),
  'digest-single': async (group) => {
    const p = parseBatch(await ask(batchMessages(group.map((g) => g.event))), group.length);
    const out = [];
    for (const [i, g] of group.entries()) out.push(p?.now.has(i + 1) ? true : p?.digest.has(i + 1) ? await one(g.event) : false);
    return out;
  },
  'per-item': perItem('按编号逐条给结论，每条都要给。只输出 JSON 对象，键是编号，值是 now/digest/log/ignore，例如 {"1":"ignore","2":"now"}', (v) => v),
  'per-item-why': perItem('按编号逐条处理，每条都要给：先用不超过8个字写出半小时不处理的后果（没有写无），再给结论 now/digest/log/ignore。只输出 JSON 对象，例如 {"1":["无","ignore"],"2":["赶不上车","now"]}', (v) => (Array.isArray(v) ? v[1] : v)),
  'loss-per-item-why': perItem(`${LOSS}\n按编号逐条处理，每条都要给：先用不超过8个字写出半小时不处理的后果（没有写无），再给结论 now/digest/log/ignore。只输出 JSON 对象，例如 {"1":["无","ignore"],"2":["赶不上车","now"]}`, (v) => (Array.isArray(v) ? v[1] : v)),
  'all-now-first': partition('把每个编号恰好放进一类，一个都不能漏。只输出 JSON：{"now":[],"digest":[],"ignore":[]}'),
  'all-now-last': partition('把每个编号恰好放进一类，一个都不能漏。只输出 JSON：{"ignore":[],"digest":[],"now":[]}'),
  letters: codes('按编号逐条给结论，每条都要给。n=立刻提醒，d=晚点汇总，x=忽略或只记录。只输出 JSON，例如 {"1":"x","2":"n"}'),
  lines: async (group) => {
    const text = await ask(reformat(group, '按编号逐条给结论，每条都要给。每条一行，写成“编号 结论”，结论是 now/digest/log/ignore，不要别的内容。例如：\n1 ignore\n2 now'), 100 + 12 * group.length);
    const now = new Set([...text.matchAll(/^\s*(\d+)\D{0,3}?(now|digest|log|ignore)/gm)].filter((m) => m[2] === 'now').map((m) => Number(m[1])));
    return group.map((_, i) => now.has(i + 1));
  },
  compact: perItem('按编号逐条给结论，每条都要给。只输出 JSON 对象，键是编号，值是 now/digest/log/ignore，写成一行、不要空格，例如 {"1":"ignore","2":"now"}', (v) => v),
  array: async (group) => {
    const text = await ask(reformat(group, `按编号顺序逐条给结论，每条都要给，一共 ${group.length} 个。只输出 JSON 数组，每个元素是 now/digest/log/ignore，例如 ["ignore","now"]`), 100 + 12 * group.length);
    const words = [...text.matchAll(/"(now|digest|log|ignore)"/g)].map((m) => m[1]);
    if (words.length !== group.length) misaligned++;
    return group.map((_, i) => words[i] === 'now');
  },
  mini: async (group) => {
    const out = [];
    for (const g of group) out.push(/是/.test(await ask([{ role: 'system', content: `${LOSS}用户是上班族。这条要立刻提醒吗？只答是或否。` }, { role: 'user', content: String(g.event.value) }], 4)));
    return out;
  },
};

// --size=N 每批条数，默认 8
const SIZE = Number(process.argv.find((a) => a.startsWith('--size='))?.slice(7) ?? 8);
const wanted = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const all: Record<string, unknown>[] = [];
for (const [label, variant] of Object.entries(VARIANTS)) {
  if (wanted.length && !wanted.includes(label)) continue;
  tokens = 0;
  let missed = 0, falseAlarm = 0;
  const wrong: string[] = [];
  for (let i = 0; i < items.length; i += SIZE) {
    const group = items.slice(i, i + SIZE);
    const now = await variant(group);
    group.forEach((g, n) => {
      if (g.urgent && !now[n]) { missed++; wrong.push(`漏 ${g.event.value}`); }
      if (!g.urgent && now[n]) { falseAlarm++; wrong.push(`误 ${g.event.value}`); }
    });
  }
  const urgent = items.filter((x) => x.urgent).length;
  console.log(JSON.stringify({ model: name, label, size: SIZE, misaligned, missed: `${missed}/${urgent}`, falseAlarm: `${falseAlarm}/${items.length - urgent}`, tokensPerItem: Math.round(tokens / items.length) }));
  all.push({ label, wrong });
}
mkdirSync(new URL('out/', import.meta.url), { recursive: true });
writeFileSync(new URL(`out/recall-lab-${name}-${Date.now()}.json`, import.meta.url), JSON.stringify(all, null, 2));
