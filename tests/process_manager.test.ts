import { assertEquals } from "std/assert/mod.ts";
import {
  cleanupStaleProcesses,
  truncateText,
  urlToTitle,
} from "../src/handlers/pipeline/process-manager.ts";
import type { ProcessLike } from "../src/handlers/pipeline/types.ts";

Deno.test("process-manager - urlToTitle extracts path slug as title", () => {
  assertEquals(
    urlToTitle("https://www.youtube.com/channel/some-channel"),
    "some-channel",
  );
  assertEquals(
    urlToTitle("https://example.com/nested/path/slug"),
    "nested_path_slug",
  );
  assertEquals(
    urlToTitle("invalid-url"),
    "invalid-url",
  );
});

Deno.test("process-manager - truncateText bounds long text safely", () => {
  assertEquals(truncateText("hello world", 5), "hello");
  assertEquals(truncateText("hello", 10), "hello");
  assertEquals(truncateText("", 10), "");
});

/**
 * The cleanup job used to only look at entries whose status was "running".
 * A listing takes its semaphore slot and sits at "pending" until yt-dlp is
 * spawned, so a run that wedged before that point was invisible: on
 * 2026-09-04 two cleanup passes logged the same `status: "pending"` entry and
 * reported "Cleaned up 0 processes" while it held the only listing slot.
 */
function entry(overrides: Partial<ProcessLike> = {}): ProcessLike {
  const now = Date.now();
  return {
    status: "running",
    spawnType: "list",
    lastActivity: now,
    lastStdoutActivity: now,
    spawnTimeStamp: now,
    spawnedProcess: null,
    ...overrides,
  };
}

function ago(ms: number) {
  return Date.now() - ms;
}

Deno.test("cleanupStaleProcesses - a pending entry past the idle limit is reaped", () => {
  const stale = ago(20 * 60 * 1000);
  const map = new Map<string, ProcessLike>([
    [
      "pending_playlist_1",
      entry({
        status: "pending",
        lastActivity: stale,
        lastStdoutActivity: stale,
        spawnTimeStamp: stale,
      }),
    ],
  ]);

  const cleaned = cleanupStaleProcesses(
    map,
    { maxIdleTime: 5 * 60 * 1000 },
    "list",
  );

  assertEquals(cleaned, 1);
  assertEquals(map.size, 0);
});

Deno.test("cleanupStaleProcesses - an errored entry is reaped on the same clocks", () => {
  const stale = ago(20 * 60 * 1000);
  const map = new Map<string, ProcessLike>([
    [
      "errored_1",
      entry({
        status: "errored",
        lastActivity: stale,
        lastStdoutActivity: stale,
        spawnTimeStamp: stale,
      }),
    ],
  ]);

  const cleaned = cleanupStaleProcesses(
    map,
    { maxIdleTime: 5 * 60 * 1000 },
    "list",
  );

  assertEquals(cleaned, 1);
  assertEquals(map.size, 0);
});

Deno.test("cleanupStaleProcesses - a young pending entry is left alone", () => {
  // Every listing passes through "pending" on its way to spawning. Reaping
  // one that has only just started would kill work that is about to happen.
  const map = new Map<string, ProcessLike>([
    ["pending_playlist_1", entry({ status: "pending" })],
  ]);

  const cleaned = cleanupStaleProcesses(
    map,
    { maxIdleTime: 5 * 60 * 1000 },
    "list",
  );

  assertEquals(cleaned, 0);
  assertEquals(map.size, 1);
});

Deno.test("cleanupStaleProcesses - a stale entry's process is killed when asked", () => {
  const stale = ago(20 * 60 * 1000);
  const signals: string[] = [];
  const map = new Map<string, ProcessLike>([
    [
      "pending_playlist_1",
      entry({
        status: "pending",
        lastActivity: stale,
        lastStdoutActivity: stale,
        spawnTimeStamp: stale,
        spawnedProcess: {
          kill: (signal: string) => {
            signals.push(signal);
            return true;
          },
        },
      }),
    ],
  ]);

  cleanupStaleProcesses(
    map,
    {
      maxIdleTime: 5 * 60 * 1000,
      forceKill: true,
    },
    "list",
  );

  assertEquals(signals, ["SIGKILL"]);
  assertEquals(map.size, 0);
});

Deno.test("cleanupStaleProcesses - a list process still producing output is spared", () => {
  // A long playlist listing is old but not idle; killing it would throw away
  // an hour of ingest because it took an hour.
  const map = new Map<string, ProcessLike>([
    [
      "running_1",
      entry({
        status: "running",
        lastActivity: Date.now(),
        lastStdoutActivity: Date.now(),
        spawnTimeStamp: ago(60 * 60 * 1000),
      }),
    ],
  ]);

  const cleaned = cleanupStaleProcesses(
    map,
    { maxIdleTime: 5 * 60 * 1000 },
    "list",
  );

  assertEquals(cleaned, 0);
  assertEquals(map.size, 1);
});

Deno.test("cleanupStaleProcesses - a queued download past the idle limit is spared", () => {
  // Downloads register their entry before taking a semaphore slot, so
  // lastActivity is frozen at enqueue time for as long as they wait. Reaping
  // on that clock deletes a download that is merely queued; when its turn
  // came, executeDownload found no entry and the download died.
  const stale = ago(20 * 60 * 1000);
  const map = new Map<string, ProcessLike>([
    [
      "pending_https://example.com/v_1",
      entry({
        status: "pending",
        spawnType: "download",
        lastActivity: stale,
        lastStdoutActivity: stale,
        spawnTimeStamp: stale,
        spawnedProcess: null,
      }),
    ],
  ]);

  const cleaned = cleanupStaleProcesses(
    map,
    {
      maxIdleTime: 5 * 60 * 1000,
      forceKill: true,
    },
    "download",
  );

  assertEquals(cleaned, 0);
  assertEquals(map.size, 1);
});

Deno.test("cleanupStaleProcesses - a running download past the idle limit is reaped", () => {
  // The skip is for entries that are still queued. One that has a process is
  // genuinely running and has to stay reapable.
  const stale = ago(20 * 60 * 1000);
  const signals: string[] = [];
  const map = new Map<string, ProcessLike>([
    [
      "pending_https://example.com/v_2",
      entry({
        status: "running",
        spawnType: "download",
        lastActivity: stale,
        lastStdoutActivity: stale,
        spawnTimeStamp: stale,
        spawnedProcess: {
          kill: (signal: string) => {
            signals.push(signal);
            return true;
          },
        },
      }),
    ],
  ]);

  const cleaned = cleanupStaleProcesses(
    map,
    {
      maxIdleTime: 5 * 60 * 1000,
      forceKill: true,
    },
    "download",
  );

  assertEquals(cleaned, 1);
  assertEquals(signals, ["SIGKILL"]);
  assertEquals(map.size, 0);
});

/**
 * A running process with its own clocks, as the cleanup job sees it. Each
 * argument is how many minutes ago the thing happened.
 */
function runningFor(
  spawnType: "download" | "list",
  minutes: { spawned: number; stdout: number; stderr?: number },
) {
  const signals: string[] = [];
  const lastStdoutActivity = ago(minutes.stdout * 60 * 1000);
  const running = entry({
    spawnType,
    spawnTimeStamp: ago(minutes.spawned * 60 * 1000),
    lastStdoutActivity,
    lastActivity: minutes.stderr === undefined
      ? lastStdoutActivity
      : ago(minutes.stderr * 60 * 1000),
    spawnedProcess: {
      kill: (signal: string) => {
        signals.push(signal);
        return true;
      },
    },
  });
  const map = new Map<string, ProcessLike>([["running_1", running]]);
  const cleaned = cleanupStaleProcesses(
    map,
    {
      maxIdleTime: 30 * 60 * 1000,
      forceKill: true,
    },
    spawnType,
  );
  return { cleaned, signals };
}

for (const spawnType of ["download", "list"] as const) {
  Deno.test(`cleanupStaleProcesses - a ${spawnType} still writing stdout is spared at any age`, () => {
    // A large video was SIGKILLed past the halfway mark, one second after its
    // last progress line, because it had been running for over 15 minutes.
    for (const spawned of [16, 60, 600]) {
      assertEquals(
        runningFor(spawnType, { spawned, stdout: 0 }),
        { cleaned: 0, signals: [] },
      );
    }
  });

  Deno.test(`cleanupStaleProcesses - a ${spawnType} writing only to stderr is spared`, () => {
    // Retries and warnings go to stderr. A process reporting them is alive.
    assertEquals(
      runningFor(spawnType, { spawned: 60, stdout: 45, stderr: 1 }),
      { cleaned: 0, signals: [] },
    );
  });

  Deno.test(`cleanupStaleProcesses - a ${spawnType} silent on both streams is killed`, () => {
    assertEquals(
      runningFor(spawnType, { spawned: 60, stdout: 31, stderr: 31 }),
      { cleaned: 1, signals: ["SIGKILL"] },
    );
  });
}
