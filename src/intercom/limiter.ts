export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Token bucket (rate per second, burst of one second) plus a concurrency cap
 * and a shared "pause until" gate used for rate-limit headers and 429s.
 */
export class Limiter {
  private tokens: number;
  private lastRefill: number;
  private pausedUntil = 0;
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly capacity: number;

  constructor(
    private readonly rps: number,
    private readonly concurrency: number,
    private readonly clock: Clock = systemClock,
  ) {
    this.capacity = Math.max(1, Math.floor(rps));
    this.tokens = this.capacity;
    this.lastRefill = clock.now();
  }

  /** No request may start before this timestamp (ms). Only ever moves forward. */
  pauseUntil(timestampMs: number): void {
    if (timestampMs > this.pausedUntil) this.pausedUntil = timestampMs;
  }

  get pausedUntilMs(): number {
    return this.pausedUntil;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.enter();
    try {
      await this.takeToken();
      return await fn();
    } finally {
      this.leave();
    }
  }

  private async enter(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private leave(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }

  private async takeToken(): Promise<void> {
    for (;;) {
      const now = this.clock.now();
      if (now < this.pausedUntil) {
        await this.clock.sleep(this.pausedUntil - now);
        continue;
      }
      const elapsed = Math.max(0, now - this.lastRefill);
      this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.rps);
      this.lastRefill = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.clock.sleep(Math.ceil(((1 - this.tokens) / this.rps) * 1000));
    }
  }
}
