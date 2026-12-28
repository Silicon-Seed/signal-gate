// 一分钟演示：按时间放一段故事，看程序怎么处理。
// 默认用假模型（只演示流程）；接真模型：MODEL_NAME=… node demo.ts
import { setTimeout as sleep } from 'node:timers/promises';
import { Agent } from './src/agent.ts';
import { describe } from './src/decide.ts';
import { normalize } from './src/event.ts';
import { FakeModel, OpenAIModel, type Message } from './src/model.ts';

/** 假模型按关键词装作判断，只为让演示看得出流程 */
function pretend(messages: Message[]): string {
  if (messages[0].content.includes('处理规则')) return '{"rules":[{"route":"now","keyword":"房东"}]}';
  if (!messages[0].content.includes('编号的一批')) return '（假模型的回答）刚才有一条门没锁好的消息，先看它。';
  const lines = messages[1].content.split('\n').filter((l) => /^\d+\./.test(l));
  const pick = (re: RegExp) => lines.filter((l) => re.test(l)).map((l) => parseInt(l, 10));
  return JSON.stringify({ now: pick(/没锁|会议室/), digest: pick(/账单|周报/) });
}

const name = process.env.MODEL_NAME;
const model = name
  ? new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY)
  : new FakeModel(3, pretend);
const agent = new Agent(model);
const started = performance.now();
const at = () => `${((performance.now() - started) / 1000).toFixed(1).padStart(5)}s`;
const MARK = { now: '🔔 立刻提醒', digest: '📥 晚点汇总', log: '   只记录', ignore: '   忽略' };
const counts = { now: 0, digest: 0, log: 0, ignore: 0 };
agent.onDecision = (d) => {
  counts[d.route]++;
  if (d.route === 'now' || d.route === 'digest') console.log(`${at()} ${MARK[d.route]}：${d.event.value}（${d.reason}）`);
};

let total = 0;
const send = (source: string, kind: string, value: string | number) => {
  total++;
  agent.ingest(normalize({ id: `demo${total}`, source, kind, value }));
};
const say = async (text: string) => {
  console.log(`${at()} 你：${text}`);
  const reply = await agent.chat(text);
  console.log(`${at()} 助理（${(reply.firstTokenMs / 1000).toFixed(1)}s 开始回）：${reply.text}`);
};

console.log(name ? `模型：${name}` : '假模型：只演示流程，判断是写死的。');
console.log('\n—— 传感器和日常消息');
for (let i = 0; i < 5; i++) send('hw.pir', 'motion', 1);
send('notify.mail', 'message', '上月水电账单已出');
await sleep(1500);

console.log('\n—— 群里刷屏，里面混着要紧事');
for (let i = 0; i < 60; i++) {
  send('notify.im', 'message', `[闲聊群] ${['哈哈哈', '收到', '+1', '中午吃什么'][i % 4]}`);
  if (i === 20) send('notify.im', 'message', '[家人] 门没锁好，快看一下');
  if (i === 40) send('notify.im', 'message', '[同事] 客户现在就在会议室等你');
  if (i === 30) void say('现在有什么要紧事？');
  await sleep(50);
}
await sleep(2000);

console.log('\n—— 用一句话改规则');
await say('要是房东找我就立刻叫我');
send('notify.im', 'message', '[房东] 明天上午来看一下水管');
await sleep(300);
await say('为什么');

console.log('\n—— 安全告警不经过模型');
send('hw.smoke', 'alarm', '厨房烟雾报警');
await agent.drain();

console.log(`\n共 ${total} 条信号，调用模型 ${agent.usage.calls} 次（逐条调用至少要 ${total} 次）。`);
console.log(`处理结果：提醒 ${counts.now}，汇总 ${counts.digest}，记录 ${counts.log}，忽略 ${counts.ignore}。`);
