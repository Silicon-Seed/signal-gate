// 对照组「直接推送」：每条信号调一次模型，聊天和事件排同一个队。
import { chatMessages, decisionMessages, parseRoute, recentContext, type Route } from '../src/decide.ts';
import type { SignalEvent } from '../src/event.ts';
import type { Model, Reply } from '../src/model.ts';
import type { Item } from './scenarios.ts';

export interface Result {
  item: Item;
  route: Route | null;
  firstTokenMs: number; // 从到达算起
  doneMs: number; // 从到达算起
  reply: Reply | null;
  error?: string;
}

/** speed 只压缩信号到达间隔；真模型必须用 1，否则测出的延迟没有意义。 */
export async function runBaseline(items: Item[], model: Model, concurrency: number, speed = 1,
  withContext = true): Promise<Result[]> {
  const queue: { item: Item; arrived: number }[] = [];
  const results: Result[] = [];
  const recent: SignalEvent[] = [];
  let feeding = true;
  let wake: (() => void)[] = [];
  const notify = () => {
    wake.forEach((f) => f());
    wake = [];
  };

  const feed = async () => {
    const started = performance.now();
    for (const item of items) {
      const wait = (item.at * 1000) / speed - (performance.now() - started);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      queue.push({ item, arrived: performance.now() });
      notify();
    }
    feeding = false;
    notify();
  };

  const worker = async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) {
        if (!feeding) return;
        await new Promise<void>((r) => wake.push(r));
        continue;
      }
      const { item, arrived } = next;
      const startedAt = performance.now();
      // 处理到这一条时，已经处理过的最近信号
      const context = withContext ? recent.slice(-20) : [];
      if (item.type === 'event') recent.push(item.event);
      try {
        const reply = await model.complete(item.type === 'chat'
          ? { messages: chatMessages(item.text, recentContext(context)), maxTokens: 200 }
          : { messages: decisionMessages(item.event, context), maxTokens: 80 });
        results.push({
          item,
          reply,
          route: item.type === 'event' ? parseRoute(reply.text) : null,
          firstTokenMs: startedAt - arrived + reply.firstTokenMs,
          doneMs: performance.now() - arrived,
        });
      } catch (err) {
        const waited = performance.now() - arrived;
        results.push({ item, reply: null, route: null, firstTokenMs: waited, doneMs: waited, error: (err as Error).message });
      }
    }
  };

  await Promise.all([feed(), ...Array.from({ length: concurrency }, worker)]);
  return results;
}

export function usageOf(results: Result[]) {
  return {
    calls: results.length,
    promptTokens: results.reduce((n, r) => n + (r.reply?.promptTokens ?? 0), 0),
    completionTokens: results.reduce((n, r) => n + (r.reply?.completionTokens ?? 0), 0),
    abortedCalls: 0,
    wastedTokensEstimate: 0,
    failedBatches: 0,
  };
}
