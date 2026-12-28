// 对照组「直接推送」：每条信号调一次模型，聊天和事件排同一个队。
import { decisionMessages, parseRoute, type Route } from '../src/decide.ts';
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
export async function runBaseline(items: Item[], model: Model, concurrency: number, speed = 1): Promise<Result[]> {
  const queue: { item: Item; arrived: number }[] = [];
  const results: Result[] = [];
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
      try {
        const reply = await model.complete(item.type === 'chat'
          ? { messages: [{ role: 'user', content: item.text }], maxTokens: 200 }
          : { messages: decisionMessages(item.event), maxTokens: 80 });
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
