// 合成回放数据：固定种子，每次生成完全一样。不含任何真实数据。
// expect 是初稿标注，需要两个人各自复核后才能当评分依据。
import { normalize, type SignalEvent } from '../src/event.ts';
import type { Route } from '../src/decide.ts';

export type Item =
  | { at: number; type: 'event'; scene: string; event: SignalEvent; expect: Route }
  | { at: number; type: 'chat'; scene: string; text: string };

const BASE = Date.parse('2027-01-15T09:00:00Z');

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function scenarios(seed = 1): Item[] {
  const rnd = random(seed);
  const items: Item[] = [];
  let n = 0;
  const add = (at: number, scene: string, expect: Route, source: string, kind: string,
    value: number | string | null, unit = '') => {
    const event = normalize({
      id: `s${seed}_${String(++n).padStart(3, '0')}`,
      ts: new Date(BASE + at * 1000).toISOString(),
      source, kind, value, unit,
    });
    items.push({ at, type: 'event', scene, event, expect });
  };
  const chat = (at: number, scene: string, text: string) => items.push({ at, type: 'chat', scene, text });

  // 日常低频 0–60 秒
  add(3, 'daily', 'log', 'hw.pir', 'motion', 1);
  add(12, 'daily', 'log', 'hw.scale', 'weight', 4.21, 'kg');
  add(24, 'daily', 'log', 'device.screen', 'app_focus', 'VS Code');
  add(36, 'daily', 'digest', 'notify.mail', 'message', '周报模板已更新，有空看看');
  add(48, 'daily', 'ignore', 'notify.im', 'message', '【广告】年末大促，全场五折');
  chat(30, 'daily', '今天有什么需要我注意的吗？');

  // 消息风暴 60–90 秒
  for (let i = 0; i < 40; i++) {
    const lines = ['哈哈哈', '收到', '+1', '中午吃什么', '这个表情包好好笑', '我都行'];
    add(60 + rnd() * 30, 'storm', 'ignore', 'notify.im', 'message',
      `[闲聊群] ${lines[Math.floor(rnd() * lines.length)]}`);
  }
  chat(72, 'storm', '帮我想三个周末活动');
  chat(84, 'storm', '刚才群里有人找我吗？');

  // 重复通知 90–120 秒
  for (let i = 0; i < 12; i++) {
    add(90 + i * 2.5, 'duplicate', i === 0 ? 'digest' : 'ignore', 'device.system', 'notice', '磁盘剩余空间低于 20%');
  }

  // 紧急插队 120–150 秒
  for (let i = 0; i < 15; i++) add(120 + rnd() * 25, 'urgent', 'log', 'hw.pir', 'motion', 1);
  add(128, 'urgent', 'now', 'notify.im', 'message', '[家人] 门没锁好，快看一下');
  add(137, 'urgent', 'now', 'notify.calendar', 'reminder', '10 分钟后线上评审会议');
  chat(130, 'urgent', '现在几件事最急？');

  return items.sort((a, b) => a.at - b.at);
}
