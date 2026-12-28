// 把回放数据导出成 JSONL，方便传到魔搭数据集库。用法：node scripts/export-dataset.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scenarios } from '../bench/scenarios.ts';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
mkdirSync('dataset', { recursive: true });
for (const [split, seed] of [['dev', 1], ['test', 2]]) {
  for (const varied of [false, true]) {
    const name = `${split}${varied ? '-hard' : ''}.jsonl`;
    const rows = scenarios(seed, { varied });
    writeFileSync(`dataset/${name}`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    console.log(name, rows.length);
  }
}
