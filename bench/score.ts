import type { Usage } from '../src/agent.ts';
import type { Result } from './baseline.ts';

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function score(results: Result[], usage: Usage) {
  const events = results.filter((r) => r.item.type === 'event');
  const chats = results.filter((r) => r.item.type === 'chat');
  const expect = (r: Result) => (r.item.type === 'event' ? r.item.expect : null);
  const urgent = events.filter((r) => expect(r) === 'now');
  const calm = events.filter((r) => expect(r) !== 'now');
  const hit = urgent.filter((r) => r.route === 'now');
  const worst = (v: number[]) => (v.length ? Math.max(...v) : null);
  return {
    events: events.length,
    chats: chats.length,
    modelCalls: usage.calls,
    errors: results.filter((r) => r.error).length,
    unparsed: events.filter((r) => !r.error && r.route === null).length,
    failedBatches: usage.failedBatches,
    abortedCalls: usage.abortedCalls,
    wastedTokensEstimate: usage.wastedTokensEstimate,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.promptTokens + usage.completionTokens + usage.wastedTokensEstimate,
    urgentTotal: urgent.length,
    urgentMissed: urgent.length - hit.length,
    urgentLatencyMedianMs: median(hit.map((r) => r.doneMs)),
    urgentLatencyWorstMs: worst(hit.map((r) => r.doneMs)),
    falseInterrupts: calm.filter((r) => r.route === 'now').length,
    calmTotal: calm.length,
    chatFirstTokenMedianMs: median(chats.filter((r) => !r.error).map((r) => r.firstTokenMs)),
    chatFirstTokenWorstMs: worst(chats.filter((r) => !r.error).map((r) => r.firstTokenMs)),
  };
}
