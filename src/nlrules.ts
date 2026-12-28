// 固定句式认不出时，让模型把一句话变成规则。模型的输出要逐项检查后才生效。
import type { Route } from './decide.ts';
import type { Message } from './model.ts';

export interface Draft {
  route: Route;
  keyword?: string;
  source?: string;
}

const SOURCES: Record<string, string> = { mail: 'notify.mail', im: 'notify.im', calendar: 'notify.calendar' };
const ROUTES = ['now', 'digest', 'log', 'ignore'];

/** 只有看起来像是在定规矩的话才去问模型，普通提问不受影响 */
export function looksLikeRule(text: string): boolean {
  if (/[?？吗呢]\s*$/.test(text.trim())) return false;
  return /(提醒|通知|打扰|汇总|告诉我|忽略|静音|屏蔽|别管|不用管|叫我|喊我)/.test(text)
    && /(以后|别|不要|不用|只要|只有|如果|要是|凡是|从现在|一律|一定|马上|立刻|立即|晚点|都|就)/.test(text);
}

export function ruleMessages(text: string): Message[] {
  return [
    {
      role: 'system',
      content: `把用户的一句话变成消息处理规则。只输出 JSON：{"rules":[{"route":"now|digest|ignore","keyword":"","source":""}]}
route：now=马上提醒，digest=晚点汇总，ignore=不要打扰。
keyword：消息里会原样出现的短词（人名、事物），没有就留空。一句话提到几个对象就写几条。
source：只在用户指明渠道时填 mail（邮件）、im（聊天消息、群消息）、calendar（日历），否则留空。
“不用管、别管”就是 ignore。“晚点说就行，不要马上提醒”这类后半句只是补充说明，不要另写一条。
keyword 和 source 至少填一个。如果这句话不是在定规则，输出 {"rules":[]}。`,
    },
    { role: 'user', content: text },
  ];
}

export function parseDrafts(reply: string): Draft[] {
  const found = /\{[\s\S]*\}/.exec(reply);
  if (!found) return [];
  let list: unknown;
  try {
    list = JSON.parse(found[0]).rules;
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: Draft[] = [];
  for (const item of list.slice(0, 5)) {
    const route = String(item?.route) as Route;
    const keyword = typeof item?.keyword === 'string' ? item.keyword.trim() : '';
    const source = SOURCES[String(item?.source)];
    // 一个字的关键词太容易误伤
    const usable = keyword.length >= 2 && keyword.length <= 20 ? keyword : undefined;
    if (!ROUTES.includes(route) || (!usable && !source)) continue;
    out.push({ route, ...(usable ? { keyword: usable } : {}), ...(source ? { source } : {}) });
  }
  return out;
}
