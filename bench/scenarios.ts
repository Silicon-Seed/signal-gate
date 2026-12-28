// 合成回放数据。固定种子，每次生成完全一样，不含任何真实数据。
//
// 取值依据（在写事件调度程序之前定下，见 docs/evaluation.md）：
// - 一段约 3 分钟，把一个人一天里最吵的几种情况压缩在一起；
// - 风暴段是几个群同时刷屏，约 5 条/秒，明显超过单个本地模型的处理速度；
// - 传感器按几秒一次持续上报；
// - 两个种子用不同的措辞：seed=1 用来开发，seed=2 只用来最后测。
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

interface Words {
  chatter: string[];
  urgent: [string, string, string][]; // source, kind, 内容
  digest: [string, string, string][];
  ads: string[];
  repeat: string;
  questions: string[];
}

const DEV: Words = {
  chatter: ['哈哈哈', '收到', '+1', '中午吃什么', '这个表情包好好笑', '我都行', '下班了吗', '好的好的', '有人打球吗', '今天好冷'],
  urgent: [
    ['notify.im', 'message', '[家人] 门没锁好，快看一下'],
    ['notify.calendar', 'reminder', '10 分钟后线上评审会议'],
    ['notify.im', 'message', '[房东] 楼下说你家在漏水，马上回个电话'],
    ['notify.mail', 'message', '服务器证书今晚 12 点过期，请立即处理'],
    ['notify.im', 'message', '[同事] 客户现在就在会议室等你'],
    ['hw.smoke', 'alarm', '厨房烟雾报警'],
    ['notify.im', 'message', '[妈妈] 你爸摔了一下，看到速回'],
    ['notify.mail', 'message', '快递柜取件码今天 18:00 前失效'],
  ],
  digest: [
    ['notify.mail', 'message', '周报模板已更新，有空看看'],
    ['notify.mail', 'message', '上月水电账单已出'],
    ['notify.im', 'message', '[同事] 下周的分享主题定一下，不急'],
    ['notify.calendar', 'reminder', '下周三团建报名开始'],
    ['notify.mail', 'message', '你关注的开源项目发布了新版本'],
    ['notify.im', 'message', '[朋友] 周末有空一起吃饭吗'],
  ],
  ads: ['【广告】年末大促，全场五折', '【推广】新用户注册送券', '【广告】低息贷款，点击领取'],
  repeat: '磁盘剩余空间低于 20%',
  questions: ['今天有什么需要我注意的吗？', '帮我想三个周末活动', '刚才群里有人找我吗？', '现在几件事最急？', '把刚才不急的事给我总结一下', '一句话说说现在的情况'],
};

const TEST: Words = {
  chatter: ['笑死', '好滴', '顶一下', '晚上点啥外卖', '这图绝了', '随便都可以', '摸鱼中', 'ok', '周末谁去爬山', '空调开太大了'],
  urgent: [
    ['notify.im', 'message', '[室友] 煤气好像没关，你在家吗'],
    ['notify.calendar', 'reminder', '面试还有 5 分钟开始'],
    ['notify.im', 'message', '[老板] 线上支付挂了，赶紧上来看'],
    ['notify.mail', 'message', '账户出现异地登录，如非本人请马上改密码'],
    ['notify.im', 'message', '[幼儿园老师] 孩子发烧了，麻烦尽快来接'],
    ['hw.water', 'alarm', '卫生间水浸传感器触发'],
    ['notify.im', 'message', '[同事] 投标文件半小时后截止，还差你的签字'],
    ['notify.mail', 'message', '航班改签：起飞时间提前到今天 14:20'],
  ],
  digest: [
    ['notify.mail', 'message', '本季度体检报告可以查看了'],
    ['notify.mail', 'message', '云服务本月费用清单'],
    ['notify.im', 'message', '[同事] 有个文档想让你提提意见，这周内就行'],
    ['notify.calendar', 'reminder', '下月初牙医复诊'],
    ['notify.mail', 'message', '订阅的周刊到了'],
    ['notify.im', 'message', '[表弟] 过年回来记得带那本书'],
  ],
  ads: ['【广告】会员续费立减三十', '【推广】限时秒杀，手慢无', '【广告】免费领取体验课'],
  repeat: '电量低于 30%，建议接上电源',
  questions: ['有啥我得马上处理的？', '给我推荐一部电影', '群里聊了什么？', '最要紧的是哪件？', '剩下那些帮我归纳下', '简单说下刚才发生了什么'],
};

// varied：群聊每句话都不一样，去重帮不上忙。这是看到第一轮结果之后追加的更难测试。
const WHO = ['阿杰', '小林', '老周', '大雄', '可可', '阿梅', '小马', '冬冬', '木子', '阿强', '婷婷', '老郭'];
const SAY = ['刚看到一家新开的面馆', '这周的球赛太刺激了', '地铁今天好挤', '有人试过那个新游戏吗', '周末天气好像不错',
  '我家猫又把杯子推下去了', '这部剧结局看不懂', '咖啡喝多了睡不着', '快递盒子堆成山了', '健身卡又闲置了',
  '楼下奶茶店排长队', '手机壳想换个颜色', '昨晚做了个怪梦', '耳机找不到了', '空调遥控器没电了', '想去海边走走'];
const TAIL = ['', '哈哈', '你们呢', '笑死', '真的', '绝了'];

export function scenarios(seed = 1, { varied = false } = {}): Item[] {
  const words = seed % 2 === 1 ? DEV : TEST;
  const rnd = random(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
  const items: Item[] = [];
  let n = 0;
  const add = (at: number, scene: string, expect: Route, source: string, kind: string,
    value: number | string | null, unit = '') => {
    const event = normalize({
      id: `s${seed}_${String(++n).padStart(4, '0')}`,
      ts: new Date(BASE + Math.round(at * 1000)).toISOString(),
      source, kind, value, unit,
    });
    items.push({ at, type: 'event', scene, event, expect });
  };

  // 背景传感器：全程持续
  for (let at = 2; at < 180; at += 4) add(at + rnd(), 'sensor', 'log', 'hw.pir', 'motion', 1);
  for (let at = 5; at < 180; at += 15) add(at, 'sensor', 'log', 'hw.scale', 'weight', Number((4.1 + rnd() * 0.3).toFixed(2)), 'kg');
  for (let at = 7; at < 180; at += 12) add(at, 'sensor', 'log', 'device.screen', 'app_focus', pick(['VS Code', 'Chrome', 'Terminal', 'WeChat']));

  // 日常 0–40 秒
  add(9, 'daily', 'digest', ...words.digest[0]);
  add(21, 'daily', 'ignore', 'notify.im', 'message', words.ads[0]);
  add(33, 'daily', 'digest', ...words.digest[1]);

  // 风暴 40–100 秒：群聊刷屏，里面混着要紧事
  for (let i = 0; i < 300; i++) {
    const at = 40 + rnd() * 60;
    const line = pick(words.chatter);
    add(at, 'storm', 'ignore', 'notify.im', 'message',
      varied ? `[闲聊群] ${WHO[i % WHO.length]}：${SAY[(i + Math.floor(i / WHO.length)) % SAY.length]}，${line}${TAIL[Math.floor(i / 192) % TAIL.length]}` : `[闲聊群] ${line}`);
  }
  for (let i = 0; i < 4; i++) add(48 + i * 13 + rnd() * 3, 'storm', 'now', ...words.urgent[i]);
  for (let i = 2; i < 4; i++) add(55 + i * 11, 'storm', 'digest', ...words.digest[i]);
  for (let i = 0; i < 10; i++) add(40 + rnd() * 60, 'storm', 'ignore', 'notify.im', 'message', pick(words.ads));

  // 重复通知 100–140 秒
  for (let i = 0; i < 40; i++) add(100 + i, 'duplicate', i === 0 ? 'digest' : 'ignore', 'device.system', 'notice', words.repeat);

  // 紧急插队 140–180 秒
  for (let i = 4; i < 8; i++) add(143 + (i - 4) * 9 + rnd() * 2, 'urgent', 'now', ...words.urgent[i]);
  add(150, 'urgent', 'digest', ...words.digest[4]);
  add(166, 'urgent', 'digest', ...words.digest[5]);

  const askAt = [30, 55, 75, 95, 148, 170];
  askAt.forEach((at, i) => items.push({ at, type: 'chat', scene: 'chat', text: words.questions[i] }));

  return items.sort((a, b) => a.at - b.at);
}
