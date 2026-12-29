// 用法：node bench/run.ts --model fake|openai --mode baseline|ours [--concurrency 1] [--seed 1] [--speed 50]
//       拆解实验：--off dedupe,batch,triage,priority；对照组可用 --off context（不带最近信号，更省的对照）
// openai 模式读环境变量：MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULTS, type Options } from '../src/agent.ts';
import { FakeModel, OpenAIModel, type Model } from '../src/model.ts';
import { runBaseline, usageOf } from './baseline.ts';
import { runOurs } from './ours.ts';
import { scenarios } from './scenarios.ts';
import { score } from './score.ts';

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'fake' },
    mode: { type: 'string', default: 'ours' },
    concurrency: { type: 'string', default: '1' },
    speed: { type: 'string', default: '1' },
    seed: { type: 'string', default: '1' },
    off: { type: 'string', default: '' },
    varied: { type: 'boolean', default: false },
    hints: { type: 'boolean', default: false }, // 只对 ours 有效，见 agent.ts
    recheck: { type: 'boolean', default: false },
    'batch-size': { type: 'string' }, // 一批最多几条
    wait: { type: 'string' }, // 攒批最多等多少毫秒
    'busy-wait': { type: 'string' }, // 消息密集时最多等多少毫秒
  },
});
const concurrency = Number(values.concurrency);
const speed = Number(values.speed);
const seed = Number(values.seed);
if (concurrency !== 1 && concurrency !== 2) throw new Error('--concurrency 只能是 1 或 2');
if (!(speed > 0)) throw new Error('--speed 要大于 0');
if (values.mode !== 'baseline' && values.mode !== 'ours') throw new Error('--mode 只能是 baseline 或 ours');

const off = values.off ? values.off.split(',') : [];
const options: Options = { ...DEFAULTS, concurrency, urgentHints: values.hints, recheck: values.recheck };
const fixes = [...(values.hints ? ['hints'] : []), ...(values.recheck ? ['recheck'] : [])];
if (fixes.length && values.mode !== 'ours') throw new Error('--hints 和 --recheck 只能配 --mode ours');
for (const name of off) {
  if (name === 'context' && values.mode === 'baseline') continue;
  if (name === 'dedupe') options.dedupeWindowMs = 0;
  else if (name === 'batch') options.batchSize = 1;
  else if (name === 'triage') options.localTriage = false;
  else if (name === 'priority') options.chatPriority = false;
  else throw new Error(`--off 不认识 ${name}`);
}

let model: Model;
if (values.model === 'fake') {
  model = new FakeModel(speed);
} else if (values.model === 'openai') {
  if (speed !== 1) throw new Error('真模型只能用 --speed 1');
  const name = process.env.MODEL_NAME;
  if (!name) throw new Error('请设置 MODEL_NAME');
  model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
  // 热身：模型第一次请求要加载权重，不算进成绩
  await model.complete({ messages: [{ role: 'user', content: '你好' }], maxTokens: 5 });
} else {
  throw new Error('--model 只能是 fake 或 openai');
}

const items = scenarios(seed, { varied: values.varied });
if (values['batch-size'] !== undefined) options.batchSize = Number(values['batch-size']);
if (values.wait !== undefined) options.batchWaitMs = Number(values.wait);
if (values['busy-wait'] !== undefined) options.busyWaitMs = Number(values['busy-wait']);
let run;
if (values.mode === 'baseline') {
  const results = await runBaseline(items, model, concurrency, speed, !off.includes('context'));
  run = { results, usage: usageOf(results) };
} else {
  run = await runOurs(items, model, options, speed);
}

const summary = { mode: values.mode, off, fixes, varied: values.varied, batchWaitMs: values.mode === 'ours' ? options.batchWaitMs : null, busyWaitMs: values.mode === 'ours' ? options.busyWaitMs : null, batchSize: values.mode === 'ours' ? options.batchSize : null, model: model.name, concurrency, speed, seed, ...score(run.results, run.usage) };
mkdirSync(new URL('out/', import.meta.url), { recursive: true });
const tag = [values.mode, ...off.map((o) => `no-${o}`), ...fixes, ...(values.varied ? ['varied'] : []), `w${options.batchWaitMs}`, `n${options.batchSize}`, `b${options.busyWaitMs}`, `s${seed}`, `c${concurrency}`, model.name].join('-').replace(/[^\w.-]/g, '_');
const file = new URL(`out/${tag}-${Date.now()}.json`, import.meta.url);
writeFileSync(file, JSON.stringify({ summary, results: run.results }, null, 2));
// 假模型不做判断，打印它的漏报和延迟只会让人误会，所以只报流程本身的数
console.log(model.name === 'fake'
  ? `${summary.mode === 'ours' ? '本项目' : '对照组'}：${summary.events} 条信号，${summary.chats} 次提问，调用模型 ${summary.modelCalls} 次，出错 ${summary.errors} 次`
  : JSON.stringify(summary));
if (summary.errors) console.log(`警告：有 ${summary.errors} 次请求出错，这组结果不能用。`);
if (model.name === 'fake') console.log('（假模型只检查流程能跑通；准确度、延迟和 Token 要接真模型看，见 docs/evaluation.md）');
