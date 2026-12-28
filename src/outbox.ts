// 要交给外部程序（如 Linger）的消息队列。只在内存里，最多留 200 条。
export interface Item {
  id: string;
  text: string;
}

export class Outbox {
  private items: Item[] = [];
  private count = 0;
  private epoch = Date.now().toString(36); // 重启后编号不会和上次撞

  add(text: string): void {
    this.items.push({ id: `${this.epoch}-${++this.count}`, text });
    if (this.items.length > 200) this.items.shift();
  }

  /** 游标之后的第一条；游标不认识（重启过或太旧）就从头给 */
  next(after: string): Item | null {
    const at = this.items.findIndex((i) => i.id === after);
    return this.items[at + 1] ?? null;
  }
}
