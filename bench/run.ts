// 用法：node bench/run.ts --model fake|openai [--concurrency 1] [--speed 50] [--seed 1]
// openai 模式读环境变量：MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { FakeModel, OpenAIModel, type Model } from '../src/model.ts';
import { runBaseline } from './baseline.ts';
import { scenarios } from './scenarios.ts';
import { score } from './score.ts';

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'fake' },
    concurrency: { type: 'string', default: '1' },
    speed: { type: 'string', default: '1' },
    seed: { type: 'string', default: '1' },
  },
});
const concurrency = Number(values.concurrency);
const speed = Number(values.speed);
if (![1, 2].includes(concurrency)) throw new Error('--concurrency 只能是 1 或 2');
if (!(speed > 0)) throw new Error('--speed 要大于 0');

let model: Model;
if (values.model === 'fake') {
  model = new FakeModel(speed);
} else if (values.model === 'openai') {
  if (speed !== 1) throw new Error('真模型只能用 --speed 1');
  const name = process.env.MODEL_NAME;
  if (!name) throw new Error('请设置 MODEL_NAME');
  model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
} else {
  throw new Error('--model 只能是 fake 或 openai');
}

// 热身：模型第一次请求要加载权重，不算进成绩
if (values.model === 'openai') await model.complete({ messages: [{ role: 'user', content: '你好' }], maxTokens: 5 });

const results = await runBaseline(scenarios(Number(values.seed)), model, concurrency, speed);
const summary = { mode: 'baseline', model: model.name, concurrency, speed, seed: Number(values.seed), ...score(results) };
mkdirSync(new URL('out/', import.meta.url), { recursive: true });
const file = new URL(`out/baseline-${model.name.replace(/[^\w.-]/g, '_')}-c${concurrency}-${Date.now()}.json`, import.meta.url);
writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
console.log(summary);
if (model.name === 'fake') console.log('注意：假模型只用来检查流程，延迟、Token 和准确度都不是实验结果。');
console.log(`明细：${file.pathname}`);
