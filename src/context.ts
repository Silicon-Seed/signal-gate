// 聊天时带给模型的背景。几种整理方式同一个接口，好放在一起对比；都是固定算法，不多调模型。
import { describe, type Route } from './decide.ts';
import type { SignalEvent } from './event.ts';

export interface Decided {
  event: SignalEvent;
  route: Route;
  time: number; // 毫秒时间戳
}

export interface ContextBuilder {
  add(d: Decided): void;
  build(pending?: SignalEvent[]): string; // pending：收到了还没判断的
}

export const STRATEGIES = ['none', 'flat', 'recent', 'ledger', 'incremental'] as const;
export type Strategy = (typeof STRATEGIES)[number];

export interface ContextLimits {
  budget?: number; // 背景最多多少字（recent 按条数限制，不看这个）
  deltaLimit?: number; // incremental 追加部分超过这么多字就重新整理
}

const BUDGET = 2000;
const DELTA_LIMIT = 600;
const MAX_ITEMS = 6; // 台账里每个话题最多留几条不同的话
const MAX_THREADS = 200; // 常驻运行时台账最多记多少个话题
const EMPTY = '最近没有要紧的信号。';

const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);
const mark = (route: Route) => (route === 'now' ? '【要紧】' : '');
const isSensor = (e: SignalEvent) => e.source.startsWith('hw.') || e.source.startsWith('device.');
const valueOf = (e: SignalEvent) => `${e.value ?? ''}${e.unit}`;

/** 话题：开头的“[张三]”，没有就用来源和类型 */
export function threadOf(e: SignalEvent): { key: string; text: string } {
  const found = typeof e.value === 'string' ? /^\[([^\]]{1,20})\]\s*/.exec(e.value) : null;
  return found ? { key: found[1], text: `${(e.value as string).slice(found[0].length)}${e.unit}` } : { key: `${e.source} ${e.kind}`, text: valueOf(e) };
}

const waiting = (pending: SignalEvent[]) => pending.slice(-5).map((e) => `- （还没处理）${describe(e)}`);

function none(): ContextBuilder {
  return { add() {}, build: () => '' };
}

/** 对照：所有事件按顺序堆上去，超长就丢最早的 */
function flat(budget: number): ContextBuilder {
  const lines: string[] = [];
  let size = 0;
  return {
    add({ event, route, time }) {
      const line = `- ${hhmm(time)} ${mark(route)}${describe(event)}`;
      lines.push(line);
      size += line.length + 1;
      while (size > budget && lines.length) size -= lines.shift()!.length + 1;
    },
    build(pending = []) {
      const all = [...lines, ...waiting(pending)];
      return all.length ? `收到的信号（按时间）：\n${all.join('\n')}` : EMPTY;
    },
  };
}

/** 原来的做法：最近 20 条要紧和待汇总的 */
function recent(): ContextBuilder {
  const lines: string[] = [];
  return {
    add({ event, route }) {
      if (route !== 'now' && route !== 'digest') return;
      lines.push(`- ${mark(route)}${describe(event)}`);
      if (lines.length > 20) lines.shift();
    },
    build(pending = []) {
      const all = [...lines, ...waiting(pending)];
      return all.length ? `最近值得注意的信号：\n${all.join('\n')}` : EMPTY;
    },
  };
}

interface Item {
  text: string;
  first: number;
  last: number;
  count: number;
}
interface Thread {
  urgent: boolean;
  last: number;
  items: Item[]; // 按最后出现时间排
  dropped: number;
}

class Ledger implements ContextBuilder {
  private budget: number;
  private threads = new Map<string, Thread>();
  private state = new Map<string, { value: string; time: number; count: number }>();
  private noise = new Map<string, number>();

  constructor(budget: number) {
    this.budget = budget;
  }

  add({ event, route, time }: Decided): void {
    const important = route === 'now' || route === 'digest';
    const { key, text } = threadOf(event);
    const open = this.threads.get(key);
    // 话题已经在台账里，后来的记录（“已取走”“门锁上了”）要接在它后面，才看得出被覆盖
    const follows = route === 'log' && open !== undefined && open.items.at(-1)?.text !== text;
    // 传感器和电脑状态另外记最新值
    if (isSensor(event) || (route === 'log' && !open)) {
      const source = `${event.source} ${event.kind}`;
      this.state.set(source, { value: valueOf(event), time, count: (this.state.get(source)?.count ?? 0) + 1 });
      if (!important && !follows) return;
    } else if (!important && !follows) {
      if (route === 'ignore') {
        this.noise.set(key, (this.noise.get(key) ?? 0) + 1);
        if (this.noise.size > MAX_THREADS) this.noise.delete(this.noise.keys().next().value!);
      }
      return;
    }
    const thread = this.threads.get(key) ?? { urgent: false, last: time, items: [], dropped: 0 };
    thread.urgent ||= route === 'now';
    thread.last = time;
    const at = thread.items.findIndex((i) => i.text === text);
    const item = at >= 0 ? thread.items.splice(at, 1)[0] : { text, first: time, last: time, count: 0 };
    item.last = time;
    item.count++;
    thread.items.push(item);
    if (thread.items.length > MAX_ITEMS) thread.dropped += thread.items.shift()!.count;
    // 删了再放，Map 的顺序就是最近更新的顺序
    this.threads.delete(key);
    this.threads.set(key, thread);
    if (this.threads.size > MAX_THREADS) this.threads.delete(this.threads.keys().next().value!);
  }

  render(budget = this.budget): string {
    const line = ([key, t]: [string, Thread]) => {
      const items = t.items.map((i) => (i.count > 1 ? `${hhmm(i.first)} ${i.text}（共${i.count}次，最后${hhmm(i.last)}）` : `${hhmm(i.first)} ${i.text}`));
      return `- ${key}：${t.dropped ? `（更早还有${t.dropped}条）` : ''}${items.join('；')}`;
    };
    const threads = [...this.threads];
    const state = [...this.state].map(([key, s]) => `- ${key}：${s.value}（${hhmm(s.time)}，共${s.count}次）`);
    const noise = [...this.noise].map(([key, n]) => `${key} ${n}条`).join('，');
    // 超长时先丢最久没动静的待汇总话题，再丢要紧的
    const droppable = [...threads.filter(([, t]) => !t.urgent), ...threads.filter(([, t]) => t.urgent)];
    const hidden = new Set<string>();
    for (;;) {
      const shown = threads.filter(([key]) => !hidden.has(key));
      const section = (title: string, lines: string[]) => (lines.length ? [title, ...lines] : []);
      const out = [
        ...section('要紧：', shown.filter(([, t]) => t.urgent).map(line)),
        ...section('待汇总：', shown.filter(([, t]) => !t.urgent).map(line)),
        ...(hidden.size ? [`（另有${hidden.size}个更早的话题没列出）`] : []),
        ...section('状态（最新值）：', state),
        ...(noise ? [`噪音（只计数）：${noise}`] : []),
      ].join('\n');
      if (out.length <= budget || hidden.size >= droppable.length) return out;
      hidden.add(droppable[hidden.size][0]);
    }
  }

  build(pending: SignalEvent[] = []): string {
    const all = [this.render(), ...waiting(pending)].filter(Boolean);
    return all.length ? `信号台账（同一话题里时间靠后的为准）：\n${all.join('\n')}` : EMPTY;
  }
}

/** 前面一段不动（本地模型的前缀缓存能命中），新事件只往后追加；追加多了才并进台账 */
function incremental(budget: number, deltaLimit: number): ContextBuilder {
  const ledger = new Ledger(budget);
  const values = new Map<string, string>(); // 传感器上一次的值，没变化不追加
  let base = '';
  let delta: string[] = [];
  let size = 0;
  return {
    add(d) {
      ledger.add(d);
      const { event, route, time } = d;
      if (isSensor(event) || route === 'log') {
        const key = `${event.source} ${event.kind}`;
        const same = values.get(key) === valueOf(event);
        values.set(key, valueOf(event));
        if (same && route !== 'now') return;
      } else if (route === 'ignore') return;
      const line = `- ${hhmm(time)} ${mark(route)}${describe(event)}`;
      delta.push(line);
      size += line.length + 1;
      if (size > deltaLimit) {
        base = `截至 ${hhmm(time)} 的台账：\n${ledger.render(Math.max(0, budget - deltaLimit))}`;
        delta = [];
        size = 0;
      }
    },
    build(pending = []) {
      const tail = [...delta, ...waiting(pending)];
      if (!base && !tail.length) return EMPTY;
      return ['信号记录（时间靠后的为准）：', base, tail.length ? `之后新到：\n${tail.join('\n')}` : ''].filter(Boolean).join('\n');
    },
  };
}

export function createContext(strategy: Strategy, { budget = BUDGET, deltaLimit = DELTA_LIMIT }: ContextLimits = {}): ContextBuilder {
  if (strategy === 'none') return none();
  if (strategy === 'flat') return flat(budget);
  if (strategy === 'recent') return recent();
  if (strategy === 'ledger') return new Ledger(budget);
  if (strategy === 'incremental') return incremental(budget, deltaLimit);
  throw new Error(`不认识的背景整理方式：${strategy}（可选 ${STRATEGIES.join('、')}）`);
}
