// 让模型给一条事件定去向。
import type { SignalEvent } from './event.ts';
import type { Message } from './model.ts';

export const ROUTES = ['now', 'digest', 'log', 'ignore'] as const;
export type Route = (typeof ROUTES)[number];

const SYSTEM = `你是个人助理的事件分流器。根据一条信号，决定怎么处理，只输出 JSON：{"route":"now|digest|log|ignore","reason":"不超过20字"}
now=立刻提醒（安全、紧急、有明确时限）；digest=晚点汇总；log=只记录；ignore=忽略（广告、重复噪音）。`;

export function decisionMessages(e: SignalEvent): Message[] {
  const { id, privacy, ...visible } = e;
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: JSON.stringify(visible) },
  ];
}

export function parseRoute(text: string): Route | null {
  const found = /"route"\s*:\s*"(now|digest|log|ignore)"/.exec(text);
  return found ? (found[1] as Route) : null;
}
