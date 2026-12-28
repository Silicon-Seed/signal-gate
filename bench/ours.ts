// 用我们的程序跑同一份回放。
import { Agent, DEFAULTS, type Options } from '../src/agent.ts';
import type { Model } from '../src/model.ts';
import type { Result } from './baseline.ts';
import type { Item } from './scenarios.ts';

export async function runOurs(items: Item[], model: Model, options: Partial<Options>, speed = 1) {
  const scaled = {
    ...options,
    batchWaitMs: (options.batchWaitMs ?? DEFAULTS.batchWaitMs) / speed,
    busyWaitMs: (options.busyWaitMs ?? DEFAULTS.busyWaitMs) / speed,
    dedupeWindowMs: (options.dedupeWindowMs ?? DEFAULTS.dedupeWindowMs) / speed,
  };
  const agent = new Agent(model, scaled);
  const results: Result[] = [];
  const byId = new Map<string, Item>();
  agent.onDecision = (d) => {
    results.push({ item: byId.get(d.event.id)!, route: d.route, firstTokenMs: d.latencyMs, doneMs: d.latencyMs, reply: null });
  };

  const chats: Promise<void>[] = [];
  const started = performance.now();
  for (const item of items) {
    const wait = (item.at * 1000) / speed - (performance.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (item.type === 'event') {
      byId.set(item.event.id, item);
      agent.ingest(item.event);
    } else {
      chats.push(agent.chat(item.text).then(
        (a) => void results.push({ item, route: null, firstTokenMs: a.firstTokenMs, doneMs: a.totalMs, reply: null }),
        (e: Error) => void results.push({ item, route: null, firstTokenMs: 0, doneMs: 0, reply: null, error: e.message }),
      ));
    }
  }
  await agent.drain();
  await Promise.all(chats);
  return { results, usage: agent.usage };
}
