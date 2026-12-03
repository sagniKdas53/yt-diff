import { logger } from "../../logger.ts";
import type { DownloadProcessEntry, PausedJob } from "./types.ts";

/**
 * Where queued and paused downloads are kept across a restart (plan 07,
 * Task 5). Before this they lived only in memory, so a deploy forgot them and
 * left their partial files as orphans.
 *
 * Everything written comes back **paused**: nothing starts downloading by
 * surprise after a deploy, and you resume what you still want from the drawer.
 */
export interface JobStore {
  save(jobs: PausedJob[]): Promise<void>;
  load(): Promise<PausedJob[]>;
}

/** The Valkey key. One JSON array: the list is short and always whole. */
export const JOB_STORE_KEY = "ytdiff:download-jobs";

/** The part of ioredis this needs, so a test can pass a map. */
export interface KeyValue {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

export function createValkeyJobStore(kv: KeyValue): JobStore {
  return {
    async save(jobs) {
      await kv.set(JOB_STORE_KEY, JSON.stringify(jobs));
    },
    async load() {
      const raw = await kv.get(JOB_STORE_KEY);
      if (raw === null) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
          ? parsed.filter((job): job is PausedJob =>
            typeof job?.id === "string" && typeof job?.url === "string" &&
            job?.kind === "download" && typeof job?.item === "object"
          )
          : [];
      } catch (error) {
        // A corrupt value is reported and ignored: the queue starts empty,
        // which is what it did before this store existed.
        logger.error("Could not read the saved download queue", {
          error: (error as Error).message,
        });
        return [];
      }
    },
  };
}

/**
 * What gets written: every download the server knows about that isn't done,
 * as the paused job it will come back as. A running one is included too, so a
 * deploy in the middle of a transfer keeps its partial file and its row.
 */
export function jobsToPersist(
  downloads: Iterable<DownloadProcessEntry>,
  paused: Iterable<PausedJob>,
  now: number = Date.now(),
): PausedJob[] {
  const jobs: PausedJob[] = [];
  const seen = new Set<string>();
  for (const job of paused) {
    if (job.kind !== "download" || seen.has(job.id)) continue;
    seen.add(job.id);
    jobs.push(job);
  }
  for (const entry of downloads) {
    if (entry.cancelled || seen.has(entry.id)) continue;
    seen.add(entry.id);
    jobs.push({
      id: entry.id,
      url: entry.url,
      title: entry.title,
      status: "pending",
      paused: true,
      queuePosition: entry.queuePosition,
      startedAt: entry.startedAt,
      progress: entry.progress,
      itemsIndexed: null,
      kind: "download",
      item: entry.item,
      savePath: entry.savePath,
      fileName: entry.fileName ?? null,
      destination: entry.destination ?? null,
      // A held entry keeps the age of its pause; anything else was running
      // or waiting, and only stops now.
      pausedAt: entry.heldAt ?? now,
    });
  }
  return jobs;
}

/**
 * Batches saves: a burst of changes (a bulk pause, a playlist queued at once)
 * writes once. A failed write is logged and never reaches the download it was
 * recording.
 */
export function createPersister(
  store: JobStore,
  collect: () => PausedJob[],
  delayMs = 250,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> = Promise.resolve();

  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    writing = writing.then(async () => {
      try {
        await store.save(collect());
      } catch (error) {
        logger.error("Could not save the download queue", {
          error: (error as Error).message,
        });
      }
    });
    return writing;
  };

  return {
    schedule(): void {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, delayMs);
      try {
        Deno.unrefTimer(timer as unknown as number);
      } catch {
        // Not every runtime that runs the tests has unrefTimer.
      }
    },
    flush,
  };
}
