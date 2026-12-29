// 上限实验：把正确的未了事项清单直接给模型，到底有没有帮助。约定见 docs/protocol.md。
// 用法：MODEL_NAME=... node bench/matters-eval.ts [--file 数据.json] [--fake]
// 四组：关键词规则、逐条判断、现在的攒批判断、攒批 + 正确清单。--fake 只验证流程，准确率没有意义。
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { batchList, batchMessages, decisionMessages, parseBatch, parseRoute, profileOf } from '../src/decide.ts';
import { normalize, type SignalEvent } from '../src/event.ts';
import { FakeModel, OpenAIModel, type Message, type Model } from '../src/model.ts';
import { DEV } from './matters-cases.ts';
import { costOf, loadFile, prepare, scoreTimeline, wilson, type MatterEvent, type Mistake } from './matters-score.ts';

const BATCH = 8;
const ARMS = ['keywords', 'single', 'batch', 'gold-list'] as const;
type Arm = (typeof ARMS)[number];

// 通用的急事词和广告词。按常识写的，不照着题目调
const URGENT = /紧急|马上|立刻|立即|尽快|赶紧|速回|急|催|等你|在等|就差|分钟(内|后)|截止|逾期|过期|作废|关闭|救|危险|报警|着火|起火|漏水|漏电|煤气|受伤|摔|流血|发烧|晕|医院|丢了|被盗|盗刷|异常|冻结|扣款|故障|宕机|打不开|登不上|告警/;
const AD = /优惠|特价|秒杀|促销|折扣|红包|中奖|领取|退订|广告|抢购|满减|会员权益|砍一刀/;
export const keywordAlert = (text: string) => URGENT.test(text) && !AD.test(text);

const LIST_NOTE = `
信号前面可能附有“未了事项”清单：之前收到、还没了结的事，以及是否已经提醒过用户。清单只是背景，不要给清单编号。
新信号如果属于清单里已提醒过的事，而且没有明显升级，不要再放进 now；明显升级了，或者还没提醒过而现在急了，放进 now。`;

/** 从标准答案算出 before 之前还没了结的事。提醒过没有按这一组实际发出的提醒算 */
export function openMatters(events: MatterEvent[], before: number, alerted: Set<number>): string {
  const open = new Map<string, number[]>();
  for (let i = 0; i < before; i++) {
    const { matter, resolve } = events[i];
    if (!matter) continue;
    if (resolve) open.delete(matter);
    else open.set(matter, [...(open.get(matter) ?? []), i]);
  }
  return [...open.values()]
    .map((at) => {
      const items = at.slice(-3).map((i) => `${events[i].time} ${events[i].text}`);
      return `- （${at.some((i) => alerted.has(i)) ? '已提醒过' : '还没提醒过'}）${items.join('；')}`;
    })
    .join('\n');
}

export function listMessages(group: SignalEvent[], list: string, profile: string): Message[] {
  const [system, user] = batchMessages(group, '', profile);
  return [
    { role: 'system', content: `${system.content}${LIST_NOTE}` },
    { role: 'user', content: list ? `未了事项：\n${list}\n\n新到的信号：\n${batchList(group)}` : user.content },
  ];
}

async function main() {
  const { values } = parseArgs({ options: { file: { type: 'string' }, fake: { type: 'boolean', default: false } } });
  let model: Model;
  if (values.fake) model = new FakeModel(1000);
  else {
    const name = process.env.MODEL_NAME;
    if (!name) throw new Error('请设置 MODEL_NAME（只验证流程用 --fake）');
    model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
  }
  const set = values.file ? 'file' : 'dev-synthetic';
  const timelines = values.file ? loadFile(values.file) : prepare(DEV);

  const summaries: Record<string, unknown>[] = [];
  const records: unknown[] = [];
  const failures: string[] = [];
  const cost = {} as Record<Arm, number>;
  let singleTokens = 0;

  for (const arm of ARMS) {
    const total = { urgentMatters: 0, missed: 0, lateOnly: 0, falseAlarms: 0, repeats: 0 };
    let promptTokens = 0, completionTokens = 0, parseFailed = 0;
    for (const s of timelines) {
      const profile = profileOf(s.persona);
      const signals = s.events.map((e, i) =>
        normalize({ id: `m${i}`, source: e.source.includes('.') ? e.source : `notify.${e.source}`, kind: 'message', value: e.text }));
      const alerted = new Set<number>();
      const ask = async (messages: Message[], maxTokens: number, at: number) => {
        const reply = await model.complete({ messages, maxTokens });
        promptTokens += reply.promptTokens;
        completionTokens += reply.completionTokens;
        records.push({ arm, scenario: s.name, at, messages, reply: reply.text });
        return reply.text;
      };
      // 读不出来按没提醒算，但单独记下来，有解析失败的结果不能直接下结论
      const failed = (at: number, text: string) => {
        parseFailed++;
        failures.push(`${arm} 解析失败 ${s.name} 第${at + 1}条起：${text.slice(0, 80)}`);
      };
      if (arm === 'keywords') {
        s.events.forEach((e, i) => keywordAlert(e.text) && alerted.add(i));
      } else if (arm === 'single') {
        for (let i = 0; i < signals.length; i++) {
          const text = await ask(decisionMessages(signals[i], [], profile), 100, i);
          const route = parseRoute(text);
          if (!route) failed(i, text);
          if (route === 'now') alerted.add(i);
        }
      } else {
        for (let i = 0; i < signals.length; i += BATCH) {
          const group = signals.slice(i, i + BATCH);
          const messages = arm === 'batch'
            ? batchMessages(group, '', profile)
            : listMessages(group, openMatters(s.events, i, alerted), profile);
          const text = await ask(messages, 300, i);
          const parsed = parseBatch(text, group.length);
          if (!parsed) failed(i, text);
          for (const n of parsed?.now ?? []) alerted.add(i + n - 1);
        }
      }
      const score = scoreTimeline(s.events, alerted);
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += score[key];
      failures.push(...score.mistakes.map((m: Mistake) => `${arm} ${m.kind} ${s.name} ${m.event.time} ${m.event.text}`));
    }
    const tokens = promptTokens + completionTokens;
    if (arm === 'single') singleTokens = tokens;
    cost[arm] = costOf(total);
    summaries.push({
      model: arm === 'keywords' ? null : model.name, set, arm,
      missed: `${total.missed}/${total.urgentMatters}`,
      missRate: total.urgentMatters ? Number((total.missed / total.urgentMatters).toFixed(3)) : null,
      missRate95: wilson(total.missed, total.urgentMatters).map((x) => Number(x.toFixed(3))),
      falseAlarms: total.falseAlarms, repeats: total.repeats, cost: cost[arm], lateOnly: total.lateOnly,
      promptTokens, completionTokens,
      savingVsSingle: arm === 'keywords' || !singleTokens ? null : Number((1 - tokens / singleTokens).toFixed(3)),
      parseFailed,
    });
    console.log(JSON.stringify(summaries.at(-1)));
  }

  // 停止标准：总代价相对现在的攒批下降不到 30% 就不做清单维护
  const reduction = cost.batch ? (cost.batch - cost['gold-list']) / cost.batch : null;
  summaries.push({
    set, ceilingCostReduction: reduction === null ? null : Number(reduction.toFixed(3)),
    reaches30: reduction !== null && reduction >= 0.3,
    ...(values.fake ? { note: '假模型，数字没有意义' } : values.file ? {} : { note: '仅合成数据' }),
  });
  console.log(JSON.stringify(summaries.at(-1)));

  mkdirSync(new URL('out/', import.meta.url), { recursive: true });
  writeFileSync(new URL(`out/matters-eval-${set}-${values.fake ? 'fake-' : ''}${Date.now()}.json`, import.meta.url), JSON.stringify({ summaries, failures, records }, null, 2));
  console.log(JSON.stringify(failures));
}

if (import.meta.main) await main();
