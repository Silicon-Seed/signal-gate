// 网页接口：硬件和脚本往这里发事件。
// /ingest 同时认本项目的格式和「养宠新手助手」固件的格式 {device,type,value,unit}。
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { normalize, type SignalEvent } from '../event.ts';

const MAX_BODY = 64 * 1024;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const MAX_IMAGE_BODY = 6 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function fromBody(body: Record<string, unknown>): SignalEvent {
  if (body.source === undefined && typeof body.type === 'string') {
    return normalize({
      source: `hw.${String(body.device || 'unknown')}`,
      kind: body.type,
      value: body.value,
      unit: body.unit,
      payload: body.note ? { note: body.note } : {},
    });
  }
  return normalize(body);
}

/** 摄像头固件的格式 {device, image}；只认 JPEG 和 PNG */
export function imageFromBody(body: Record<string, unknown>): { event: SignalEvent; url: string } {
  const raw = typeof body.image === 'string' ? body.image.trim() : '';
  const match = /^(?:data:image\/(?:jpeg|jpg|png);base64,)?([A-Za-z0-9+/\s]+={0,2})$/.exec(raw);
  if (!match) throw new Error('image must be base64 jpeg or png');
  const data = match[1].replace(/\s+/g, '');
  const type = data.startsWith('iVBOR') ? 'png' : data.startsWith('/9j/') ? 'jpeg' : null;
  if (!type) throw new Error('image must be jpeg or png');
  const event = normalize({
    id: `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    source: `hw.${String(body.device || 'camera')}`,
    kind: 'snapshot',
    value: '画面',
  });
  return { event, url: `data:image/${type};base64,${data}` };
}

function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => {
      if (size > limit) return reject(new Error('body too large'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

export function serve(port: number, host: string, onEvent: (e: SignalEvent) => void,
  onChat: (text: string) => Promise<string>, onImage?: (e: SignalEvent, url: string) => void,
  onOutbox?: (after: string) => unknown): Server {
  const server = createServer(async (req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const local = LOOPBACK.has(req.socket.remoteAddress ?? '');
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
      // 提醒内容只给本机读
      if (req.method === 'GET' && req.url?.startsWith('/outbox') && onOutbox) {
        if (!local || !LOCAL_HOST.test(req.headers.host ?? '')) return send(403, { error: 'local only' });
        return send(200, { item: onOutbox(new URL(req.url, 'http://local').searchParams.get('after') ?? '') });
      }
      if (req.method !== 'POST') return send(404, { error: 'not found' });
      // 要求 JSON 类型，网页跨站脚本就没法偷偷发请求
      if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'json only' });
      if (req.url === '/ingest') {
        onEvent(fromBody(await readJson(req)));
        return send(200, { ok: true });
      }
      if (req.url === '/snapshot' && onImage) {
        const { event, url } = imageFromBody(await readJson(req, MAX_IMAGE_BODY));
        onImage(event, url);
        return send(200, { ok: true });
      }
      if (req.url === '/chat') {
        // 聊天只许本机用，即使端口开放给了局域网里的传感器
        if (!local || !LOCAL_HOST.test(req.headers.host ?? '')) {
          return send(403, { error: 'local only' });
        }
        const body = await readJson(req);
        if (typeof body.text !== 'string' || !body.text.trim()) return send(400, { error: 'text required' });
        return send(200, { reply: await onChat(body.text) });
      }
      send(404, { error: 'not found' });
    } catch (err) {
      send(400, { error: (err as Error).message });
    }
  });
  server.listen(port, host);
  return server;
}
