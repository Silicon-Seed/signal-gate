// 本机信号：前台应用、系统负载、磁盘空间。只用系统自带命令，不需要额外权限。
import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { promisify } from 'node:util';
import { normalize, type SignalEvent } from '../event.ts';

const run = promisify(execFile);

async function frontApp(): Promise<string | null> {
  const front = (await run('lsappinfo', ['front'])).stdout.trim();
  if (!front) return null;
  const info = (await run('lsappinfo', ['info', '-only', 'name', front])).stdout;
  // 不同系统版本输出不一样："LSDisplayName"="X" 或 "X" ASN:…
  return /="([^"]*)"/.exec(info)?.[1] ?? /^"([^"]+)" ASN:/.exec(info)?.[1] ?? null;
}

export function watchMac(onEvent: (e: SignalEvent) => void, intervalMs = 5000): () => void {
  let lastApp = '';
  let diskLow = false;
  let lastLoad = 0;
  const tick = async () => {
    const emit = (source: string, kind: string, value: string | number, unit = '') =>
      onEvent(normalize({ source, kind, value, unit }));
    try {
      const app = await frontApp();
      if (app && app !== lastApp) {
        lastApp = app;
        emit('device.screen', 'app_focus', app);
      }
      if (Date.now() - lastLoad >= 60_000) {
        lastLoad = Date.now();
        emit('device.system', 'load', Number(loadavg()[0].toFixed(2)));
      }
      const disk = await statfs('/');
      const free = disk.bavail / disk.blocks;
      // 只在状态变化时报一次
      if (free < 0.1 && !diskLow) emit('device.system', 'notice', `磁盘剩余空间只有 ${Math.round(free * 100)}%`);
      diskLow = free < 0.1;
    } catch (err) {
      console.error('读取本机状态失败：', (err as Error).message);
    }
  };
  void tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}
