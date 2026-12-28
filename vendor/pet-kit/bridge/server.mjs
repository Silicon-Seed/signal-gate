#!/usr/bin/env node
// 本地桥接：给 PWA 同步状态，给 ESP32 / 摄像头 / 脚本一个简单的 HTTP 入口。
// GET /snapshots 返回最近 50 张快照（按 mtime 从新到旧），mtime 为 ISO 8601 字符串。
// 零依赖：node bridge/server.mjs
// 给局域网设备访问：HOST=0.0.0.0 node bridge/server.mjs（无鉴权，只在可信局域网用）
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(DIR, '..');
const SNAP_DIR = join(DIR, 'snapshots');
const DATA = process.env.PET_KIT_DATA || join(DIR, 'data.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 1_000_000;
const MAX_SNAPSHOT_BODY = 6 * 1024 * 1024;
const MAX_SNAPSHOTS = 20;

const EMPTY = { schema: 2, profile: {}, checklist: [], schedule: [], weights: [], events: [], devices: [] };
const ARRAYS = ['checklist', 'schedule', 'weights', 'events', 'devices'];

function load() {
  try {
    const s = JSON.parse(readFileSync(DATA, 'utf8'));
    const out = Object.assign({}, EMPTY, s && typeof s === 'object' && !Array.isArray(s) ? s : {});
    for (const k of ARRAYS) if (!Array.isArray(out[k])) out[k] = [];
    return out;
  } catch {
    return structuredClone(EMPTY);
  }
}

function save(s) {
  mkdirSync(dirname(DATA), { recursive: true });
  const tmp = `${DATA}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, DATA);
}

const uid = () => Math.random().toString(36).slice(2, 9);
const pad = n => String(n).padStart(2, '0');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) tooLarge = true;
      else if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('body too large'));
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,PUT,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...cors });
  res.end(JSON.stringify(obj));
}

function isValidState(s) {
  return s && typeof s === 'object' &&
    Array.isArray(s.checklist) && Array.isArray(s.schedule) && Array.isArray(s.weights);
}

const clients = new Set();
function broadcast() {
  const payload = `data: ${JSON.stringify(load())}\n\n`;
  for (const res of clients) {
    if (!res.writableEnded) res.write(payload);
  }
}

// 静态文件白名单，禁止路径穿越
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'application/javascript; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png']
};

function serveStatic(req, res, pathname) {
  const entry = STATIC[pathname];
  if (!entry) return false;
  let buf;
  try { buf = readFileSync(join(ROOT, entry[0])); }
  catch { send(res, 404, { error: 'not found' }); return true; }
  res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache', ...cors });
  res.end(req.method === 'HEAD' ? undefined : buf);
  return true;
}

const SNAP_NAME = /^[A-Za-z0-9._-]+\.(jpe?g|png)$/;
const SNAP_LIST_MAX = 50;

// 列表项的 mtime 为 ISO 8601 字符串（例如 2026-12-22T05:30:00.000Z）
function listSnapshots() {
  let names;
  try { names = readdirSync(SNAP_DIR); } catch { return []; }
  const files = [];
  for (const name of names) {
    if (!SNAP_NAME.test(name) || name.includes('..')) continue;
    let st;
    try { st = statSync(join(SNAP_DIR, name)); } catch { continue; }
    if (!st.isFile()) continue;
    files.push({ name, mtimeMs: st.mtimeMs, size: st.size });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, SNAP_LIST_MAX).map(f => ({
    name: f.name,
    url: `/snapshots/${f.name}`,
    mtime: new Date(f.mtimeMs).toISOString(),
    size: f.size
  }));
}

function pruneSnapshots() {
  let names;
  try { names = readdirSync(SNAP_DIR); } catch { return; }
  const files = names
    .filter(n => SNAP_NAME.test(n) && !n.includes('..'))
    .map(n => {
      const p = join(SNAP_DIR, n);
      try { return { p, mtime: statSync(p).mtimeMs }; } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  for (const f of files.slice(MAX_SNAPSHOTS)) {
    try { unlinkSync(f.p); } catch {}
  }
}

function decodeImage(image) {
  if (typeof image !== 'string' || !image.trim()) throw new Error('image required');
  let b64 = image.trim();
  let ext = 'jpg';
  const m = /^data:image\/(jpeg|jpg|png);base64,([\s\S]*)$/i.exec(b64);
  if (m) {
    ext = m[1].toLowerCase() === 'png' ? 'png' : 'jpg';
    b64 = m[2];
  } else if (b64.startsWith('data:')) {
    throw new Error('unsupported image data url');
  }
  b64 = b64.replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1) {
    throw new Error('invalid base64 image');
  }
  if (b64.length % 4) b64 += '='.repeat(4 - (b64.length % 4));
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new Error('empty image');
  if (ext === 'jpg' && buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = 'png';
  return { buf, ext };
}

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/health' && req.method === 'GET') {
      return send(res, 200, { ok: true });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(req, res, url.pathname)) {
      return;
    }
    if (url.pathname === '/snapshots') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return send(res, 405, { error: 'method not allowed' });
      }
      const body = JSON.stringify({ snapshots: listSnapshots() });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...cors
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if (url.pathname.startsWith('/snapshots/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let name;
      try { name = decodeURIComponent(url.pathname.slice('/snapshots/'.length)); } catch { name = ''; }
      if (!SNAP_NAME.test(name) || name.includes('..')) return send(res, 400, { error: 'invalid filename' });
      let buf;
      try { buf = readFileSync(join(SNAP_DIR, name)); }
      catch { return send(res, 404, { error: 'not found' }); }
      res.writeHead(200, {
        'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg',
        'Cache-Control': 'no-cache',
        ...cors
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }
    if (url.pathname === '/state' && req.method === 'GET') {
      return send(res, 200, load());
    }
    if (url.pathname === '/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...cors
      });
      res.write(`data: ${JSON.stringify(load())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (url.pathname === '/state' && req.method === 'PUT') {
      const body = await readBody(req);
      if (!isValidState(body)) return send(res, 400, { error: 'invalid state' });
      save(Object.assign({}, EMPTY, body, { schema: 2 }));
      broadcast();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/ingest' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || typeof body.type !== 'string' || !body.type.trim()) {
        return send(res, 400, { error: 'type required' });
      }
      const s = load();
      const device = String(body.device || 'unknown').slice(0, 40);
      const type = body.type.trim().slice(0, 40);
      const event = {
        id: uid(),
        ts: new Date().toISOString(),
        device,
        type,
        value: body.value ?? null,
        unit: body.unit != null ? String(body.unit).slice(0, 10) : '',
        note: body.note != null ? String(body.note).slice(0, 300) : ''
      };
      s.events.push(event);
      if (s.events.length > 500) s.events = s.events.slice(-500);
      const d = s.devices.find(x => x.name === device);
      if (d) d.lastSeen = event.ts; else s.devices.push({ name: device, lastSeen: event.ts });
      if (type === 'weight' && typeof body.value === 'number' && body.value > 0 && body.value < 100) {
        const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : today();
        s.weights = s.weights.filter(w => w.date !== date);
        s.weights.push({ id: uid(), date, kg: body.value });
      }
      save(s);
      broadcast();
      return send(res, 200, { ok: true, event });
    }
    if (url.pathname === '/snapshot' && req.method === 'POST') {
      const body = await readBody(req, MAX_SNAPSHOT_BODY);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'invalid body' });
      const { buf, ext } = decodeImage(body.image);
      mkdirSync(SNAP_DIR, { recursive: true });
      const filename = `${Date.now().toString(36)}-${uid()}.${ext}`;
      writeFileSync(join(SNAP_DIR, filename), buf);
      pruneSnapshots();
      const s = load();
      const device = String(body.device || 'camera').slice(0, 40);
      const type = (typeof body.type === 'string' && body.type.trim() ? body.type.trim() : 'camera').slice(0, 40);
      const event = {
        id: uid(),
        ts: new Date().toISOString(),
        device,
        type,
        value: null,
        unit: '',
        note: body.note != null ? String(body.note).slice(0, 300) : '',
        image: `/snapshots/${filename}`
      };
      s.events.push(event);
      if (s.events.length > 500) s.events = s.events.slice(-500);
      const d = s.devices.find(x => x.name === device);
      if (d) d.lastSeen = event.ts; else s.devices.push({ name: device, lastSeen: event.ts });
      save(s);
      broadcast();
      return send(res, 200, { ok: true, url: event.image, event });
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 400, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`pet-kit bridge on http://${HOST}:${PORT} (data: ${DATA})`);
});
