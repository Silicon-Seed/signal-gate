// OpenAI 兼容接口，加一个不需要模型的假模型（测试和演示用）。
export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string | Part[];
}

/** 消息里的文字部分 */
export function textOf(m: Message): string {
  return typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}

/** 生成的每一步：写下的字，和当时各候选字的对数概率 */
export interface Step {
  token: string;
  top: { token: string; logprob: number }[];
}

/**
 * 逐条结论里，每个编号给 now 的概率。
 * 找到 "编号":" 之后的第一步，看候选字里 now 占多少。
 */
export function nowOdds(steps: Step[]): Map<number, number> {
  const odds = new Map<number, number>();
  let text = '';
  for (const { token, top } of steps) {
    const at = /"(\d+)"\s*:\s*"$/.exec(text);
    if (at && !odds.has(Number(at[1]))) {
      odds.set(Number(at[1]), top.reduce((p, c) => p + (c.token === 'now' ? Math.exp(c.logprob) : 0), 0));
    }
    text += token;
  }
  return odds;
}

export interface Request {
  messages: Message[];
  maxTokens: number;
  stop?: string[]; // 写到这些字就停笔
  onText?: (soFar: string, steps: Step[]) => void; // 边生成边读
  odds?: boolean; // 要每一步各个字的概率
  signal?: AbortSignal;
}

export interface Reply {
  text: string;
  promptTokens: number;
  completionTokens: number;
  firstTokenMs: number;
  totalMs: number;
  steps?: Step[];
}

export interface Model {
  name: string;
  complete(request: Request): Promise<Reply>;
}

/** 假模型：耗时与字数成正比，Token 数按字符估算。它不会判断内容，准确度指标对它没有意义。 */
export class FakeModel implements Model {
  name = 'fake';
  private speed: number;
  private answer: (messages: Message[]) => string;
  constructor(speed = 1, answer?: (messages: Message[]) => string) {
    this.speed = speed;
    this.answer = answer ?? ((messages) =>
      textOf(messages[0]).includes('编号的一批') ? '{"1":"digest"}' : '{"route":"digest","reason":"假模型"}');
  }

  async complete({ messages, maxTokens, signal, onText }: Request): Promise<Reply> {
    const started = performance.now();
    const promptTokens = Math.ceil(messages.reduce((n, m) => n + textOf(m).length, 0) / 2);
    const completionTokens = Math.min(maxTokens, 30);
    await sleep((200 + promptTokens) / this.speed, signal);
    const firstTokenMs = performance.now() - started;
    const text = this.answer(messages);
    onText?.(text, []);
    await sleep((completionTokens * 25) / this.speed, signal);
    return {
      text,
      promptTokens,
      completionTokens,
      firstTokenMs,
      totalMs: performance.now() - started,
    };
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class OpenAIModel implements Model {
  name: string;
  private baseUrl: string;
  private apiKey: string;
  constructor(baseUrl: string, name: string, apiKey = '') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.name = name;
    this.apiKey = apiKey;
  }

  async complete({ messages, maxTokens, signal, stop, onText, odds }: Request): Promise<Reply> {
    const started = performance.now();
    const steps: Step[] = [];
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.name,
        messages,
        max_tokens: maxTokens,
        ...(stop ? { stop } : {}),
        ...(odds ? { logprobs: true, top_logprobs: 5 } : {}),
        temperature: 0,
        stream: true,
        stream_options: { include_usage: true },
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!res.ok || !res.body) throw new Error(`model HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);

    let text = '';
    let firstTokenMs = 0;
    let usage: { prompt_tokens: number; completion_tokens: number } | undefined;
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const data = line.startsWith('data:') ? line.slice(5).trim() : '';
        if (!data || data === '[DONE]') continue;
        const json = JSON.parse(data);
        if (json.usage) usage = json.usage;
        const delta = json.choices?.[0]?.delta;
        const piece: string = delta?.content ?? '';
        if ((piece || delta?.reasoning_content) && !firstTokenMs) firstTokenMs = performance.now() - started;
        text += piece;
        for (const c of json.choices?.[0]?.logprobs?.content ?? []) steps.push({ token: c.token, top: c.top_logprobs ?? [] });
        if (piece) onText?.(text, steps);
      }
    }
    // 没有用量就停下来，不能拿估算数冒充实测
    if (!usage) throw new Error('model returned no token usage');
    return {
      text,
      ...(odds ? { steps } : {}),
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      firstTokenMs: firstTokenMs || performance.now() - started,
      totalMs: performance.now() - started,
    };
  }
}
