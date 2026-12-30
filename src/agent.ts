// 事件先本地过滤，剩下的攒批交给模型；聊天永远优先。
import { createContext, threadOf, type ContextBuilder, type Strategy } from './context.ts';
import { BATCH_STOP, batchMessages, nowSet, nowThreshold, chatMessages, decisionMessages, describe, digestMessages, imageMessages, parseBatch, parseRoute, PROFILE, type Route } from './decide.ts';
import type { SignalEvent } from './event.ts';
import { textOf, type Message, type Model, type Reply, type Step } from './model.ts';
import { looksLikeRule, parseDrafts, ruleMessages } from './nlrules.ts';
import { inQuietHours, isAlarm, isRoutine, isUrgentHint, needsRecheck, parseCommand, Rules, type Command } from './rules.ts';
import type { Store } from './store.ts';

export interface Options {
  concurrency: 1 | 2;
  batchSize: number; // 一批最多几条
  batchWaitMs: number; // 最早一条最多等多久
  busyWaitMs: number; // 消息密集时（上一批不少于 BUSY_BATCH 条）改等这么久，好攒大一点
  dedupeWindowMs: number; // 0 表示不去重
  localTriage: boolean; // 常规读数不问模型
  chatPriority: boolean;
  urgentHints: boolean; // 两类明摆着要马上看的通知本地直接提醒，见 rules.ts
  recheck: boolean; // 批量判成汇总、又带时间或催促的，再单条问一次
  contextBudget: number; // 聊天背景最多多少字
  context: Strategy; // 聊天时背景怎么整理，见 context.ts
  profile: string; // 系统提示开头，见 decide.ts 的 profileOf
}

const FLOOD = 5; // 同一个发送人攒了超过这么多条就算刷屏
const BUSY_BATCH = 3;
const MAX_KEPT = 5000; // 常驻运行时内存里最多留多少条记录
const IMAGE_GAP_MS = 30_000; // 同一摄像头两次看图的最短间隔

export const DEFAULTS: Options = {
  concurrency: 1,
  batchSize: 30,
  batchWaitMs: 1000,
  busyWaitMs: 5000,
  dedupeWindowMs: 60_000,
  localTriage: true,
  chatPriority: true,
  urgentHints: false,
  recheck: false,
  context: 'ledger',
  contextBudget: 2000, // 别为省 Token 压小：忙的时候要靠它记事，见 docs/report.md
  profile: PROFILE,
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
  preempted?: boolean; // 复查被打断过就不再打断
}

interface ChatJob {
  messages: Message[];
  maxTokens: number;
  asked: number;
  resolve: (a: Reply) => void;
  reject: (e: Error) => void;
}

export class Agent {
  readonly usage: Usage = { calls: 0, promptTokens: 0, completionTokens: 0, abortedCalls: 0, wastedTokensEstimate: 0, failedBatches: 0 };
  readonly decisions: Decision[] = [];
  readonly rules = new Rules();
  onDecision: (d: Decision) => void = () => {};
  hour: () => number = () => new Date().getHours();

  private options: Options;
  private memory: ContextBuilder;
  private model: Model;
  private store: Store | null;
  private buffer: Waiting[] = [];
  private chats: ChatJob[] = [];
  private rechecks: Waiting[] = [];
  private seen = new Map<string, number>();
  private running = 0;
  private background: { stop: AbortController; preemptible: boolean } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private preempted = false;
  private idle: (() => void)[] = [];
  private draining = false;
  private lastBatch = 0;
  private images = new Map<string, Waiting & { url: string }>(); // 每个摄像头只留最新一张
  private lookedAt = new Map<string, number>();
  private undigested: SignalEvent[] = [];
  private restoring: SignalEvent[] = [];

  constructor(model: Model, options: Partial<Options> = {}, store: Store | null = null) {
    this.model = model;
    this.options = { ...DEFAULTS, ...options };
    this.memory = createContext(this.options.context, { budget: this.options.contextBudget });
    this.store = store;
    this.undigested = store?.held() ?? [];
    // 上次没处理完的接着处理。放到下一拍，等调用方装好规则和回调
    const left = store?.pending() ?? [];
    if (left.length) {
      this.restoring = left;
      queueMicrotask(() => this.restore());
    }
  }

  private restore(): void {
    for (const event of this.restoring.splice(0)) {
      const item = { event, arrived: performance.now() };
      // 图片不落盘，重启后没法再看
      if (event.kind === 'snapshot') this.decide(item, 'log', '重启前的画面，图片未保存');
      else this.triage(item);
    }
    this.pump();
  }

  ingest(event: SignalEvent): void {
    if (this.store && !this.store.add(event)) return;
    this.triage({ event, arrived: performance.now() });
  }

  /** 本地能定的直接定，其余进缓冲 */
  private triage(item: Waiting): void {
    const { event } = item;
    if (isAlarm(event)) return this.decide(item, 'now', '安全告警');
    const rule = this.rules.match(event);
    if (rule) return this.decide(item, rule.route, `规则 #${rule.id}：${rule.text}`);
    if (this.options.localTriage && isRoutine(event)) return this.decide(item, 'log', '常规读数');
    if (this.options.dedupeWindowMs > 0) {
      const key = `${event.source}|${event.kind}|${event.value}`;
      const last = this.seen.get(key);
      this.seen.set(key, item.arrived);
      if (this.seen.size > MAX_KEPT) {
        for (const [k, at] of this.seen) if (item.arrived - at >= this.options.dedupeWindowMs) this.seen.delete(k);
      }
      if (last !== undefined && item.arrived - last < this.options.dedupeWindowMs) {
        return this.decide(item, 'ignore', '短时间内重复');
      }
    }
    if (this.options.urgentHints && isUrgentHint(event)) return this.decide(item, 'now', '本地规则：马上要处理');
    this.buffer.push(item);
    this.pump();
  }

  /** 把攒下的不急的事归纳成几句。没有就返回 null；模型出错时退回原始清单，不丢内容 */
  async summarize(): Promise<string | null> {
    const items = this.undigested.splice(0, 50);
    const shown = () => items.forEach((e) => this.store?.done(e.id));
    if (!items.length) return null;
    const plain = () => items.map((e) => `- ${describe(e)}`).join('\n');
    let text: string;
    if (items.length <= 3) {
      text = plain(); // 条目少直接列，不花模型调用
    } else {
      try {
        text = (await this.ask(digestMessages(items, this.options.profile), 300)).text.trim() || plain();
      } catch {
        text = plain();
      }
    }
    shown();
    return this.undigested.length ? `${text}\n（还有 ${this.undigested.length} 条，下次说）` : text;
  }

  /** 摄像头画面。太频繁的只记录，不看；排队时只看最新一张 */
  ingestImage(event: SignalEvent, dataUrl: string): void {
    if (this.store && !this.store.add(event)) return;
    const item = { event, arrived: performance.now() };
    const last = this.lookedAt.get(event.source);
    if (last !== undefined && item.arrived - last < IMAGE_GAP_MS) return this.decide(item, 'log', '画面间隔太近，只记录');
    const older = this.images.get(event.source);
    if (older) this.decide(older, 'log', '被更新的画面替换');
    this.images.set(event.source, { ...item, url: dataUrl });
    this.pump();
  }

  /** 改规则的话直接生效；像规则但认不出的让模型理解；其他的话正常回答 */
  async chat(question: string): Promise<ChatAnswer> {
    const asked = performance.now();
    const command = parseCommand(question);
    if (command) {
      const text = this.apply(command, question.trim());
      const ms = performance.now() - asked;
      return { text, firstTokenMs: ms, totalMs: ms };
    }
    if (looksLikeRule(question)) {
      const reply = await this.ask(ruleMessages(question.trim()), 200);
      const drafts = parseDrafts(reply.text);
      if (drafts.length) {
        const added = drafts.map((d) => this.rules.add(d.route, { keyword: d.keyword, source: d.source }, question.trim()));
        const words = { now: '马上提醒', digest: '晚点汇总', ignore: '不打扰', log: '只记录' };
        const lines = added.map((r) => `- ${[r.source, r.keyword && `含“${r.keyword}”`].filter(Boolean).join(' ')} → ${words[r.route]}`);
        const ms = performance.now() - asked;
        return { text: `我理解成：\n${lines.join('\n')}\n不对的话说“撤销”。`, firstTokenMs: ms, totalMs: ms };
      }
    }
    const reply = await this.ask(chatMessages(question, this.memory.build([...this.rechecks, ...this.buffer].map((w) => w.event)), this.options.profile), 200);
    return { text: reply.text, firstTokenMs: reply.firstTokenMs, totalMs: performance.now() - asked };
  }

  private apply(command: Command, said: string): string {
    if (command.type === 'add') {
      const rule = this.rules.add(command.route, { keyword: command.keyword, source: command.source }, said);
      return `记下了（规则 #${rule.id}）。说“撤销”可以取消。`;
    }
    if (command.type === 'undo') {
      const removed = this.rules.undo();
      return removed.length ? `已撤销：${removed[0].text}` : '没有可以撤销的规则。';
    }
    if (command.type === 'quiet') {
      this.rules.quiet = { from: command.from, to: command.to };
      return `好的，${command.from} 点到 ${command.to} 点不打扰，攒着之后汇总；安全告警照常提醒。`;
    }
    if (command.type === 'quiet-off') {
      this.rules.quiet = null;
      return '已取消静默时段。';
    }
    if (command.type === 'list') {
      const quiet = this.rules.quiet ? `- ${this.rules.quiet.from} 点到 ${this.rules.quiet.to} 点静默` : '';
      return [this.rules.asText(), quiet].filter(Boolean).join('\n') || '还没有规则。';
    }
    const last = [...this.decisions].reverse().find((d) => d.route === 'now');
    return last ? `“${describe(last.event)}”——${last.reason}` : '最近没有提醒过你。';
  }

  /** 排进聊天队列（优先于后台），返回的首字时间从排队算起 */
  private ask(messages: Message[], maxTokens: number): Promise<Reply> {
    return new Promise((resolve, reject) => {
      this.chats.push({ messages, maxTokens, asked: performance.now(), resolve, reject });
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

  /** 取下一批。刷屏的排后面，别让一个群的闲聊把别人的事堵住；只改先后，不改判断 */
  private takeBatch(size: number): Waiting[] {
    const pending = new Map<string, number>();
    const key = (w: Waiting) => threadOf(w.event).key;
    for (const w of this.buffer) pending.set(key(w), (pending.get(key(w)) ?? 0) + 1);
    const loud = (w: Waiting) => Number(pending.get(key(w))! > FLOOD);
    this.buffer.sort((a, b) => loud(a) - loud(b));
    return this.buffer.splice(0, size);
  }

  private decide(item: Waiting, route: Route, reason: string): void {
    // 静默时段里不急的提醒攒起来，安全告警照常
    if (route === 'now' && !isAlarm(item.event) && inQuietHours(this.rules.quiet, this.hour())) {
      route = 'digest';
      reason = `静默时段（原判断：${reason}）`;
    }
    const decision = { event: item.event, route, reason, latencyMs: performance.now() - item.arrived };
    this.decisions.push(decision);
    this.memory.add({ event: item.event, route, time: Date.parse(item.event.ts) });
    if (this.decisions.length > MAX_KEPT) this.decisions.splice(0, this.decisions.length - MAX_KEPT);
    if (route === 'digest') {
      this.undigested.push(item.event);
      this.store?.hold(item.event);
    } else {
      this.store?.done(item.event.id);
    }
    this.onDecision(decision);
  }

  private pump(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const { concurrency, chatPriority, batchSize, busyWaitMs } = this.options;
    const batchWaitMs = this.lastBatch >= BUSY_BATCH ? Math.max(busyWaitMs, this.options.batchWaitMs) : this.options.batchWaitMs;

    while (this.running < concurrency) {
      // 不开优先级时，聊天要等后台攒的事先处理完
      if (this.chats.length && (chatPriority || (!this.buffer.length && !this.rechecks.length))) {
        void this.runChat(this.chats.shift()!);
        continue;
      }
      // 并发 2 时后台最多占 1 个，另一个留给聊天
      if (this.background) break;
      const image = this.images.values().next().value;
      if (image) {
        this.images.delete(image.event.source);
        void this.runImage(image);
        continue;
      }
      // 复查的比缓冲里的到得早，可能是急事，排在下一批前面
      const again = this.rechecks.shift();
      if (again) {
        void this.runRecheck(again);
        continue;
      }
      if (!this.buffer.length) break;
      const waited = performance.now() - this.buffer[0].arrived;
      if (this.buffer.length < batchSize && waited < batchWaitMs && !this.draining) {
        this.timer = setTimeout(() => this.pump(), batchWaitMs - waited);
        break;
      }
      this.lastBatch = Math.min(this.buffer.length, batchSize);
      void this.runBatch(this.takeBatch(batchSize));
    }

    if (!this.running && !this.restoring.length && !this.buffer.length && !this.rechecks.length && !this.chats.length && !this.images.size) {
      this.idle.splice(0).forEach((done) => done());
    }
  }

  private async call(messages: Message[], maxTokens: number, signal?: AbortSignal, extra: { stop?: string[]; onText?: (soFar: string, steps: Step[]) => void; odds?: boolean } = {}): Promise<Reply> {
    const reply = await this.model.complete({ messages, maxTokens, signal, ...extra });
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
    // 只有一条时按单条判：35B 面对“一批一条”常改写长篇分析，单条的提示它答得稳
    const alone = batch.length === 1;
    const messages = alone
      ? decisionMessages(batch[0].event, [], this.options.profile, this.rules.asText())
      : batchMessages(batch.map((w) => w.event), this.rules.asText(), this.options.profile);
    // 急的一写出来就提醒，不等整批写完；这些条之后不再重判
    const told = new Set<number>();
    const threshold = nowThreshold(this.model.name);
    const tell = (soFar: string, steps: Step[]) => {
      for (const n of nowSet(soFar, steps, batch.length, threshold)) {
        if (told.has(n)) continue;
        told.add(n);
        this.decide(batch[n - 1], 'now', '模型判断要立刻处理');
      }
    };
    const untold = () => batch.filter((_, i) => !told.has(i + 1));
    try {
      const reply = await this.call(messages, 100 + 20 * batch.length, stop.signal, alone ? {} : { stop: BATCH_STOP, onText: tell, odds: threshold < 0.5 });
      const route = alone ? parseRoute(reply.text) : null;
      const result = alone
        ? route && { now: new Set(route === 'now' ? [1] : []), digest: new Set(route === 'digest' ? [1] : []), unanswered: new Set<number>() }
        : parseBatch(reply.text, batch.length);
      // 模型偶尔不按格式回答（比如改用长篇分析），原样重问只会得到同样的话，改成单条补判
      if (!result) this.usage.failedBatches++;
      batch.forEach((item, i) => {
        if (told.has(i + 1)) return;
        if (!result || result.unanswered.has(i + 1)) this.rechecks.push(item);
        else if (result.now.has(i + 1)) this.decide(item, 'now', '模型判断要立刻处理');
        else if (result.digest.has(i + 1) && this.options.recheck && needsRecheck(item.event)) this.rechecks.push(item);
        else if (result.digest.has(i + 1)) this.decide(item, 'digest', '模型判断可以晚点看');
        else this.decide(item, 'ignore', '模型判断可以忽略');
      });
      this.preempted = false;
    } catch (err) {
      if (stop.signal.aborted) {
        this.usage.abortedCalls++;
        this.usage.wastedTokensEstimate += Math.ceil(messages.reduce((n, m) => n + textOf(m).length, 0) / 2);
        this.buffer.unshift(...untold());
        this.preempted = true;
      } else {
        // 模型出错时宁可多给用户看，也不能悄悄丢掉
        this.usage.failedBatches++;
        untold().forEach((item) => this.decide(item, 'digest', `模型没答上来：${(err as Error).message.slice(0, 60)}`));
      }
    } finally {
      this.background = null;
      this.running--;
      this.pump();
    }
  }

  private async runImage(item: Waiting & { url: string }): Promise<void> {
    this.running++;
    const stop = new AbortController();
    this.background = { stop, preemptible: true };
    this.lookedAt.set(item.event.source, performance.now());
    try {
      const reply = await this.call(imageMessages(item.event, item.url, this.options.profile), 100, stop.signal);
      const summary = /"summary"\s*:\s*"([^"]{1,80})"/.exec(reply.text)?.[1];
      const event = summary ? { ...item.event, value: summary } : item.event;
      this.decide({ ...item, event }, parseRoute(reply.text) ?? 'digest', summary ? '看图判断' : '模型没看懂画面');
    } catch (err) {
      if (stop.signal.aborted) {
        // 聊天插队：放回去，有更新的画面就用更新的
        this.usage.abortedCalls++;
        this.lookedAt.delete(item.event.source);
        if (!this.images.has(item.event.source)) this.images.set(item.event.source, item);
        else this.decide(item, 'log', '被更新的画面替换');
      } else {
        this.usage.failedBatches++;
        this.decide(item, 'digest', `看图失败：${(err as Error).message.slice(0, 60)}`);
      }
    } finally {
      this.background = null;
      this.running--;
      this.pump();
    }
  }

  /** 单条复查，只会从汇总升到立刻；答不上来就维持汇总 */
  private async runRecheck(item: Waiting): Promise<void> {
    this.running++;
    const stop = new AbortController();
    this.background = { stop, preemptible: !item.preempted };
    const messages = decisionMessages(item.event, [], this.options.profile);
    try {
      const reply = await this.call(messages, 100, stop.signal);
      if (parseRoute(reply.text) === 'now') this.decide(item, 'now', '单条复查要立刻处理');
      else this.decide(item, 'digest', '模型判断可以晚点看');
    } catch (err) {
      if (stop.signal.aborted) {
        this.usage.abortedCalls++;
        this.usage.wastedTokensEstimate += Math.ceil(messages.reduce((n, m) => n + textOf(m).length, 0) / 2);
        this.rechecks.unshift({ ...item, preempted: true });
      } else {
        this.usage.failedBatches++;
        this.decide(item, 'digest', `复查没答上来：${(err as Error).message.slice(0, 60)}`);
      }
    } finally {
      this.background = null;
      this.running--;
      this.pump();
    }
  }

  private async runChat(job: ChatJob): Promise<void> {
    this.running++;
    try {
      const waited = performance.now() - job.asked;
      const reply = await this.call(job.messages, job.maxTokens);
      job.resolve({ ...reply, firstTokenMs: waited + reply.firstTokenMs });
    } catch (err) {
      job.reject(err as Error);
    } finally {
      this.running--;
      this.pump();
    }
  }
}
