/**
 * Spaces out request starts: at most one start per `minIntervalMs`, shared by every caller
 * (parallel workers included), first come first served. After a 429, `cooldown` pushes every
 * later start back, so the whole run slows down instead of each worker retrying on its own.
 */
export class RateLimiter {
  readonly minIntervalMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  /** Earliest time the next request may start. */
  #next = 0;

  constructor(
    minIntervalMs: number,
    opts: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Wait for this caller's slot. Slots are reserved synchronously, so order is kept. */
  async acquire(): Promise<number> {
    const now = this.#now();
    const start = Math.max(now, this.#next);
    this.#next = start + this.minIntervalMs;
    const wait = start - now;
    if (wait > 0) await this.#sleep(wait);
    return wait;
  }

  /** Nobody starts before `ms` from now (e.g. a 429's Retry-After). */
  cooldown(ms: number): void {
    this.#next = Math.max(this.#next, this.#now() + ms);
  }
}
