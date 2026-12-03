import { logger } from "../../logger.ts";

/**
 * The waiting line for download slots, keyed by job id.
 *
 * It replaces the plain `Semaphore` for downloads only. The semaphore's line
 * was a list of anonymous callbacks, so nothing could find a waiting job to
 * move it, take it out, or put a resumed one ahead of the rest (plan 07,
 * findings 1, 3, 4 and 5). Listings keep the semaphore.
 *
 * Every waiting job is a promise from `enqueue` that settles once: `true` when
 * it is handed a slot, `false` when it is removed first. A removed job never
 * takes a slot, and its caller hears about it at once instead of when its turn
 * would have come.
 *
 * A held job keeps its place but is skipped when a slot frees, so a job you
 * paused while it waited is still where you left it when you resume it.
 */

export type QueueMove = "up" | "down" | "top" | "bottom";

interface Waiter {
  id: string;
  held: boolean;
  grant: (granted: boolean) => void;
}

export class DownloadQueue {
  private maxConcurrent: number;
  private running = 0;
  private line: Waiter[] = [];
  private listeners = new Set<() => void>();
  private suspended = 0;

  constructor(maxConcurrent: number, private name = "DownloadQueue") {
    this.maxConcurrent = maxConcurrent;
  }

  /** Jobs holding a slot right now. */
  get active(): number {
    return this.running;
  }

  /** Jobs waiting, held ones included. */
  get pendingCount(): number {
    return this.line.length;
  }

  /**
   * Waits for a slot. `front` puts the job ahead of everything waiting, which
   * is what a resume gets: a download at 90% shouldn't wait behind everything
   * queued since it stopped. It never takes a slot from a running job.
   *
   * `held` adds it already held, for a job paused before it could join.
   *
   * An id already waiting is not added twice: the second call is answered
   * `false` at once, so a caller can't hold two places in line.
   */
  enqueue(
    id: string,
    options: { front?: boolean; held?: boolean } = {},
  ): Promise<boolean> {
    if (this.line.some((w) => w.id === id)) {
      logger.warn(`${this.name}: ${id} is already waiting`);
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = {
        id,
        held: options.held === true,
        grant: resolve,
      };
      if (options.front) this.line.unshift(waiter);
      else this.line.push(waiter);
      this.pump();
      this.changed();
    });
  }

  /** Gives a slot back and starts the next job that isn't held. */
  release(): void {
    if (this.running > 0) this.running--;
    this.pump();
    this.changed();
  }

  setMaxConcurrent(max: number): void {
    this.maxConcurrent = max;
    this.pump();
  }

  /** Moves a waiting job. False when it isn't waiting or can't go that way. */
  move(id: string, direction: QueueMove): boolean {
    const index = this.line.findIndex((w) => w.id === id);
    if (index === -1) return false;
    const last = this.line.length - 1;
    const target = direction === "up"
      ? index - 1
      : direction === "down"
      ? index + 1
      : direction === "top"
      ? 0
      : last;
    if (target < 0 || target > last || target === index) return false;
    const [waiter] = this.line.splice(index, 1);
    this.line.splice(target, 0, waiter);
    this.changed();
    return true;
  }

  /** Takes a waiting job out. Its `enqueue` promise settles `false` now. */
  remove(id: string): boolean {
    const index = this.line.findIndex((w) => w.id === id);
    if (index === -1) return false;
    const [waiter] = this.line.splice(index, 1);
    waiter.grant(false);
    this.changed();
    return true;
  }

  /** Keeps a waiting job's place but skips it when a slot frees. */
  hold(id: string): boolean {
    const waiter = this.line.find((w) => w.id === id);
    if (!waiter || waiter.held) return false;
    waiter.held = true;
    this.changed();
    return true;
  }

  unhold(id: string): boolean {
    const waiter = this.line.find((w) => w.id === id);
    if (!waiter || !waiter.held) return false;
    waiter.held = false;
    this.pump();
    this.changed();
    return true;
  }

  isWaiting(id: string): boolean {
    return this.line.some((w) => w.id === id);
  }

  isHeld(id: string): boolean {
    return this.line.some((w) => w.id === id && w.held);
  }

  /** The waiting ids in the order they will start: the truth for positions. */
  order(): string[] {
    return this.line.map((w) => w.id);
  }

  /**
   * Grants no slot until the returned release is called, so several jobs can
   * join the line before any of them starts. Without this, a bulk resume with
   * free slots would start whichever job joined first rather than whichever
   * is first in line. Releasing twice is harmless.
   */
  suspend(): () => void {
    this.suspended++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.suspended--;
      this.pump();
    };
  }

  /** Called after every change to the line, for persisting it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private pump(): void {
    if (this.suspended > 0) return;
    while (this.running < this.maxConcurrent) {
      const index = this.line.findIndex((w) => !w.held);
      if (index === -1) return;
      const [waiter] = this.line.splice(index, 1);
      this.running++;
      logger.debug(`${this.name} started ${waiter.id}`, {
        running: this.running,
        waiting: this.line.length,
      });
      waiter.grant(true);
    }
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        // Persisting the line must never break the line itself.
        logger.error(`${this.name} change listener failed`, {
          error: (error as Error).message,
        });
      }
    }
  }
}
