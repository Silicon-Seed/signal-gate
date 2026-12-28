// 一键复现：测试 → 演示 → 同一段测试回放上跑“直接推送”对照和本项目 → 打印对比表。
// 不设环境变量时用假模型，只证明流程能跑；设 MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY 才是实验。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const real = Boolean(process.env.MODEL_NAME);
const node = (...args) => execFileSync(process.execPath, args, { stdio: 'inherit' });
const step = (title) => console.log(`\n=== ${title}`);

step('1/4 单元测试');
execFileSync(process.execPath, ['--test', ...readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`)], { stdio: 'inherit' });

step('2/4 演示');
node('demo.ts');

step(`3/4 对照实验（${real ? `真模型 ${process.env.MODEL_NAME}` : '假模型，只走流程'}）`);
mkdirSync('bench/out', { recursive: true });
const before = new Set(readdirSync('bench/out'));
const common = ['--model', real ? 'openai' : 'fake', '--seed', '2', ...(real ? [] : ['--speed', '20'])];
for (const variant of [[], ['--varied']]) {
  node('bench/run.ts', ...common, '--mode', 'baseline', '--off', 'context', ...variant);
  node('bench/run.ts', ...common, '--mode', 'ours', ...variant);
}

step('4/4 对比表');
const made = readdirSync('bench/out').filter((f) => !before.has(f) && f.endsWith('.json')).map((f) => `bench/out/${f}`);
if (real) node('bench/report.ts', ...made);
else console.log('假模型的延迟、Token 和准确度没有意义，不出对比表。接真模型后再运行本命令。');
