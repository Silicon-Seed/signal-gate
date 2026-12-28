// 用法：node src/cli.ts [--model fake|openai] [--port 8787] [--host 127.0.0.1] [--macos] [--serial /dev/cu.xxx] [--notify]
//       [--profile 描述用户的文本文件] [--context none|flat|recent|ledger|incremental]
// openai 模式读环境变量：MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { serve } from './adapters/http.ts';
import { watchMac } from './adapters/macos.ts';
import { watchSerial } from './adapters/serial.ts';
import { Agent, type Decision } from './agent.ts';
import { STRATEGIES, type Strategy } from './context.ts';
import { describe, PERSONA, profileOf } from './decide.ts';
import { FakeModel, OpenAIModel, type Model } from './model.ts';
import { Outbox } from './outbox.ts';
import { inQuietHours } from './rules.ts';
import { Store } from './store.ts';

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'fake' },
    port: { type: 'string', default: '8787' },
    host: { type: 'string', default: '127.0.0.1' },
    data: { type: 'string', default: 'data' },
    concurrency: { type: 'string', default: '1' },
    macos: { type: 'boolean', default: false },
    serial: { type: 'string' },
    notify: { type: 'boolean', default: false },
    profile: { type: 'string' }, // 不给就用默认的上班族
    context: { type: 'string', default: 'recent' },
    'digest-minutes': { type: 'string', default: '30' }, // 0 表示不主动汇总
  },
});

let model: Model;
if (values.model === 'openai') {
  const name = process.env.MODEL_NAME;
  if (!name) throw new Error('请设置 MODEL_NAME');
  model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
} else {
  model = new FakeModel();
  console.log('用的是假模型：只能看流程，它不会判断内容。加 --model openai 接真模型。');
}

const context = values.context as Strategy;
if (!STRATEGIES.includes(context)) throw new Error(`--context 只能是 ${STRATEGIES.join('、')}`);
const persona = values.profile ? readFileSync(values.profile, 'utf8').trim() : PERSONA;
if (!persona) throw new Error('--profile 文件是空的');

mkdirSync(values.data, { recursive: true, mode: 0o700 });
const store = new Store(`${values.data}/events.db`);
const agent = new Agent(model, { concurrency: values.concurrency === '2' ? 2 : 1, context, profile: profileOf(persona) }, store);
const rulesFile = `${values.data}/rules.json`;
try {
  agent.rules.load(JSON.parse(readFileSync(rulesFile, 'utf8')));
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
}

const outbox = new Outbox(); // 给 Linger 插件取
agent.onDecision = (d: Decision) => {
  if (d.route !== 'now') return;
  console.log(`\n【提醒】${describe(d.event)}（${d.reason}）`);
  outbox.add(`【提醒】${describe(d.event)}（${d.reason}）`);
  if (values.notify) {
    // 文字作为参数传入，不拼进脚本
    execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "signal-gate"',
      '-e', 'end run', describe(d.event)], () => {});
  }
};

async function chat(text: string): Promise<string> {
  if (text.trim() === '汇总') return (await agent.summarize()) ?? '没有攒下的事。';
  const answer = await agent.chat(text);
  writeFileSync(rulesFile, JSON.stringify(agent.rules, null, 2));
  return answer.text;
}

const server = serve(Number(values.port), values.host, (e) => agent.ingest(e), chat, (e, url) => agent.ingestImage(e, url), (after) => outbox.next(after));
const stops: (() => void)[] = [];
if (values.macos) stops.push(watchMac((e) => agent.ingest(e)));
if (values.serial) stops.push(watchSerial(values.serial, (e) => agent.ingest(e)));
console.log(`接收事件：http://${values.host}:${values.port}/ingest　直接打字聊天；“汇总”看攒下的事；Ctrl+C 退出`);

const every = Number(values['digest-minutes']);
if (every > 0) {
  const timer = setInterval(async () => {
    // 静默时段里不主动打扰，攒到时段结束
    if (inQuietHours(agent.rules.quiet, agent.hour())) return;
    const text = await agent.summarize();
    if (text) {
      console.log(`\n【汇总】\n${text}`);
      outbox.add(`【汇总】\n${text}`);
    }
  }, every * 60_000);
  stops.push(() => clearInterval(timer));
}

const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  if (!line.trim()) return;
  chat(line).then((reply) => console.log(reply), (err: Error) => console.error('回答失败：', err.message));
});
process.on('SIGINT', () => {
  // 没处理完的事件留在库里，下次启动接着做
  stops.forEach((stop) => stop());
  server.close();
  store.close();
  process.exit(0);
});
