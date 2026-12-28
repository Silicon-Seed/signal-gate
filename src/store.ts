// 先落盘再处理：进程中途退出，事件也不丢。
import { DatabaseSync } from 'node:sqlite';
import type { SignalEvent } from './event.ts';

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS events_state ON events(state, seq);
    `);
    // 上次没处理完的放回队列
    this.db.exec("UPDATE events SET state = 'pending' WHERE state = 'processing'");
  }

  /** 返回 false 表示同一 id 已经收过 */
  add(event: SignalEvent): boolean {
    const out = this.db.prepare('INSERT OR IGNORE INTO events (id, body) VALUES (?, ?)')
      .run(event.id, JSON.stringify(event));
    return Number(out.changes) === 1;
  }

  claim(): SignalEvent | null {
    const row = this.db.prepare(`
      UPDATE events SET state = 'processing'
      WHERE seq = (SELECT seq FROM events WHERE state = 'pending' ORDER BY seq LIMIT 1)
      RETURNING body`).get() as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as SignalEvent) : null;
  }

  done(id: string): void {
    this.db.prepare("UPDATE events SET state = 'done' WHERE id = ?").run(id);
  }

  requeue(id: string): void {
    this.db.prepare("UPDATE events SET state = 'pending' WHERE id = ?").run(id);
  }

  /** 判为“晚点汇总”、还没给用户看过的 */
  hold(event: SignalEvent): void {
    this.db.prepare("UPDATE events SET state = 'digest', body = ? WHERE id = ?").run(JSON.stringify(event), event.id);
  }

  held(): SignalEvent[] {
    return this.list('digest');
  }

  pending(): SignalEvent[] {
    return this.list('pending');
  }

  private list(state: string): SignalEvent[] {
    const rows = this.db.prepare('SELECT body FROM events WHERE state = ? ORDER BY seq').all(state) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as SignalEvent);
  }

  count(state: 'pending' | 'processing' | 'done'): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE state = ?').get(state) as { n: number }).n;
  }

  close(): void {
    this.db.close();
  }
}
