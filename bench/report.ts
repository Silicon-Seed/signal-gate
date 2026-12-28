// 把若干结果文件汇总成一张表。用法：node bench/report.ts bench/out/*.json
import { readFileSync } from 'node:fs';
import { median } from './score.ts';

type Summary = Record<string, any>;

const files = process.argv.slice(2);
if (!files.length) throw new Error('用法：node bench/report.ts <结果.json>...');

const groups = new Map<string, Summary[]>();
for (const file of files) {
  const s: Summary = JSON.parse(readFileSync(file, 'utf8')).summary;
  const name = [
    s.mode === 'ours' ? '本项目' : s.off?.includes('context') ? '对照（无背景）' : '对照',
    s.mode === 'ours' && s.off?.length ? `关${s.off.join('/')}` : '',
    s.varied ? '难' : '普通', `seed${s.seed}`, `并发${s.concurrency}`,
    s.mode === 'ours' ? `等${s.batchWaitMs}ms` : '',
    s.mode === 'ours' && s.busyWaitMs > s.batchWaitMs ? `忙时${s.busyWaitMs}ms` : '',
  ].filter(Boolean).join(' ');
  groups.set(name, [...(groups.get(name) ?? []), s]);
}

const seconds = (v: number | null) => (v === null ? '—' : (v / 1000).toFixed(2));
console.log('| 组别 | 次数 | 模型调用 | Token | 急事漏报 | 误打扰 | 急事延迟中位/最差(秒) | 聊天首字中位/最差(秒) | 出错 |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const [name, runs] of [...groups].sort()) {
  const all = (key: string) => runs.map((r) => r[key]).filter((v) => v !== null) as number[];
  const mid = (key: string) => median(all(key));
  const max = (key: string) => (all(key).length ? Math.max(...all(key)) : null);
  const range = (key: string) => {
    const v = all(key);
    return Math.min(...v) === Math.max(...v) ? `${v[0]}` : `${Math.min(...v)}–${Math.max(...v)}`;
  };
  console.log(`| ${name} | ${runs.length} | ${mid('modelCalls')} | ${mid('totalTokens')} | ${range('urgentMissed')}/${runs[0].urgentTotal} | ${range('falseInterrupts')} | ${seconds(mid('urgentLatencyMedianMs'))} / ${seconds(max('urgentLatencyWorstMs'))} | ${seconds(mid('chatFirstTokenMedianMs'))} / ${seconds(max('chatFirstTokenWorstMs'))} | ${all('errors').reduce((a, b) => a + b, 0) + all('failedBatches').reduce((a, b) => a + b, 0)} |`);
}
