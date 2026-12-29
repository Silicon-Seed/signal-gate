// 把队友收集的 CSV 脱敏，转成 bench/matters-eval.ts --file 能读的 JSON。格式说明见 docs/data-template.csv。
// 用法：node scripts/anonymize.mjs data/甲.csv [data/乙.csv ...] [--names data/names.txt] [--persona "用户是……"] [--out data/anonymized.json]
// 一个 CSV 是一个人的时间线。机器替换不保证干净，出文件后要人工过一遍。
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// 这些称呼本身不指向具体的人，又影响判断，保留原样
const ROLES = new Set(['妈妈', '爸爸', '老板', '老师', '房东', '邻居', '物业', '同事', '室友', '客户', '朋友', '同学', '辅导员', '快递', '快递员', '外卖', '系统', '监控', '银行', '平台', '医院', '学校', '日程', '群', '公众号']);
const LABELS = { 急: 'urgent', 不急: 'not', 两可: 'either', urgent: 'urgent', not: 'not', either: 'either' };

export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (src[i + 1] === '"') field += src[++i];
      else quoted = false;
    } else if (c === '"' && !field) quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      rows.push([...row, field]); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  // 空行和 # 开头的说明行跳过
  return rows.filter((r) => r.some((f) => f.trim()) && !r[0].startsWith('#'));
}

/** 链接、邮箱、电话、长串数字（账号、证件号、订单号、大金额都算） */
export function scrub(text) {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[邮箱]')
    .replace(/(https?:\/\/|www\.)[\w\-.~:/?#@!$&'()*+,;=%[\]]+/gi, '[链接]')
    .replace(/\b[\w-]+(\.[\w-]+)*\.(com|cn|net|org|io|top|cc)\b(\/[\w\-.~/?#&=%]*)?/gi, '[链接]')
    .replace(/(?<!\d)(\+?86[- ]?)?1[3-9]\d[- ]?\d{4}[- ]?\d{4}(?!\d)/g, '[电话]')
    .replace(/(?<!\d)0\d{2,3}[- ]\d{7,8}(?!\d)/g, '[电话]')
    .replace(/(?<!\d)\d{4}([- ]\d{4}){2,}([- ]\d{1,4})?(?!\d)/g, '[号码]')
    .replace(/\d{5,}[Xx]?/g, '[号码]');
}

/** 一份 CSV 一条时间线。names 是“真名 → 代号”，多份文件共用，保证同一个人代号一致 */
export function anonymize(tables, extraNames = [], persona = '用户的情况未说明。') {
  const names = new Map();
  const alias = (name) => {
    if (name && !ROLES.has(name) && !names.has(name)) names.set(name, `人${names.size + 1}`);
    return names.get(name) ?? name;
  };
  const parsed = tables.map((table, t) => {
    const [header, ...rows] = parseCsv(table);
    const column = Object.fromEntries(['time', 'source', 'sender', 'text', 'matter', 'label'].map((key) => {
      const at = header.map((h) => h.trim().toLowerCase()).indexOf(key);
      if (at < 0) throw new Error(`第 ${t + 1} 个文件缺少列 ${key}`);
      return [key, at];
    }));
    return rows.map((r, i) => {
      const get = (key) => (r[column[key]] ?? '').trim();
      const bad = (why) => new Error(`第 ${t + 1} 个文件第 ${i + 1} 行数据：${why}`);
      const time = /^(?:(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T])?(\d{1,2})[:：](\d{2})(?::\d{2})?$/.exec(get('time'));
      if (!time) throw bad('时间要写成 HH:MM 或 YYYY-MM-DD HH:MM');
      const [, y, mo, d, h, mi] = time;
      const [label, ...marks] = get('label').split(/[+＋]/).map((s) => s.trim());
      if (!Object.hasOwn(LABELS, label)) throw bad('label 要写 急、不急 或 两可');
      if (marks.some((m) => m !== '升级' && m !== '了结')) throw bad('label 的附加标记只有 升级、了结');
      if (!get('source') || !get('text')) throw bad('source 和 text 不能空');
      if (LABELS[label] === 'urgent' && !get('matter')) throw bad('急的消息要写 matter');
      alias(get('sender'));
      return {
        time: `${y ? `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')} ` : ''}${h.padStart(2, '0')}:${mi}`,
        source: get('source'), sender: get('sender'), text: get('text'), matter: get('matter'),
        gold: LABELS[label], marks,
      };
    });
  });
  for (const name of extraNames) alias(name.trim());
  // 长名字先换，免得“王小明”被“小明”拆开；单个字不在正文里替换
  const known = [...names].filter(([name]) => name.length > 1).sort((a, b) => b[0].length - a[0].length);
  const clean = (text) => known.reduce((s, [name, to]) => s.replaceAll(name, to), scrub(text));
  return {
    scenarios: parsed.map((rows, t) => {
      const matters = new Map(); // 事项名可能带人名，换成编号
      return {
        name: `用户${t + 1}`,
        persona: clean(persona),
        events: rows.map((r) => {
          if (r.matter && !matters.has(r.matter)) matters.set(r.matter, `m${matters.size + 1}`);
          return {
            time: r.time,
            source: clean(r.source),
            text: `${r.sender ? `[${names.get(r.sender) ?? r.sender}] ` : ''}${clean(r.text)}`,
            matter: matters.get(r.matter) ?? null,
            gold: r.gold,
            ...(r.marks.includes('升级') ? { escalate: true } : {}),
            ...(r.marks.includes('了结') ? { resolve: true } : {}),
          };
        }),
      };
    }),
  };
}

/** Excel 导出的中文 CSV 常是 GBK */
function read(path) {
  const bytes = readFileSync(path);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gbk').decode(bytes);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { names: { type: 'string' }, persona: { type: 'string' }, out: { type: 'string', default: 'data/anonymized.json' } },
  });
  if (!positionals.length) throw new Error('用法：node scripts/anonymize.mjs data/甲.csv [...]');
  const extra = values.names ? read(values.names).split(/\r?\n/).filter(Boolean) : [];
  const result = anonymize(positionals.map(read), extra, values.persona);
  writeFileSync(values.out, JSON.stringify(result, null, 2));
  console.log(`写入 ${values.out}：${result.scenarios.length} 条时间线，${result.scenarios.reduce((n, s) => n + s.events.length, 0)} 条消息。请人工检查有没有漏掉的人名、地址。`);
}
