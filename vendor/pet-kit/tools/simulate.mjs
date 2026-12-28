#!/usr/bin/env node
// 零依赖宠物设备模拟器：向本地 bridge 发送贴近真实的事件与摄像头快照，方便演示/联调（无需硬件）。
// 用法：
//   node tools/simulate.mjs
//   BRIDGE_URL=http://localhost:8787 INTERVAL_MS=1500 node tools/simulate.mjs
//   node tools/simulate.mjs --interval=1000
//   node tools/simulate.mjs --once   # 只发一轮（事件 + 快照）后退出；成功退出码 0，失败 1
import { deflateSync } from 'node:zlib';

const argv = process.argv.slice(2);
let once = false;
let intervalMs = Number(process.env.INTERVAL_MS || 3000);
for (const a of argv) {
  if (a === '--once') once = true;
  else if (a.startsWith('--interval=')) intervalMs = Number(a.slice('--interval='.length));
  else if (a === '--help' || a === '-h') {
    console.log('用法：node tools/simulate.mjs [--once] [--interval=毫秒]\n环境变量：BRIDGE_URL（默认 http://localhost:8787）、INTERVAL_MS（默认 3000）');
    process.exit(0);
  } else {
    console.error(`未知参数：${a}（可用 --once、--interval=毫秒）`);
    process.exit(1);
  }
}
if (!Number.isFinite(intervalMs) || intervalMs < 0) {
  console.error('interval 必须是 >= 0 的毫秒数');
  process.exit(1);
}
const BRIDGE = (process.env.BRIDGE_URL || 'http://localhost:8787').replace(/\/+$/, '');

const pad = n => String(n).padStart(2, '0');
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const rand = (min, max, decimals = 0) => {
  const n = min + Math.random() * (max - min);
  return decimals ? Number(n.toFixed(decimals)) : Math.round(n);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 手写 160x120 RGB PNG：暖色渐变背景 + 猫脸/猫耳，zlib.deflateSync + CRC32
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    let c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng() {
  const W = 160, H = 120;
  const stride = W * 3 + 1;
  const raw = Buffer.alloc(stride * H);
  const cx = W / 2, cy = 72, R = 34;
  const inTri = (px, py, ax, ay, bx, by, cx2, cy2) => {
    const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
    const d2 = (px - cx2) * (by - cy2) - (bx - cx2) * (py - cy2);
    const d3 = (px - ax) * (cy2 - ay) - (cx2 - ax) * (py - ay);
    const neg = d1 < 0 || d2 < 0 || d3 < 0;
    const pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
  };
  for (let y = 0; y < H; y++) {
    raw[y * stride] = 0; // filter: None
    for (let x = 0; x < W; x++) {
      const t = y / (H - 1);
      let r = 252 - 22 * t, g = 228 - 46 * t, b = 196 - 62 * t; // 暖色渐变背景
      if (inTri(x, y, 46, 56, 56, 20, 74, 48) || inTri(x, y, W - 46, 56, W - 56, 20, W - 74, 48)) {
        r = 232; g = 150; b = 82; // 猫耳
      }
      if (inTri(x, y, 51, 50, 57, 29, 68, 46) || inTri(x, y, W - 51, 50, W - 57, 29, W - 68, 46)) {
        r = 244; g = 176; b = 150; // 内耳
      }
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy <= R * R) { r = 236; g = 160; b = 92; } // 圆脸
      const eL = (x - 67) ** 2 + (y - 67) ** 2;
      const eR = (x - 93) ** 2 + (y - 67) ** 2;
      if (eL <= 5 || eR <= 5) { r = 255; g = 250; b = 240; } // 眼睛高光
      else if (eL <= 16 || eR <= 16) { r = 48; g = 34; b = 30; } // 眼睛
      if ((x - 80) ** 2 / 12 + (y - 80) ** 2 / 8 <= 1) { r = 238; g = 120; b = 120; } // 鼻子
      const o = y * stride + 1 + x * 3;
      raw[o] = Math.max(0, Math.min(255, Math.round(r)));
      raw[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

let weightKg = 4.2;
const CORE_EVENT_MAKERS = [
  () => ({ device: 'sim-feeder', type: 'feeding', value: rand(25, 45, 1), unit: 'g', note: '模拟进食' }),
  () => ({ device: 'sim-fountain', type: 'water', value: rand(15, 50), unit: 'ml', note: '模拟饮水' }),
  () => ({ device: 'sim-litter', type: 'litter', value: 1, unit: '次', note: '模拟猫砂盆使用' }),
  () => ({ device: 'sim-pir', type: 'motion', value: rand(1, 6), unit: '次', note: '模拟活动' })
];
const OTHER_EVENT_MAKERS = [
  () => {
    if (weightKg < 4.5) weightKg = Math.min(4.5, weightKg + 0.005 + Math.random() * 0.015);
    const v = Math.max(4.0, Math.min(4.6, Number((weightKg + (Math.random() - 0.5) * 0.03).toFixed(2))));
    return { device: 'sim-scale', type: 'weight', value: v, unit: 'kg', date: localDate(), note: '模拟体重' };
  },
  () => ({ device: 'sim-camera', type: 'presence', value: 1, unit: '', note: '模拟检测到宠物' }),
  () => ({ device: 'sim-env', type: 'temp', value: rand(22, 27, 1), unit: '°C', note: '模拟环境温度' }),
  () => ({ device: 'sim-env', type: 'humidity', value: rand(45, 65), unit: '%', note: '模拟环境湿度' })
];
const ALL_EVENT_MAKERS = [...CORE_EVENT_MAKERS, ...OTHER_EVENT_MAKERS];
const pick = list => list[Math.floor(Math.random() * list.length)];
const nextEvent = () => pick(ALL_EVENT_MAKERS)();
const coreEvent = () => pick(CORE_EVENT_MAKERS)();

async function postJson(path, body) {
  const res = await fetch(BRIDGE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) throw new Error(`HTTP ${res.status}${data && data.error ? ' ' + data.error : ''}`);
  return data;
}

async function sendEvent(maker = nextEvent) {
  const ev = maker();
  try {
    await postJson('/ingest', ev);
    console.log(`[ok] ingest ${ev.type} ${ev.value}${ev.unit ? ' ' + ev.unit : ''} (${ev.device})`);
    return true;
  } catch (err) {
    console.log(`[fail] ingest ${ev.type} (${ev.device}): ${err.message}${once ? '' : `，桥接不可用（${BRIDGE}），稍后重试`}`);
    return false;
  }
}

async function sendSnapshot() {
  try {
    const payload = {
      image: 'data:image/png;base64,' + makePng().toString('base64'),
      device: 'sim-camera',
      note: '模拟快照'
    };
    const out = await postJson('/snapshot', payload);
    console.log(`[ok] snapshot ${out && out.url ? out.url : ''} (sim-camera)`);
    return true;
  } catch (err) {
    console.log(`[fail] snapshot (sim-camera): ${err.message}${once ? '' : `，桥接不可用（${BRIDGE}），稍后重试`}`);
    return false;
  }
}

if (once) {
  const evOk = await sendEvent(coreEvent);
  const snapOk = await sendSnapshot();
  process.exit(evOk && snapOk ? 0 : 1);
}

console.log(`模拟器启动：${BRIDGE}，间隔 ${intervalMs}ms（Ctrl+C 退出）`);
let round = 0;
let nextSnap = 3 + Math.floor(Math.random() * 2);
while (true) {
  round++;
  const ok = await sendEvent();
  if (ok && round >= nextSnap) {
    await sendSnapshot();
    nextSnap = round + 3 + Math.floor(Math.random() * 2);
  }
  if (intervalMs > 0) await sleep(intervalMs);
}
