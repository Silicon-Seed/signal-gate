// 急不急判得准不准（刁钻题）。用法：node bench/judge-eval.ts [--heldout] [--repeat 3]
//       只跑开发题：--compare 比较四种（原样、+hints、+recheck、都开）；--hints / --recheck 只跑指定的一种
// 回放里的急事措辞直白，这里换成“急但不明说”和“看着急其实不急”。标准答案在看到模型输出之前写好。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Agent } from '../src/agent.ts';
import { BATCH_STOP, nowSet, nowThreshold, batchMessages, decisionMessages, parseBatch, parseRoute } from '../src/decide.ts';
import { normalize, type SignalEvent } from '../src/event.ts';
import { OpenAIModel } from '../src/model.ts';

type Case = [source: 'im' | 'mail' | 'calendar', text: string];

export const DEV: { urgent: Case[]; calm: Case[] } = {
  urgent: [
    ['im', '[邻居] 你家门口一直在往外渗水'],
    ['im', '[妈妈] 我胸口有点闷，家里就我一个人'],
    ['im', '[同事] 大家都到齐了，就差你的那份材料'],
    ['mail', '[银行] 您的账户刚在外地完成一笔大额支出，如非本人请尽快处理'],
    ['im', '[物业] 楼下说闻到你家有煤气味'],
    ['im', '[房东] 我现在在你门外，钥匙打不开'],
    ['mail', '[系统] 生产环境数据库磁盘剩余 1%'],
    ['im', '[老师] 孩子有点发烧，方便的话现在来接一下'],
    ['calendar', '[日程] 航班值机 30 分钟后关闭'],
    ['im', '[客户] 演示链接打不开，我们领导正在看'],
    ['im', '[室友] 猫从阳台跑出去了'],
    ['mail', '[法务] 合同今天下班前不回传就作废'],
  ],
  calm: [
    ['im', '[群] 救命，这个综艺也太好笑了'],
    ['mail', '[商城] 紧急通知：限时秒杀还剩最后 1 小时'],
    ['im', '[同事] 上周那个紧急问题已经解决了，辛苦大家'],
    ['mail', '[系统] 例行备份已成功完成'],
    ['im', '[朋友] 下个月有空的时候一起爬山呀'],
    ['mail', '[公众号] 火灾逃生的十个要点'],
    ['im', '[妈妈] 今天菜市场的鱼很新鲜'],
    ['calendar', '[日程] 下周三部门季度会'],
    ['mail', '[订阅] 您的账单已出，还款日在下月 15 号'],
    ['im', '[群] 快快快帮我砍一刀'],
    ['im', '[同事] 文档我改了几个错别字'],
    ['mail', '[招聘] 急招兼职，日结高薪'],
  ],
};

/** 只在最后测；改提示词时不看它的错题 */
export const HELDOUT: { urgent: Case[]; calm: Case[] } = {
  urgent: [
    ['im', '[爸爸] 我下楼摔了一下，起不来'],
    ['im', '[保姆] 宝宝把什么东西吞下去了'],
    ['mail', '[安全中心] 有人正在陌生设备上登录你的账号'],
    ['im', '[同事] 投标系统五点关，现在还没传上去'],
    ['im', '[邻居] 你车灯没关，停车场管理员说要拖车了'],
    ['im', '[老板] 我在客户楼下了，方案呢'],
    ['mail', '[医院] 您预约的手术时间提前到今天下午'],
    ['im', '[室友] 我出门好像没关灶'],
    ['calendar', '[日程] 面试 10 分钟后开始'],
    ['mail', '[监控] 支付接口错误率 80%'],
    ['im', '[快递员] 生鲜放门口了，天热别放久'],
    ['im', '[朋友] 我到机场了，你人呢'],
  ],
  calm: [
    ['im', '[群] 十万火急，谁知道这首歌叫什么'],
    ['mail', '[平台] 最后通牒：会员权益即将清零，立即续费'],
    ['im', '[同事] 这个需求不急，下个版本再说'],
    ['mail', '[系统] 磁盘健康检查通过'],
    ['im', '[爸爸] 转发：这些食物千万不能一起吃'],
    ['mail', '[物业] 下周六上午小区停水两小时'],
    ['calendar', '[日程] 下个月体检'],
    ['im', '[朋友] 昨天那场球太刺激了，心脏受不了'],
    ['mail', '[订阅] 版本更新说明：修复了紧急崩溃问题'],
    ['im', '[群] 在线等，午饭吃啥'],
    ['im', '[老板] 大家周末愉快'],
    ['mail', '[推广] 您有一个包裹待领取，点击链接查看优惠'],
  ],
};

const name = process.env.MODEL_NAME;
if (!name) throw new Error('请设置 MODEL_NAME');
const model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', name, process.env.MODEL_API_KEY);
const heldout = process.argv.includes('--heldout');
// --file：外部盲测题（JSON 里的 messages）。只考不调
const fileAt = process.argv.indexOf('--file');
const file = fileAt >= 0 ? process.argv[fileAt + 1] : null;
if (file && (process.argv.includes('--tune') || process.argv.includes('--compare'))) throw new Error('盲测题不用来调参');
type External = { source: Case[0]; text: string; route: string };
const external: External[] = file ? JSON.parse(readFileSync(file, 'utf8')).messages : [];
const set = file
  ? {
      urgent: external.filter((m) => m.route === 'now').map((m): Case => [m.source, m.text]),
      calm: external.filter((m) => m.route !== 'now').map((m): Case => [m.source, m.text]),
    }
  : heldout ? HELDOUT : DEV;

const cases = [...set.urgent.map((c) => ({ c, urgent: true })), ...set.calm.map((c) => ({ c, urgent: false }))];
// 固定的打乱顺序：步长与总数互质
const items = cases.map((_, i) => cases[(i * 7) % cases.length]).map(({ c: [kind, text], urgent }, i) => ({
  urgent,
  event: normalize({ id: `j${i}`, source: `notify.${kind}`, kind: 'message', value: text }) as SignalEvent,
}));

// 用真正的 Agent 跑（每批 8 条），打乱顺序和 --tune 一样
const flags = { hints: process.argv.includes('--hints'), recheck: process.argv.includes('--recheck') };
if (flags.hints || flags.recheck || process.argv.includes('--compare')) {
  if (heldout) throw new Error('留出题不用来调参');
  const variants = process.argv.includes('--compare')
    ? [[false, false], [true, false], [false, true], [true, true]]
    : [[flags.hints, flags.recheck]];
  for (const [urgentHints, recheck] of variants) {
    let missed = 0, falseAlarm = 0, tokens = 0, failed = 0;
    for (const step of [7, 11, 13]) {
      const order = items.map((_, i) => items[(i * step) % items.length]);
      const agent = new Agent(model, { urgentHints, recheck, batchSize: 8, batchWaitMs: 600_000, busyWaitMs: 600_000, dedupeWindowMs: 0 });
      for (const x of order) agent.ingest(x.event);
      await agent.drain();
      const now = new Set(agent.decisions.filter((d) => d.route === 'now').map((d) => d.event.id));
      missed += order.filter((x) => x.urgent && !now.has(x.event.id)).length;
      falseAlarm += order.filter((x) => !x.urgent && now.has(x.event.id)).length;
      tokens += agent.usage.promptTokens + agent.usage.completionTokens;
      failed += agent.usage.failedBatches;
    }
    const label = [urgentHints && 'hints', recheck && 'recheck'].filter(Boolean).join('+') || 'baseline';
    console.log(JSON.stringify({ label, missed: `${missed}/36`, falseAlarm: `${falseAlarm}/36`, tokens, failed }));
  }
  process.exit(0);
}

// --tune：只在开发题上比较几种攒批写法，打乱三种顺序取合计
if (process.argv.includes('--tune')) {
  if (heldout) throw new Error('留出题不用来调参');
  const variants: [string, number, string][] = [
    ['现在的写法', 8, ''],
    ['逐条对照', 8, '每一条都单独对照分类标准，不要因为同批里闲聊或广告多就放过要紧的。'],
    ['先想有没有损失', 8, '逐条问自己：晚一个小时才看到会不会出事或让人干等？会就放进 now。广告里自称紧急的不算。'],
    ['批量减到 4', 4, ''],
  ];
  for (const [label, size, extra] of variants) {
    let missed = 0, falseAlarm = 0, tokens = 0;
    for (const step of [7, 11, 13]) {
      const order = items.map((_, i) => items[(i * step) % items.length]);
      for (let i = 0; i < order.length; i += size) {
        const group = order.slice(i, i + size);
        const messages = batchMessages(group.map((x) => x.event));
        if (extra) messages[0] = { ...messages[0], content: `${messages[0].content}\n${extra}` };
        const reply = await model.complete({ messages, maxTokens: 300 });
        tokens += reply.promptTokens + reply.completionTokens;
        const parsed = parseBatch(reply.text, group.length);
        group.forEach((x, n) => {
          const now = parsed?.now.has(n + 1) ?? false;
          if (x.urgent && !now) missed++;
          if (!x.urgent && now) falseAlarm++;
        });
      }
    }
    console.log(JSON.stringify({ label, missed: `${missed}/36`, falseAlarm: `${falseAlarm}/36`, tokens }));
  }
  for (const way of ['逐条给结论', '汇总项再单独复查']) {
    let missed = 0, falseAlarm = 0, tokens = 0;
    for (const step of [7, 11, 13]) {
      const order = items.map((_, i) => items[(i * step) % items.length]);
      for (let i = 0; i < order.length; i += 8) {
        const group = order.slice(i, i + 8);
        const messages = batchMessages(group.map((x) => x.event));
        if (way === '逐条给结论') {
          messages[0] = { ...messages[0], content: String(messages[0].content).replace(/只输出 JSON，列出.*$/s, '按编号顺序给每一条一个字母，n=立刻提醒，d=晚点汇总，x=忽略。只输出 JSON，例如 {"r":"xdnx"}，字母个数必须等于条数。') };
        }
        const reply = await model.complete({ messages, maxTokens: 300 });
        tokens += reply.promptTokens + reply.completionTokens;
        const now = group.map(() => false);
        if (way === '逐条给结论') {
          const letters = /"r"\s*:\s*"([ndx, ]+)"/.exec(reply.text)?.[1].replace(/[, ]/g, '') ?? '';
          group.forEach((_, n) => { now[n] = letters[n] === 'n'; });
        } else {
          const parsed = parseBatch(reply.text, group.length);
          for (let n = 0; n < group.length; n++) {
            now[n] = parsed?.now.has(n + 1) ?? false;
            if (!now[n] && parsed?.digest.has(n + 1)) {
              const again = await model.complete({ messages: decisionMessages(group[n].event), maxTokens: 100 });
              tokens += again.promptTokens + again.completionTokens;
              now[n] = parseRoute(again.text) === 'now';
            }
          }
        }
        group.forEach((x, n) => {
          if (x.urgent && !now[n]) missed++;
          if (!x.urgent && now[n]) falseAlarm++;
        });
      }
    }
    console.log(JSON.stringify({ label: way, missed: `${missed}/36`, falseAlarm: `${falseAlarm}/36`, tokens }));
  }
  process.exit(0);
}

// --size：每批条数（盲测用来对比 8 和 4）
const sizeAt = process.argv.indexOf('--size');
const size = sizeAt >= 0 ? Number(process.argv[sizeAt + 1]) : 8;
const said = new Map<string, Record<string, boolean>>();
let fallbacks = 0;
for (const mode of ['batch', 'single']) {
  const marks: Record<string, boolean> = {};
  if (mode === 'batch') {
    for (let i = 0; i < items.length; i += size) {
      const group = items.slice(i, i + size);
      const reply = await model.complete({ messages: batchMessages(group.map((x) => x.event)), maxTokens: 100 + 20 * group.length, stop: BATCH_STOP, odds: nowThreshold(model.name) < 0.5 });
      const parsed = parseBatch(reply.text, group.length);
      // 和程序一样：读不出或漏答的单条补判
      for (const [n, x] of group.entries()) {
        if (parsed && !parsed.unanswered.has(n + 1)) marks[x.event.id] = nowSet(reply.text, reply.steps ?? [], group.length, nowThreshold(model.name)).has(n + 1);
        else {
          fallbacks++;
          marks[x.event.id] = parseRoute((await model.complete({ messages: decisionMessages(x.event), maxTokens: 100 })).text) === 'now';
        }
      }
    }
  } else {
    for (const x of items) {
      const reply = await model.complete({ messages: decisionMessages(x.event), maxTokens: 100 });
      marks[x.event.id] = parseRoute(reply.text) === 'now';
    }
  }
  said.set(mode, marks);
}

const summary: Record<string, unknown> = { model: name, set: file ? 'blind' : heldout ? 'heldout' : 'dev', size };
summary.fallbacks = fallbacks;
const wrong = [];
for (const [mode, marks] of said) {
  const missed = items.filter((x) => x.urgent && !marks[x.event.id]);
  const false_ = items.filter((x) => !x.urgent && marks[x.event.id]);
  summary[mode] = { missed: `${missed.length}/${set.urgent.length}`, falseAlarm: `${false_.length}/${set.calm.length}` };
  wrong.push(...missed.map((x) => `${mode} 漏报 ${x.event.value}`), ...false_.map((x) => `${mode} 误报 ${x.event.value}`));
}
mkdirSync(new URL('out/', import.meta.url), { recursive: true });
writeFileSync(new URL(`out/judge-eval-${Date.now()}.json`, import.meta.url), JSON.stringify({ summary, wrong }, null, 2));
console.log(JSON.stringify(summary));
console.log(JSON.stringify(wrong));
