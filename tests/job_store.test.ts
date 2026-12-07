import { assert, assertEquals } from "std/assert/mod.ts";
import {
  createPersister,
  createValkeyJobStore,
  JOB_STORE_KEY,
  jobsToPersist,
  type JobStore,
} from "../src/handlers/pipeline/job-store.ts";
import { createPipelineHandlers } from "../src/handlers/pipeline/index.ts";
import type {
  DownloadProcessEntry,
  PausedJob,
} from "../src/handlers/pipeline/types.ts";

/** An in-memory Valkey: the two calls the store makes. */
function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    get: (key: string) => Promise.resolve(data.get(key) ?? null),
    set: (key: string, value: string) => {
      data.set(key, value);
      return Promise.resolve("OK");
    },
  };
}

function paused(overrides: Partial<PausedJob> = {}): PausedJob {
  return {
    id: "p1",
    url: "https://www.youtube.com/watch?v=paused",
    title: "Paused",
    status: "pending",
    paused: true,
    queuePosition: 1,
    startedAt: 1,
    progress: null,
    itemsIndexed: null,
    kind: "download",
    item: {
      url: "https://www.youtube.com/watch?v=paused",
      title: "Paused",
      saveDirectory: "",
      videoId: "paused",
    },
    savePath: "",
    fileName: null,
    pausedAt: Date.now(),
    ...overrides,
  };
}

function running(overrides: Partial<DownloadProcessEntry> = {}) {
  const now = Date.now();
  return {
    id: "r1",
    url: "https://www.youtube.com/watch?v=running",
    title: "Running",
    item: {
      url: "https://www.youtube.com/watch?v=running",
      title: "Running",
      saveDirectory: "",
      videoId: "running",
    },
    queuePosition: 2,
    progress: null,
    itemsIndexed: null,
    paused: false,
    startedAt: now,
    spawnType: "download",
    lastActivity: now,
    lastStdoutActivity: now,
    spawnTimeStamp: now,
    status: "running",
    fileName: "Running.mp4",
    savePath: "/tmp/x",
    ...overrides,
  } as DownloadProcessEntry;
}

const stubDeps = {
  safeEmit: () => {},
  buildSiteArgs: () => [] as string[],
  spawnPythonProcess: () => {
    throw new Error("nothing should start after a restore");
  },
  streamTextChunks: () => (async function* () {})(),
  streamLines: () => (async function* () {})(),
  // deno-lint-ignore no-explicit-any
} as any;

Deno.test("restart - queued, running and paused downloads are all saved as paused", () => {
  const jobs = jobsToPersist(
    [
      running(),
      running({ id: "gone", cancelled: true }),
      running({ id: "q1", status: "pending", spawnedProcess: undefined }),
    ],
    [paused(), paused({ id: "list", kind: "listing" })],
    1000,
  );
  assertEquals(jobs.map((j) => j.id).sort(), ["p1", "q1", "r1"]);
  for (const job of jobs) {
    assertEquals(job.paused, true);
    assertEquals(job.kind, "download");
  }
  // A running job keeps where its partial file is, so a cancel after the
  // restart can still delete it.
  const r1 = jobs.find((j) => j.id === "r1")!;
  assertEquals(r1.fileName, "Running.mp4");
  assertEquals(r1.pausedAt, 1000);
});

Deno.test("restart - the Valkey store round-trips and ignores a corrupt value", async () => {
  const kv = memoryKv();
  const store = createValkeyJobStore(kv);
  assertEquals(await store.load(), []);
  await store.save([paused()]);
  assertEquals((await store.load()).map((j) => j.id), ["p1"]);
  kv.data.set(JOB_STORE_KEY, "{not json");
  assertEquals(await store.load(), []);
  kv.data.set(JOB_STORE_KEY, JSON.stringify([{ id: 1 }, paused({ id: "ok" })]));
  assertEquals((await store.load()).map((j) => j.id), ["ok"]);
});

Deno.test("restart - saved jobs come back paused, and nothing starts", async () => {
  const kv = memoryKv();
  await createValkeyJobStore(kv).save([
    paused(),
    paused({ id: "p2", url: "https://www.youtube.com/watch?v=p2" }),
  ]);
  const pipeline = createPipelineHandlers(stubDeps, {
    jobStore: createValkeyJobStore(kv),
  });
  assertEquals(await pipeline.restoreJobs(), 2);
  const views = pipeline.getQueueSnapshot();
  assertEquals(views.map((v) => [v.id, v.state]).sort(), [
    ["p1", "paused"],
    ["p2", "paused"],
  ]);
  assertEquals(pipeline.downloadProcesses.size, 0);
});

Deno.test("restart - a job paused more than 14 days ago is dropped on boot", async () => {
  const kv = memoryKv();
  await createValkeyJobStore(kv).save([
    paused({ pausedAt: Date.now() - 15 * 24 * 3600 * 1000 }),
    paused({ id: "p2", url: "https://www.youtube.com/watch?v=p2" }),
  ]);
  const pipeline = createPipelineHandlers(stubDeps, {
    jobStore: createValkeyJobStore(kv),
  });
  assertEquals(await pipeline.restoreJobs(), 1);
  assertEquals(pipeline.getQueueSnapshot().map((v) => v.id), ["p2"]);
  await pipeline.flushJobs();
  const saved = JSON.parse(kv.data.get(JOB_STORE_KEY)!);
  assertEquals(saved.map((j: PausedJob) => j.id), ["p2"]);
});

Deno.test("restart - a pause is written to the store", async () => {
  const kv = memoryKv();
  const pipeline = createPipelineHandlers(stubDeps, {
    jobStore: createValkeyJobStore(kv),
  });
  const entry = running({
    spawnedProcess: {
      pid: 1,
      kill: () => true,
      status: Promise.resolve({ success: false, code: 143, signal: null }),
    } as never,
  });
  pipeline.downloadProcesses.set("k", entry);
  assertEquals(pipeline.pauseJob("r1").outcome, "paused");
  await pipeline.flushJobs();
  const saved = JSON.parse(kv.data.get(JOB_STORE_KEY)!);
  assertEquals(saved.map((j: PausedJob) => j.id), ["r1"]);
});

Deno.test("restart - a failing save is logged and never thrown", async () => {
  const failing: JobStore = {
    save: () => Promise.reject(new Error("valkey down")),
    load: () => Promise.resolve([]),
  };
  let collected = 0;
  const persister = createPersister(failing, () => {
    collected++;
    return [];
  });
  persister.schedule();
  persister.schedule();
  await persister.flush();
  assert(collected >= 1);
});

Deno.test("restart - a download asked for while the queue loads wins over its saved copy", async () => {
  let finishLoad!: (jobs: PausedJob[]) => void;
  const saves: PausedJob[][] = [];
  const store: JobStore = {
    load: () => new Promise((resolve) => (finishLoad = resolve)),
    save: (jobs) => {
      saves.push(jobs);
      return Promise.resolve();
    },
  };
  const pipeline = createPipelineHandlers(stubDeps, { jobStore: store });
  const restoring = pipeline.restoreJobs();
  // The server is already up: the same video is asked for again.
  pipeline.downloadProcesses.set(
    "k",
    running({ url: paused().url, id: "live" }) as never,
  );
  finishLoad([
    paused(),
    paused({ id: "p2", url: "https://www.youtube.com/watch?v=p2" }),
  ]);
  assertEquals(await restoring, 1);
  assertEquals(pipeline.getQueueSnapshot().map((v) => v.id).sort(), [
    "live",
    "p2",
  ]);
  // Nothing was written before the saved queue had been read.
  assertEquals(saves.length, 0);
  await pipeline.flushJobs();
  assertEquals(saves.at(-1)!.map((j) => j.id).sort(), ["live", "p2"]);
});

Deno.test("restart - a download paused while the queue loads wins over its saved copy", async () => {
  let finishLoad!: (jobs: PausedJob[]) => void;
  const store: JobStore = {
    load: () => new Promise((resolve) => (finishLoad = resolve)),
    save: () => Promise.resolve(),
  };
  const pipeline = createPipelineHandlers(stubDeps, { jobStore: store });
  const restoring = pipeline.restoreJobs();
  // Asked for again while the load runs, then paused before it finishes:
  // it is a paused job now, not a running one.
  pipeline.downloadProcesses.set(
    "k",
    running({
      url: paused().url,
      id: "live",
      spawnedProcess: {
        pid: 1,
        kill: () => true,
        status: Promise.resolve({ success: false, code: 143, signal: null }),
      } as never,
    }) as never,
  );
  assertEquals(pipeline.pauseJob("live").outcome, "paused");
  finishLoad([
    paused(),
    paused({ id: "p2", url: "https://www.youtube.com/watch?v=p2" }),
  ]);
  assertEquals(await restoring, 1);
  // One paused job per video: the saved copy of "live" stayed out.
  assertEquals(pipeline.getQueueSnapshot().map((v) => v.id).sort(), [
    "live",
    "p2",
  ]);
});

Deno.test("restart - a failed load never overwrites the saved queue", async () => {
  let saves = 0;
  const store: JobStore = {
    load: () => Promise.reject(new Error("valkey down")),
    save: () => {
      saves++;
      return Promise.resolve();
    },
  };
  const pipeline = createPipelineHandlers(stubDeps, { jobStore: store });
  assertEquals(await pipeline.restoreJobs(), 0);
  // A change after the failed load: still nothing is written over the store.
  pipeline.downloadProcesses.set(
    "k",
    running({
      spawnedProcess: {
        pid: 1,
        kill: () => true,
        status: Promise.resolve({ success: false, code: 143, signal: null }),
      } as never,
    }) as never,
  );
  assertEquals(pipeline.pauseJob("r1").outcome, "paused");
  await new Promise((resolve) => setTimeout(resolve, 400));
  // Nor on shutdown.
  await pipeline.flushJobs();
  assertEquals(saves, 0);
});

Deno.test("restart - a held download keeps the age of its pause when saved", () => {
  const [held] = jobsToPersist([running({ heldAt: 1234 }) as never], [], 9999);
  assertEquals(held.pausedAt, 1234);
  const [waiting] = jobsToPersist([running() as never], [], 9999);
  assertEquals(waiting.pausedAt, 9999);
});
