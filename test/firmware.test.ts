// 固件逻辑测试：在电脑上编译运行固件源码（不是板子模拟器），串口输出接进读取器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { readLines } from '../src/adapters/serial.ts';
import type { SignalEvent } from '../src/event.ts';

const dir = fileURLToPath(new URL('../firmware/host-test/', import.meta.url));
const hasCompiler = spawnSync('c++', ['--version']).status === 0;

test('人体感应固件：预热和去抖期内不上报，其余从串口发出', { skip: !hasCompiler && '没有 C++ 编译器' }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'fw-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, 'presence');
  execFileSync('c++', ['-std=c++17', '-x', 'c++', `-I${dir}`, join(dir, 'presence.cpp'), '-o', bin]);
  const output = execFileSync(bin, { encoding: 'utf8' });

  const got: SignalEvent[] = [];
  const input = new PassThrough();
  readLines(input, (e) => got.push(e));
  input.end(output);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.length, 2); // 40 秒和 80 秒
  assert.equal(got[0].source, 'hw.cat-presence');
  assert.equal(got[0].kind, 'motion');
});

test('称重固件：稳定后发一次，重量变了再发，短暂放一下不发；没有 WiFi 也不漏', { skip: !hasCompiler && '没有 C++ 编译器' }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'fw-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, 'scale');
  execFileSync('c++', ['-std=c++17', '-x', 'c++', `-I${dir}`, join(dir, 'scale.cpp'), '-o', bin]);
  const output = execFileSync(bin, { encoding: 'utf8' });

  const got: SignalEvent[] = [];
  const input = new PassThrough();
  readLines(input, (e) => got.push(e));
  input.end(output);
  await new Promise((r) => setTimeout(r, 20));
  const kg = got.map((e) => Math.round(Number(e.value) * 10) / 10);
  assert.deepEqual(kg, [4.2, 4.5, 4.5]);
  assert.equal(got[0].kind, 'weight');
});
