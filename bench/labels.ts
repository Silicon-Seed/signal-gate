// 生成标注复核表：两个人各填一列，填完对比。用法：node bench/labels.ts > docs/label-review.csv
import { describe } from '../src/decide.ts';
import { scenarios } from './scenarios.ts';

const seen = new Set<string>();
const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
console.log('seed,信号,初稿标注,成员A,成员B');
for (const seed of [1, 2]) {
  for (const item of scenarios(seed)) {
    if (item.type !== 'event') continue;
    // 传感器读数只是数值不同，每类看一条就够
    const key = `${seed}|${item.event.kind === 'message' || item.event.kind === 'notice' || item.event.kind === 'reminder' || item.event.kind === 'alarm' ? item.event.value : item.event.kind}|${item.expect}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.log([seed, quote(describe(item.event)), item.expect, '', ''].join(','));
  }
}
