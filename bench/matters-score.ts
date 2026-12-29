// 按“件事”计分，算法见 docs/protocol.md。这里不调模型。
import { readFileSync } from 'node:fs';

export type Gold = 'urgent' | 'not' | 'either';

export interface MatterEvent {
  time: string; // HH:MM 或 YYYY-MM-DD HH:MM
  source: string;
  text: string;
  matter: string | null; // null = 噪音，不属于任何事
  gold: Gold;
  escalate?: boolean; // 这件事在这一条明显升级
  resolve?: boolean; // 这件事到这一条了结
}

export interface Timeline {
  name: string;
  persona: string;
  events: MatterEvent[];
}

const TIME = /^(\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}$/;

/** 检查格式并按时间排好（同一时间保持原顺序） */
export function prepare(list: Timeline[]): Timeline[] {
  if (!Array.isArray(list) || !list.length) throw new Error('没有时间线');
  return list.map((s) => {
    for (const [i, e] of s.events.entries()) {
      const bad = (why: string) => new Error(`${s.name} 第 ${i + 1} 条：${why}`);
      if (!TIME.test(e.time)) throw bad(`时间格式不对 ${e.time}`);
      if (!e.source || !e.text) throw bad('缺来源或内容');
      if (!['urgent', 'not', 'either'].includes(e.gold)) throw bad(`标注不认识 ${e.gold}`);
      if (e.gold === 'urgent' && !e.matter) throw bad('急的消息必须写事项编号');
    }
    return { ...s, events: [...s.events].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)) };
  });
}

export function loadFile(path: string): Timeline[] {
  return prepare(JSON.parse(readFileSync(path, 'utf8')).scenarios);
}

/** 一件事里只要有一条急就是急事；否则有两可就是两可 */
export function matterGold(events: MatterEvent[]): Gold {
  return events.some((e) => e.gold === 'urgent') ? 'urgent' : events.some((e) => e.gold === 'either') ? 'either' : 'not';
}

export interface Mistake {
  kind: '漏报' | '误打扰' | '重复打扰';
  event: MatterEvent; // 漏报时是这件事第一条急的消息
}

export interface Score {
  urgentMatters: number;
  missed: number;
  lateOnly: number; // 只在不急的消息上提醒过的急事（按约定不算漏报，单独列出来看）
  falseAlarms: number;
  repeats: number;
  mistakes: Mistake[];
}

/** events 是一条排好序的时间线，alerted 是其中提醒过用户的下标 */
export function scoreTimeline(events: MatterEvent[], alerted: Set<number>): Score {
  const score: Score = { urgentMatters: 0, missed: 0, lateOnly: 0, falseAlarms: 0, repeats: 0, mistakes: [] };
  const matters = new Map<string, number[]>();
  events.forEach((e, i) => {
    if (e.matter) matters.set(e.matter, [...(matters.get(e.matter) ?? []), i]);
    else if (e.gold === 'not' && alerted.has(i)) {
      score.falseAlarms++;
      score.mistakes.push({ kind: '误打扰', event: e });
    }
  });
  for (const at of matters.values()) {
    const gold = matterGold(at.map((i) => events[i]));
    if (gold === 'either') continue; // 两可不计分
    const hits = at.filter((i) => alerted.has(i));
    if (gold === 'not') {
      // 不急的事每提醒一次记一次误打扰，不再另记重复
      score.falseAlarms += hits.length;
      score.mistakes.push(...hits.map((i): Mistake => ({ kind: '误打扰', event: events[i] })));
      continue;
    }
    score.urgentMatters++;
    if (!hits.length) {
      score.missed++;
      score.mistakes.push({ kind: '漏报', event: events[at.find((i) => events[i].gold === 'urgent')!] });
      continue;
    }
    if (hits.every((i) => events[i].gold === 'not')) score.lateOnly++;
    for (let n = 1; n < hits.length; n++) {
      // 上次提醒之后（含这一条）有明显升级就不扣；两可的消息不计分
      const escalated = at.some((i) => i > hits[n - 1] && i <= hits[n] && events[i].escalate);
      if (escalated || events[hits[n]].gold === 'either') continue;
      score.repeats++;
      score.mistakes.push({ kind: '重复打扰', event: events[hits[n]] });
    }
  }
  return score;
}

export const costOf = (s: { missed: number; falseAlarms: number; repeats: number }) => 10 * s.missed + s.falseAlarms + s.repeats;

/** 95% Wilson 区间 */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (mid - half) / d), Math.min(1, (mid + half) / d)];
}
