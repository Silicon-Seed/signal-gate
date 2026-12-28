// 串口：固件打印以 "EVT " 开头的一行 JSON，这里读进来。虚拟板和真板走同一条路。
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { SignalEvent } from '../event.ts';
import { fromBody } from './http.ts';

export function readLines(input: Readable, onEvent: (e: SignalEvent) => void): void {
  createInterface({ input }).on('line', (line) => {
    if (!line.startsWith('EVT ')) return; // 其他是调试输出
    try {
      onEvent(fromBody(JSON.parse(line.slice(4))));
    } catch (err) {
      console.error('串口数据看不懂：', (err as Error).message);
    }
  });
}

export function watchSerial(path: string, onEvent: (e: SignalEvent) => void, baud = 115200): () => void {
  execFileSync('stty', ['-f', path, String(baud), 'raw', '-echo']);
  const stream = createReadStream(path);
  stream.on('error', (err) => console.error('串口断开：', err.message));
  readLines(stream, onEvent);
  return () => stream.destroy();
}
