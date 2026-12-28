// 规则：不用问模型就能定的事，以及用户用一句话加的要求。
import { describe, type Route } from './decide.ts';
import type { SignalEvent } from './event.ts';

export interface Rule {
  id: number;
  route: Route;
  keyword?: string; // 事件文字里包含
  source?: string; // 来源前缀，例如 notify.
  origin: 'builtin' | 'user';
  text: string; // 给人看的原话
}

/** 安全告警：任何用户规则都盖不掉 */
export function isAlarm(e: SignalEvent): boolean {
  return e.kind === 'alarm';
}

/** 传感器和电脑状态的常规读数，不值得花模型调用 */
export function isRoutine(e: SignalEvent): boolean {
  return ['motion', 'weight', 'app_focus', 'load', 'disk'].includes(e.kind);
}

function matches(rule: Rule, e: SignalEvent): boolean {
  if (rule.source && !e.source.startsWith(rule.source)) return false;
  if (rule.keyword && !describe(e).toLowerCase().includes(rule.keyword.toLowerCase())) return false;
  return Boolean(rule.source || rule.keyword);
}

// 日历：时间紧挨着（N≤60 分钟后、马上、即将），后面跟着开始或关闭
const SOON = /(?:(?<![\d一二两三四五六七八九十百])(?:[1-5]?\d|60|[一两二三四五六七八九十]{1,3})分钟后|马上|即将)[^，。；,;]{0,8}(?:开始|开会|关闭|截止|结束)/;
// 消息：有人此刻在等用户。“等你”后面必须断句，“等你有空”“等你的好消息”不算
const WAITING = /(?:就差|就等|都在等|正在等|在等着?|等着|门口等|门外等|楼下等|外面等)你(?:一个人?)?(?:了|呢|啊)?(?=$|[，。！!,.~～\s])/;
// 群聊、广告、否定、说的是别的时间：一律交给模型
const NOT_NOW = /^\[[^\]]*群|不用|别|没|不必|下次|改天|有空|明天|后天|昨|上次|下个|下周|周[一二三四五六日天末]|[\d一二两三四五六七八九十]点|优惠|红包|秒杀|限时|抢|领取|开黑|组队|拼单|砍/;

/** 不问模型就能认定要马上提醒的两类通知。宁可漏掉，不可乱报 */
export function isUrgentHint(e: SignalEvent): boolean {
  const text = String(e.value ?? '');
  if (e.source === 'notify.calendar') return SOON.test(text);
  return e.source === 'notify.im' && WAITING.test(text) && !NOT_NOW.test(text);
}

/** 带时间或催促字眼，模型放进汇总的话值得单独再问一次。只决定问不问，宽一点没关系 */
export function needsRecheck(e: SignalEvent): boolean {
  return /[\d一二两三四五六七八九十半几]\s*(?:分钟|个?小时|点|[:：]\d)|今天|今晚|下班前|现在|马上|立刻|立即|赶紧|尽快|即将|快点|快来|速回|速来|急|催|等|截止|到期|过期/.test(String(e.value ?? ''));
}

export function inQuietHours(quiet: { from: number; to: number } | null, hour: number): boolean {
  if (!quiet) return false;
  return quiet.from < quiet.to ? hour >= quiet.from && hour < quiet.to : hour >= quiet.from || hour < quiet.to;
}

export class Rules {
  quiet: { from: number; to: number } | null = null;
  private list: Rule[] = [];
  private nextId = 1;

  add(route: Route, match: { keyword?: string; source?: string }, text: string, origin: Rule['origin'] = 'user'): Rule {
    if (!match.keyword && !match.source) throw new Error('规则要有关键词或来源');
    const rule = { id: this.nextId++, route, ...match, origin, text };
    this.list.push(rule);
    return rule;
  }

  /** 撤销最近一句话加的规则（一句话可能加了几条） */
  undo(): Rule[] {
    const last = [...this.list].reverse().find((r) => r.origin === 'user');
    if (!last) return [];
    const removed = this.list.filter((r) => r.origin === 'user' && r.text === last.text);
    this.list = this.list.filter((r) => !removed.includes(r));
    return removed;
  }

  all(): readonly Rule[] {
    return this.list;
  }

  /** 冲突时：用户的 > 内置的；更具体的 > 宽泛的；新的 > 旧的 */
  match(e: SignalEvent): Rule | null {
    const weight = (r: Rule) => (r.origin === 'user' ? 100 : 0) + (r.keyword ? 10 : 0) + (r.source ? 5 : 0);
    const hits = this.list.filter((r) => matches(r, e));
    hits.sort((a, b) => weight(b) - weight(a) || b.id - a.id);
    return hits[0] ?? null;
  }

  asText(): string {
    return this.list.map((r) => `- ${r.text}`).join('\n');
  }

  toJSON(): { rules: Rule[]; quiet: Rules['quiet'] } {
    return { rules: this.list, quiet: this.quiet };
  }

  load(saved: { rules: Rule[]; quiet?: Rules['quiet'] } | Rule[]): void {
    const rules = Array.isArray(saved) ? saved : saved.rules;
    this.quiet = Array.isArray(saved) ? null : saved.quiet ?? null;
    this.list = rules;
    this.nextId = rules.reduce((n, r) => Math.max(n, r.id), 0) + 1;
  }
}

const SOURCES: Record<string, string> = { 邮件: 'notify.mail', 群消息: 'notify.im', 消息: 'notify.im', 日历: 'notify.calendar' };

export type Command =
  | { type: 'add'; route: Route; keyword?: string; source?: string }
  | { type: 'undo' }
  | { type: 'list' }
  | { type: 'why' }
  | { type: 'quiet'; from: number; to: number }
  | { type: 'quiet-off' };

/** 常见说法直接解析，不花模型调用。认不出返回 null，当普通聊天处理。 */
export function parseCommand(input: string): Command | null {
  const text = input.trim().replace(/[。！!.]+$/, '');
  if (/^(撤销|取消)(上一条|刚才的)?(规则)?$/.test(text)) return { type: 'undo' };
  if (/^(规则列表|有哪些规则|看看规则)$/.test(text)) return { type: 'list' };
  if (/^(为什么|为啥)(提醒我)?[？?]?$/.test(text)) return { type: 'why' };

  if (/^(取消|关掉|结束)(静默|免打扰)(时段)?$/.test(text)) return { type: 'quiet-off' };
  const quiet = /^(?:每天)?(晚上|夜里|中午|下午|早上|凌晨)?(\d{1,2})点(?:钟)?(?:到|至)(?:第二天|次日)?(晚上|夜里|中午|下午|早上|凌晨)?(\d{1,2})点(?:钟)?(?:之间)?(?:别|不要|不用)(?:打扰|提醒|吵)(?:我)?$/.exec(text);
  if (quiet) {
    const hour = (part: string | undefined, raw: string) => {
      const h = Number(raw);
      if (part === '晚上' || part === '夜里') return h === 12 ? 0 : h < 12 ? h + 12 : h;
      if (part === '下午') return h < 12 ? h + 12 : h;
      return h % 24;
    };
    const from = hour(quiet[1], quiet[2]);
    const to = hour(quiet[3], quiet[4]);
    return from < 24 && to < 24 && from !== to ? { type: 'quiet', from, to } : null;
  }

  const patterns: [RegExp, Route][] = [
    [/^(?:以后)?(?:别|不要|不用)(?:再)?(?:提醒我|通知我|打扰我)?(?:关于)?(.+?)(?:的(?:事|消息|通知))?(?:了)?$/, 'ignore'],
    [/^(?:以后)?(.+?)(?:的(?:事|消息|通知))?(?:要|请)?(?:马上|立刻|立即)(?:告诉|提醒|通知)我$/, 'now'],
    [/^(?:以后)?(.+?)(?:的(?:事|消息|通知))?(?:晚点|稍后)(?:再)?(?:汇总|告诉我|说)$/, 'digest'],
  ];
  for (const [pattern, route] of patterns) {
    const found = pattern.exec(text);
    if (!found) continue;
    const target = found[1].replace(/^(含有?|包含)/, '').replace(/[“”"「」]/g, '')
      .replace(/都$/, '').replace(/的(事|消息|通知|东西)$/, '').replace(/都$/, '').trim();
    // 只接干净的单个对象；带“和、或”或整个分句的交给模型理解
    if (!target || target.length > 10 || /[，,、和或与跟的]/.test(target)) return null;
    return SOURCES[target] ? { type: 'add', route, source: SOURCES[target] } : { type: 'add', route, keyword: target };
  }
  return null;
}
