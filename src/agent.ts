// 事件先本地过滤，剩下的攒批交给模型；聊天永远优先。
import { batchMessages, chatMessages, describe, parseBatch, type Route } from './decide.ts';
import type { SignalEvent } from './event.ts';
import type { Message, Model, Reply } from './model.ts';
import { isAlarm, isRoutine, parseCommand, Rules } from './rules.ts';
import type { Store } from './store.ts';

export interface Options {
  concurrency: 1 | 2;
  batchSize: number; // 一批最多几条
  batchWaitMs: number; // 最早一条最多等多久
  busyWaitMs: number; // 消息密集时（上一批不少于 BUSY_BATCH 条）改等这么久，好攒大一点
  dedupeWindowMs: number; // 0 表示不去重
  localTriage: boolean; // 常规读数不问模型
  chatPriority: boolean;
}

const BUSY_BATCH = 3;

export const DEFAULTS: Options = {
  concurrency: 1,
  batchSize: 30,
  batchWaitMs: 1000,
  busyWaitMs: 1000,
  dedupeWindowMs: 60_000,
  localTriage: true,
  chatPriority: true,
};

export interface Decision {
  event: SignalEvent;
  route: Route;
  reason: string;
  latencyMs: number; // 从收到算起
}

export interface ChatAnswer {
  text: string;
  firstTokenMs: number; // 从提问算起
  totalMs: number;
}

export interface Usage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  abortedCalls: number;
  wastedTokensEstimate: number; // 被打断的请求拿不到实际用量，只能按字数估
  failedBatches: number;
}

interface Waiting {
  event: SignalEvent;
  arrived: number;
}

interface ChatJob {
  question: string;
  asked: number;
  resolve: (a: ChatAnswer) => void;
  reject: (e: Error) => void;
}

export class Agent {
  readonly usage: Usage = { calls: 0, promptTokens: 0, completionTokens: 0, abortedCalls: 0, wastedTokensEstimate: 0, failedBatches: 0 };
  readonly decisions: Decision[] = [];
  readonly rules = new Rules();
  onDecision: (d: Decision) => void = () => {};

  private options: Options;
  private model: Model;
  private store: Store | null;
  private buffer: Waiting[] = [];
  private chats: ChatJob[] = [];
  private seen = new Map<string, number>();
  private running = 0;
  private background: { stop: AbortController; preemptible: boolean } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private preempted = false;
  private idle: (() => void)[] = [];
  private draining = false;
  private lastBatch = 0;

  constructor(model: Model, options: Partial<Options> = {}, store: Store | null = null) {
    this.model = model;
    this.options = { ...DEFAULTS, ...options };
    this.store = store;
    // 上次没处理完的接着处理
    for (const event of store?.pending() ?? []) this.buffer.push({ event, arrived: performance.now() });
    if (this.buffer.length) queueMicrotask(() => this.pump());
  }

  ingest(event: SignalEvent): void {
    if (this.store && !this.store.add(event)) return;
    const item = { event, arrived: performance.now() };

    if (isAlarm(event)) return this.decide(item, 'now', '安全告警');
    const rule = this.rules.match(event);
    if (rule) return this.decide(item, rule.route, `规则 #${rule.id}：${rule.text}`);
    if (this.options.localTriage && isRoutine(event)) return this.decide(item, 'log', '常规读数');
    if (this.options.dedupeWindowMs > 0) {
      const key = `${event.source}|${event.kind}|${event.value}`;
      const last = this.seen.get(key);
      this.seen.set(key, item.arrived);
      if (last !== undefined && item.arrived - last < this.options.dedupeWindowMs) {
        return this.decide(item, 'ignore', '短时间内重复');
      }
    }
    this.buffer.push(item);
    this.pump();
  }

  /** 改规则的话直接生效；其他的话交给模型回答 */
  chat(question: string): Promise<ChatAnswer> {
    const asked = performance.now();
    const command = parseCommand(question);
    if (command) {
      let text: string;
      if (command.type === 'add') {
        const rule = this.rules.add(command.route, { keyword: command.keyword, source: command.source }, question.trim());
        text = `记下了（规则 #${rule.id}）。说“撤销”可以取消。`;
      } else if (command.type === 'undo') {
        const rule = this.rules.undo();
        text = rule ? `已撤销规则 #${rule.id}：${rule.text}` : '没有可以撤销的规则。';
      } else if (command.type === 'list') {
        text = this.rules.asText() || '还没有规则。';
      } else {
        const last = [...this.decisions].reverse().find((d) => d.route === 'now');
        text = last ? `“${describe(last.event)}”——${last.reason}` : '最近没有提醒过你。';
      }
      const ms = performance.now() - asked;
      return Promise.resolve({ text, firstTokenMs: ms, totalMs: ms });
    }
    return new Promise((resolve, reject) => {
      this.chats.push({ question, asked, resolve, reject });
      // 只有一个名额时，打断后台请求让聊天先走
      if (this.options.chatPriority && this.options.concurrency === 1 && this.background?.preemptible) {
        this.background.stop.abort(new Error('preempted'));
      }
      this.pump();
    });
  }

  /** 不再等攒批，处理完手头所有事情后返回 */
  drain(): Promise<void> {
    this.draining = true;
    return new Promise((resolve) => {
      this.idle.push(resolve);
      this.pump();
    });
  }

  private decide(item: Waiting, route: Route, reason: string): void {
    const decision = { event: item.event, route, reason, latencyMs: performance.now() - item.arrived };
    this.decisions.push(decision);
    this.store?.done(item.event.id);
    this.onDecision(decision);
  }

  private pump(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const { concurrency, chatPriority, batchSize, busyWaitMs } = this.options;
    const batchWaitMs = this.lastBatch >= BUSY_BATCH ? Math.max(busyWaitMs, this.options.batchWaitMs) : this.options.batchWaitMs;

    while (this.running < concurrency) {
      // 不开优先级时，聊天要等后台攒的事先处理完
      if (this.chats.length && (chatPriority || !this.buffer.length)) {
        void this.runChat(this.chats.shift()!);
        continue;
      }
      // 并发 2 时后台最多占 1 个，另一个留给聊天
      if (this.background || !this.buffer.length) break;
      const waited = performance.now() - this.buffer[0].arrived;
      if (this.buffer.length < batchSize && waited < batchWaitMs && !this.draining) {
        this.timer = setTimeout(() => this.pump(), batchWaitMs - waited);
        break;
      }
      this.lastBatch = Math.min(this.buffer.length, batchSize);
      void this.runBatch(this.buffer.splice(0, batchSize));
    }

    if (!this.running && !this.buffer.length && !this.chats.length) {
      this.idle.splice(0).forEach((done) => done());
    }
  }

  private async call(messages: Message[], maxTokens: number, signal?: AbortSignal): Promise<Reply> {
    const reply = await this.model.complete({ messages, maxTokens, signal });
    this.usage.calls++;
    this.usage.promptTokens += reply.promptTokens;
    this.usage.completionTokens += reply.completionTokens;
    return reply;
  }

  private async runBatch(batch: Waiting[]): Promise<void> {
    this.running++;
    const stop = new AbortController();
    // 被打断过一次的批次不能再打断，免得一直轮不到
    this.background = { stop, preemptible: !this.preempted };
    const messages = batchMessages(batch.map((w) => w.event), this.rules.asText());
    try {
      let result = null;
      for (let attempt = 0; attempt < 2 && !result; attempt++) {
        const reply = await this.call(messages, 300, stop.signal);
        result = parseBatch(reply.text, batch.length);
      }
      if (!result) throw new Error('unreadable reply');
      batch.forEach((item, i) => {
        if (result.now.has(i + 1)) this.decide(item, 'now', '模型判断要立刻处理');
        else if (result.digest.has(i + 1)) this.decide(item, 'digest', '模型判断可以晚点看');
        else this.decide(item, 'ignore', '模型判断可以忽略');
      });
      this.preempted = false;
    } catch (err) {
      if (stop.signal.aborted) {
        this.usage.abortedCalls++;
        this.usage.wastedTokensEstimate += Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 2);
        this.buffer.unshift(...batch);
        this.preempted = true;
      } else {
        // 模型出错时宁可多给用户看，也不能悄悄丢掉
        this.usage.failedBatches++;
        batch.forEach((item) => this.decide(item, 'digest', `模型没答上来：${(err as Error).message.slice(0, 60)}`));
      }
    } finally {
      this.background = null;
      this.running--;
      this.pump();
    }
  }

  private context(): string {
    const important = this.decisions.filter((d) => d.route === 'now' || d.route === 'digest').slice(-20);
    const waiting = this.buffer.slice(-5).map((w) => `- （还没处理）${describe(w.event)}`);
    const lines = [
      ...important.map((d) => `- ${d.route === 'now' ? '【要紧】' : ''}${describe(d.event)}`),
      ...waiting,
    ];
    return lines.length ? `最近值得注意的信号：\n${lines.join('\n')}` : '最近没有要紧的信号。';
  }

  private async runChat(job: ChatJob): Promise<void> {
    this.running++;
    try {
      const started = performance.now();
      const reply = await this.call(chatMessages(job.question, this.context()), 200);
      job.resolve({
        text: reply.text,
        firstTokenMs: started - job.asked + reply.firstTokenMs,
        totalMs: performance.now() - job.asked,
      });
    } catch (err) {
      job.reject(err as Error);
    } finally {
      this.running--;
      this.pump();
    }
  }
}
