// 收集开发题上每条消息“now”的概率，之后离线挑门槛。用法：MODEL_NAME=... node bench/calibrate.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { BATCH_STOP, batchMessages, parseBatch } from '../src/decide.ts';
import { normalize } from '../src/event.ts';
import { nowOdds, OpenAIModel } from '../src/model.ts';

const name = process.env.MODEL_NAME!;
const model = new OpenAIModel(process.env.MODEL_BASE_URL!, name, process.env.MODEL_API_KEY);
const rows: { set: number; size: number; urgent: boolean; said: boolean; p: number }[] = [];
for (let set = 1; set <= 6; set++) {
  const file = new URL(set === 1 ? 'blind.json' : `blind${set}.json`, import.meta.url);
  const all = JSON.parse(readFileSync(file, 'utf8')).messages as { source: string; text: string; route: string }[];
  const cases = [...all.filter((m) => m.route === 'now'), ...all.filter((m) => m.route !== 'now')];
  const items = cases.map((_, i) => cases[(i * 7) % cases.length]);
  for (const size of [30, 8]) {
    for (let i = 0; i < items.length; i += size) {
      const group = items.slice(i, i + size);
      const events = group.map((m, n) => normalize({ id: `c${i + n}`, source: `notify.${m.source}`, kind: 'message', value: m.text }));
      const reply = await model.complete({ messages: batchMessages(events), maxTokens: 100 + 20 * group.length, stop: BATCH_STOP, odds: true });
      const parsed = parseBatch(reply.text, group.length);
      const odds = nowOdds(reply.steps ?? []);
      group.forEach((m, n) => rows.push({ set, size, urgent: m.route === 'now', said: parsed?.now.has(n + 1) ?? false, p: odds.get(n + 1) ?? -1 }));
    }
  }
}
mkdirSync(new URL('out/', import.meta.url), { recursive: true });
writeFileSync(new URL(`out/calibrate-${name}.json`, import.meta.url), JSON.stringify(rows));
console.log(JSON.stringify({ model: name, rows: rows.length, noOdds: rows.filter((r) => r.p < 0).length }));
