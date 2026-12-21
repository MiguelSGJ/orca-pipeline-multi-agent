/**
 * One tick saves a run many times, and Orca refuses a burst of panel messages ("Too many requests").
 * Keeps only the latest state of each run and sends the batch once per window.
 */
export class LatestPerKey<T> {
  private readonly queued = new Map<string, T>()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly send: (value: T) => void, private readonly windowMs: number) {}

  push(key: string, value: T): void {
    this.queued.set(key, value)
    if (this.timer) return
    this.timer = setTimeout(() => this.flush(), this.windowMs)
    this.timer.unref?.()
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const values = [...this.queued.values()]
    this.queued.clear()
    for (const value of values) this.send(value)
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.queued.clear()
  }
}
