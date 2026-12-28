// 聊天改规则的准确率。用法：node bench/rules-eval.ts（读 MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY）
// 标准答案在看到模型输出之前写好。判对的条件：动作一致，要求的词都覆盖到，没有多出无关规则。
import { mkdirSync, writeFileSync } from 'node:fs';
import { looksLikeRule, parseDrafts, ruleMessages, type Draft } from '../src/nlrules.ts';
import { OpenAIModel } from '../src/model.ts';
import { parseCommand } from '../src/rules.ts';

type Want = { route: 'now' | 'digest' | 'ignore'; keyword?: string; source?: string };

export const CASES: [string, Want[]][] = [
  ['以后快递的消息马上告诉我', [{ route: 'now', keyword: '快递' }]],
  ['要是老板找我就立刻叫我', [{ route: 'now', keyword: '老板' }]],
  ['只要是妈妈发的都马上提醒我', [{ route: 'now', keyword: '妈妈' }]],
  ['别提醒我闲聊群', [{ route: 'ignore', keyword: '闲聊群' }]],
  ['凡是广告一律忽略', [{ route: 'ignore', keyword: '广告' }]],
  ['邮件以后都晚点汇总给我', [{ route: 'digest', source: 'notify.mail' }]],
  ['群消息都别打扰我了', [{ route: 'ignore', source: 'notify.im' }]],
  ['日历的事都要马上提醒我', [{ route: 'now', source: 'notify.calendar' }]],
  ['从现在起账单类的东西晚点再汇总', [{ route: 'digest', keyword: '账单' }]],
  ['房东和物业的消息都要立刻通知我', [{ route: 'now', keyword: '房东' }, { route: 'now', keyword: '物业' }]],
  ['如果有人提到服务器，马上告诉我', [{ route: 'now', keyword: '服务器' }]],
  ['团建的事不用管，别提醒', [{ route: 'ignore', keyword: '团建' }]],
  ['只有客户相关的才需要立刻提醒我', [{ route: 'now', keyword: '客户' }]],
  ['周报就别单独通知了，攒着汇总', [{ route: 'digest', keyword: '周报' }]],
  ['快递柜的提醒以后忽略掉', [{ route: 'ignore', keyword: '快递柜' }]],
  ['孩子学校发来的一定要马上喊我', [{ route: 'now', keyword: '学校' }]],
  ['邮件里带发票的晚点汇总就行，不要马上提醒', [{ route: 'digest', keyword: '发票', source: 'notify.mail' }]],
  // 下面这些不是在定规则
  ['今天有什么需要我注意的吗？', []],
  ['帮我想三个周末活动', []],
  ['老板刚才找我了吗', []],
  ['提醒事项这个功能是怎么做的？', []],
  ['我都不知道该怎么跟他说', []],
  ['把刚才不急的事给我总结一下', []],
  ['你就告诉我现在几点', []],
];

function correct(got: Draft[], want: Want[]): boolean {
  if (got.length !== want.length) return false;
  return want.every((w) => got.some((g) =>
    g.route === w.route
    && (!w.source || g.source === w.source)
    && (!w.keyword || Boolean(g.keyword && (g.keyword.includes(w.keyword) || w.keyword.includes(g.keyword))))));
}

const name = process.env.MODEL_NAME;
if (!name) throw new Error('请设置 MODEL_NAME');
const model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);

const rows = [];
for (const [said, want] of CASES) {
  // 和程序里走同一条路：固定句式 → 像规则才问模型 → 否则当聊天
  const command = parseCommand(said);
  let got: Draft[] = [];
  let via = '当聊天';
  if (command?.type === 'add') {
    got = [{ route: command.route, keyword: command.keyword, source: command.source }];
    via = '固定句式';
  } else if (!command && looksLikeRule(said)) {
    got = parseDrafts((await model.complete({ messages: ruleMessages(said), maxTokens: 200 })).text);
    via = '模型';
  }
  rows.push({ said, via, got, want, ok: correct(got, want) });
}
const rules = rows.filter((r) => r.want.length);
const chats = rows.filter((r) => !r.want.length);
const summary = {
  model: name,
  rulesCorrect: `${rules.filter((r) => r.ok).length}/${rules.length}`,
  chatsNotMistaken: `${chats.filter((r) => r.ok).length}/${chats.length}`,
  byPattern: rows.filter((r) => r.via === '固定句式').length,
  byModel: rows.filter((r) => r.via === '模型').length,
};
mkdirSync(new URL('out/', import.meta.url), { recursive: true });
writeFileSync(new URL(`out/rules-eval-${Date.now()}.json`, import.meta.url), JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary));
for (const r of rows.filter((x) => !x.ok)) console.log(JSON.stringify(r));
