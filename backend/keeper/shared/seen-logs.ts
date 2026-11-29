/** Bounded per-block memory of frames already applied. */
export class SeenLogs {
  private readonly blocks = new Map<number, Set<string>>()
  private top = 0
  constructor(private readonly window = 64) {}
  /** True the first time a key is offered. */
  add(block: number, key: string): boolean {
    if (block > this.top) {
      this.top = block
      for (const old of this.blocks.keys()) if (old < this.top - this.window) this.blocks.delete(old)
    }
    let keys = this.blocks.get(block)
    if (!keys) this.blocks.set(block, (keys = new Set()))
    if (keys.has(key)) return false
    keys.add(key)
    return true
  }
}
