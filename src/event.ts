// 所有信号统一成这一种结构。
import { createHash } from 'node:crypto';

export type Privacy = 'public' | 'private';

export interface SignalEvent {
  id: string;
  ts: string;
  source: string; // 例：hw.pir、device.screen、notify.im
  kind: string; // 例：motion、weight、message
  value: number | string | null;
  unit: string;
  payload: Record<string, unknown>;
  privacy: Privacy;
}

export function normalize(raw: unknown, now: () => Date = () => new Date()): SignalEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('event must be an object');
  const r = raw as Record<string, unknown>;
  const text = (key: string): string => {
    const v = r[key];
    if (typeof v !== 'string' || !v.trim()) throw new Error(`${key} required`);
    return v.trim().slice(0, 40);
  };
  const source = text('source');
  const kind = text('kind');
  const ts = typeof r.ts === 'string' && !Number.isNaN(Date.parse(r.ts)) ? r.ts : now().toISOString();
  const value = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value
    : typeof r.value === 'string' ? r.value.slice(0, 500) : null;
  const unit = typeof r.unit === 'string' ? r.unit.slice(0, 10) : '';
  const payload = r.payload && typeof r.payload === 'object' && !Array.isArray(r.payload)
    ? (r.payload as Record<string, unknown>) : {};
  // 默认按私密处理，明确标了 public 才算公开
  const privacy: Privacy = r.privacy === 'public' ? 'public' : 'private';
  const id = typeof r.id === 'string' && r.id ? r.id
    : 'evt_' + createHash('sha256').update(JSON.stringify([ts, source, kind, value, payload])).digest('hex').slice(0, 16);
  return { id, ts, source, kind, value, unit, payload, privacy };
}
