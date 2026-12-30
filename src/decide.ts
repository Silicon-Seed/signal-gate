// 提示词和结果解析。对照组与我们的程序用同一份背景信息，比较才公平。
import type { SignalEvent } from './event.ts';
import { nowOdds, type Message, type Step } from './model.ts';

export const ROUTES = ['now', 'digest', 'log', 'ignore'] as const;
export type Route = (typeof ROUTES)[number];

export const PERSONA = '用户是一名上班族，白天办公，家里有宠物和几个传感器。';

/** 系统提示的开头。persona 是对用户的描述，换人只换这一句，分类标准不变 */
export function profileOf(persona: string): string {
  return `你是常驻在用户电脑上的个人助理。${persona.trim()}
分类标准：
now=立刻提醒：人身或财产安全、有人正在等用户、几小时内到期且错过有损失；几分钟或几小时内就开始的会议和到点的截止也算；
digest=晚点汇总：和用户有关但不急，例如账单、版本更新、不急的邀约；
log=只记录：传感器和电脑状态的常规读数；
ignore=忽略：广告、闲聊、重复内容。`;
}

export const PROFILE = profileOf(PERSONA);

export function describe(e: SignalEvent): string {
  return `${e.source} ${e.kind} ${e.value ?? ''}${e.unit}`;
}

/** 最近发生过什么。两组都带上，长度上限相同。 */
export function recentContext(recent: SignalEvent[]): string {
  if (!recent.length) return '最近没有其他信号。';
  return '最近的信号：\n' + recent.slice(-20).map((e) => `- ${describe(e)}`).join('\n');
}

export function decisionMessages(e: SignalEvent, recent: SignalEvent[] = [], profile = PROFILE, rulesText = ''): Message[] {
  return [
    { role: 'system', content: `${profile}${rulesText ? `\n用户定的规则：\n${rulesText}` : ''}\n只输出 JSON：{"route":"now|digest|log|ignore","reason":"不超过20字"}` },
    { role: 'user', content: `${recentContext(recent)}\n\n现在这一条：${describe(e)}` },
  ];
}

const senderOf = (e: SignalEvent) => (typeof e.value === 'string' ? /^\[[^\]]{1,20}\]\s*/.exec(e.value)?.[0] : undefined);
const RUN = 3; // 同一发送人连着这么多条，名字只写一次

/** 编号列表；同一来源（刷屏时连同发送人）连着出现时只写一次标题，省掉重复的前缀 */
export function batchList(events: SignalEvent[]): string {
  const out: string[] = [];
  const key = (e: SignalEvent) => `${e.source} ${e.kind} ${senderOf(e) ?? ''}`;
  let heading = '';
  let end = 0, prefix = ''; // 当前这串同一发送人的结束位置和要省掉的名字
  events.forEach((e, i) => {
    if (i >= end) {
      for (end = i + 1; end < events.length && key(events[end]) === key(e); end++);
      prefix = end - i >= RUN ? (senderOf(e) ?? '') : '';
    }
    const next = `${e.source} ${e.kind}${prefix ? `｜${prefix.trim()}` : ''}`;
    if (next !== heading) out.push(`【${(heading = next)}】`);
    out.push(`${i + 1}. ${String(e.value ?? '').slice(prefix.length)}${e.unit}`);
  });
  return out.join('\n');
}

// 只用在攒批上：逐条判断时模型不这样改也不怎么误报，攒批时换成看后果的定义，误打扰少约四成
const NOW_BY_CONSEQUENCE = 'now=立刻提醒（看后果不看语气，半小时内不处理就会）：伤到人或不安全、丢钱丢账号丢东西、让正在等的人干等、错过关门出发作废等时点；';

export function batchMessages(events: SignalEvent[], rulesText = '', profile = PROFILE): Message[] {
  return [
    {
      role: 'system',
      content: `${profile.replace(/now=立刻提醒：.*$/m, NOW_BY_CONSEQUENCE)}${rulesText ? `\n用户定的规则：\n${rulesText}` : ''}
下面是编号的一批信号。按编号逐条给结论，每条都要给。只输出 JSON 对象，键是编号，值是 now/digest/log/ignore，例如 {"1":"ignore","2":"now"}`,
    },
    { role: 'user', content: batchList(events) },
  ];
}

export function imageMessages(e: SignalEvent, dataUrl: string, profile = PROFILE): Message[] {
  return [
    { role: 'system', content: `${profile}\n看这张摄像头画面，只输出 JSON：{"summary":"画面里是什么，不超过30字","route":"now|digest|log|ignore"}` },
    { role: 'user', content: [{ type: 'text', text: `来自 ${e.source} 的画面` }, { type: 'image_url', image_url: { url: dataUrl } }] },
  ];
}

export function digestMessages(events: SignalEvent[], profile = PROFILE): Message[] {
  return [
    { role: 'system', content: `${profile}\n下面是攒下的不急的事。按类别归纳成不超过5条的短清单，不要漏掉任何人和时间，不要编造。` },
    { role: 'user', content: batchList(events) },
  ];
}

export function chatMessages(question: string, context: string, profile = PROFILE): Message[] {
  return [
    { role: 'system', content: `${profile}\n回答用户的问题，简短。${context ? `\n${context}` : ''}` },
    { role: 'user', content: question },
  ];
}

export function parseRoute(text: string): Route | null {
  const found = /"route"\s*:\s*"(now|digest|log|ignore)"/.exec(text);
  return found ? (found[1] as Route) : null;
}

/**
 * 逐条结论。让模型每条都表态，比只让它挑出急的漏得少得多（见 docs/report.md）。
 * 按“编号: 结论”一对对地读，所以半截回答、代码框、后面的解释都不碍事。
 * 一条都读不出来返回 null。漏答或答错的记在 unanswered 里，并先算进汇总，调用方再单条补判，不能悄悄丢掉。
 */
export function parseBatch(text: string, size: number): { now: Set<number>; digest: Set<number>; unanswered: Set<number> } | null {
  const routes = new Map<number, string>();
  for (const [, n, route] of text.matchAll(/"(\d+)"\s*:\s*"(now|digest|log|ignore)"/g)) {
    // 同一个编号只认第一次，边生成边读时提醒过就不会再反悔
    if (!routes.has(Number(n))) routes.set(Number(n), route);
  }
  const now = new Set<number>(), digest = new Set<number>(), unanswered = new Set<number>();
  let answered = 0;
  for (let n = 1; n <= size; n++) {
    const route = routes.get(n);
    if (route) answered++;
    else unanswered.add(n);
    if (route === 'now') now.add(n);
    else if (route === 'digest' || !route) digest.add(n);
  }
  return answered ? { now, digest, unanswered } : null;
}

/**
 * 模型给 now 的把握超过多少就提醒。0.5 等于照它写的结论办。
 * 只有 9B 调低（开发题上漏报少一半多，误打扰多约一倍）；35B 试过，不划算。见 docs/report.md。
 */
export const nowThreshold = (model: string): number => (/Qwen3\.5-9B/i.test(model) ? 0.135 : 0.5);

/** 要马上提醒的编号：模型写了 now 的，加上给 now 的把握过了门槛的 */
export function nowSet(text: string, steps: Step[], size: number, threshold: number): Set<number> {
  const now = parseBatch(text, size)?.now ?? new Set<number>();
  if (threshold < 0.5) for (const [n, p] of nowOdds(steps)) if (n >= 1 && n <= size && p >= threshold) now.add(n);
  return now;
}

/** 结论写完就停笔，免得模型在后面接着解释、白花 Token */
export const BATCH_STOP = ['}'];
