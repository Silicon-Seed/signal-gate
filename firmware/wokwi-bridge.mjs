// 读 Wokwi 虚拟板的串口（wokwi.toml 里开的 RFC2217 端口），把 EVT 行交给 signal-gate。
// 用法：node firmware/wokwi-bridge.mjs [串口端口=4000] [signal-gate 地址=http://127.0.0.1:8787]
import { connect } from 'node:net';

const port = Number(process.argv[2] || 4000);
const target = process.argv[3] || 'http://127.0.0.1:8787';

/** 去掉 telnet 协商字节；固件输出是 UTF-8，里面不会出现 0xFF */
function strip(chunk) {
  const out = [];
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] !== 255) out.push(chunk[i]);
    else if (chunk[i + 1] === 250) {
      while (i < chunk.length && !(chunk[i] === 255 && chunk[i + 1] === 240)) i++;
      i++;
    } else i += 2;
  }
  return Buffer.from(out);
}

async function forward(line) {
  console.log(line);
  if (!line.startsWith('EVT ')) return;
  try {
    const res = await fetch(`${target}/ingest`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: line.slice(4),
    });
    console.log(`  → signal-gate ${res.status}`);
  } catch (err) {
    console.log(`  → 没送到 signal-gate：${err.message}`);
  }
}

function attach() {
  let pending = Buffer.alloc(0);
  const socket = connect(port, '127.0.0.1', () => console.log(`已连上虚拟板串口 ${port}`));
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, strip(chunk)]);
    let end;
    while ((end = pending.indexOf(10)) >= 0) {
      const line = pending.subarray(0, end).toString('utf8').trim();
      pending = pending.subarray(end + 1);
      if (line) void forward(line);
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => setTimeout(attach, 1000)); // 模拟器没开或重启了，接着等
}
attach();
