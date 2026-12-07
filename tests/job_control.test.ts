import { assert, assertEquals } from "std/assert/mod.ts";
import { config } from "../src/config.ts";
import { PlaylistVideoMapping, VideoMetadata } from "../src/db/models.ts";
import { createDownloadFlow } from "../src/handlers/pipeline/download.ts";
import {
  createJobControl,
  type JobControl,
  processJobActionRequest,
} from "../src/handlers/pipeline/job-control.ts";
import {
  createListingRuntime,
  getListingQueueDepth,
  type ListingRuntime,
  listItemsConcurrently,
  resumeListing,
} from "../src/handlers/pipeline/listing.ts";
import { createProcessManager } from "../src/handlers/pipeline/process-manager.ts";
import type {
  DownloadItem,
  DownloadProcessEntry,
  ListingProcessEntry,
  ListingResult,
  ManagedProcess,
  PausedJob,
  StreamTextChunks,
} from "../src/handlers/pipeline/types.ts";
import {
  parseProgressLine,
  ProcessExitCodes,
} from "../src/handlers/pipeline/types.ts";

/**
 * The job-control state table, exercised against the real pipeline objects.
 *
 * The verbs are easy to state and easy to get subtly wrong — a pause that
 * deletes the bytes it promised to keep, a cancel that takes out a neighbour's
 * partial file in the same folder — so each test says what the process and the
 * disk were left holding, not only what the response claimed.
 */

const URL = "https://www.youtube.com/watch?v=abc123";
const VIDEO_ID = "abc123";
const PLAYLIST_URL = "https://mock-tube/playlist/some-playlist.rss";
const FILE_NAME = "Some video[abc123].mp4";

/**
 * A process that never reports an exit.
 *
 * Held open on purpose: a fake that exits drives the flow's completion path,
 * which reads the video table, and a test about pausing is not a test about
 * that. `kill` records and nothing more, so a killed run stays killed without
 * anything else having to happen.
 */
function pendingProcess() {
  const { promise, resolve } = Promise.withResolvers<Deno.CommandStatus>();
  const state = { killed: false };
  const closed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  return {
    pid: 4242,
    get killed() {
      return state.killed;
    },
    stdout: closed,
    stderr: closed,
    status: promise,
    // Reports the exit a real kill produces. Without it a cancel waits out
    // the whole grace period before escalating to a kill it has already sent,
    // which is both wrong to model and six seconds slower to test.
    kill(signal: Deno.Signal = "SIGTERM") {
      state.killed = true;
      resolve({ success: false, code: 143, signal });
      return true;
    },
  } satisfies ManagedProcess;
}

interface Harness {
  /** The real download flow, so a test can enqueue the way the route does. */
  flow: ReturnType<typeof createDownloadFlow>;
  control: JobControl;
  downloads: Map<string, DownloadProcessEntry>;
  listings: Map<string, ListingProcessEntry>;
  pausedJobs: Map<string, PausedJob>;
  /** The real listing runtime, so a test can hold a run in flight. */
  listingRuntime: ListingRuntime;
  emitted: { event: string; payload: Record<string, unknown> }[];
  savePath: string;
  /** What the flow wrote to the video row. Empty without installVideoTable. */
  videoUpdates: Record<string, unknown>[];
  restore: () => void;
}

function buildHarness(
  deps: {
    spawnPythonProcess?: () => ManagedProcess;
    streamTextChunks?: StreamTextChunks;
    installVideoTable?: boolean;
    /**
     * Spied on instead of the real thing, to see a resume being scheduled.
     *
     * Resolves when told to, so a test can hold a resumed listing in the
     * window between asking it to start and its run settling — which is the
     * window a cancel has to work through.
     */
    resumeListing?: (job: PausedJob) => Promise<unknown>;
    /** Seen by the flow as the persister's trigger. */
    onJobsChanged?: () => void;
  } = {},
): Harness {
  const savePath = Deno.makeTempDirSync();
  const originalSaveLocation = config.saveLocation;
  config.saveLocation = savePath;

  const emitted: { event: string; payload: Record<string, unknown> }[] = [];
  const downloads = new Map<string, DownloadProcessEntry>();
  const listings = new Map<string, ListingProcessEntry>();
  const pausedJobs = new Map<string, PausedJob>();
  const processManager = createProcessManager(downloads, listings);
  const pipelineDeps = {
    safeEmit: (event: string, payload: unknown) =>
      emitted.push({ event, payload: payload as Record<string, unknown> }),
    buildSiteArgs: () => [] as string[],
    spawnPythonProcess: deps.spawnPythonProcess ?? pendingProcess,
    streamTextChunks: deps.streamTextChunks ??
      (() => (async function* () {})()),
    streamLines: () => (async function* () {})(),
  };

  const flow = createDownloadFlow(pipelineDeps, downloads, processManager, {
    // As the pipeline wires it: a video still being cleaned up counts too.
    isPaused: (url) =>
      [...pausedJobs.values()].some((job) =>
        job.kind === "download" && job.url === url
      ) || control.isReserved(url),
    onJobsChanged: deps.onJobsChanged,
  });
  const listingRuntime = createListingRuntime(
    pipelineDeps,
    listings,
    processManager,
  );
  const control = createJobControl({
    downloadProcesses: downloads,
    listProcesses: listings,
    listingRuntime,
    pausedJobs,
    resumeDownload: flow.resumeDownload,
    resumeListing: deps.resumeListing ??
      ((job: PausedJob) => resumeListing(listingRuntime, job)),
    abandonListing: (id: string) => listingRuntime.abandon(id),
    safeEmit: pipelineDeps.safeEmit,
    queue: flow.queue,
  });

  let videoUpdates: Record<string, unknown>[] = [];
  let restoreTable: () => void = () => {};
  if (deps.installVideoTable) {
    const table = installVideoTable();
    // By reference, not copied: the completion path writes into this after
    // the harness is handed back.
    videoUpdates = table.updates;
    restoreTable = table.restore;
  }

  return {
    flow,
    control,
    downloads,
    listings,
    pausedJobs,
    listingRuntime,
    emitted,
    savePath,
    videoUpdates,
    restore: () => {
      restoreTable();
      config.saveLocation = originalSaveLocation;
      Deno.removeSync(savePath, { recursive: true });
    },
  };
}

/**
 * Stands in for the video table, as in `download_flow.test.ts`.
 *
 * `resolveAndEnqueue` reads one row per URL and nothing else touches the
 * database while the fake process stays open.
 */
function installVideoTable(): {
  updates: Record<string, unknown>[];
  restore: () => void;
} {
  const original = VideoMetadata.findOne;
  const originalMapping = PlaylistVideoMapping.findOne;
  // What the flow wrote to the video row, so a test can say the row was left
  // alone. The completion path is the only thing that writes here, and "did
  // not write an error" is a claim about it.
  const updates: Record<string, unknown>[] = [];
  // Sequelize's statics are typed to a real connection; the flow only ever
  // reads one row, so the stub replaces the lookup at the boundary.
  const mappingTable = PlaylistVideoMapping as unknown as {
    findOne: (options: unknown) => Promise<unknown>;
  };
  const videoTable = VideoMetadata as unknown as {
    findOne: (options: unknown) => Promise<unknown>;
  };
  mappingTable.findOne = () => Promise.resolve(null);
  videoTable.findOne = () =>
    Promise.resolve({
      videoId: VIDEO_ID,
      title: "Some video",
      saveDirectory: "",
      getDataValue: (key: string) => (key === "videoId" ? VIDEO_ID : null),
      update: (fields: Record<string, unknown>) => {
        updates.push(fields);
        return Promise.resolve();
      },
    });
  return {
    updates,
    restore: () => {
      VideoMetadata.findOne = original;
      PlaylistVideoMapping.findOne = originalMapping;
    },
  };
}

function downloadItem(): DownloadItem {
  return {
    url: URL,
    title: "Some video",
    saveDirectory: "",
    videoId: VIDEO_ID,
  };
}

function downloadEntry(
  overrides: Partial<DownloadProcessEntry> = {},
): DownloadProcessEntry {
  const now = Date.now();
  return {
    id: "job-1",
    url: URL,
    title: "Some video",
    item: downloadItem(),
    queuePosition: 1,
    progress: null,
    itemsIndexed: null,
    paused: false,
    startedAt: now,
    spawnType: "download",
    lastActivity: now,
    lastStdoutActivity: now,
    spawnTimeStamp: now,
    status: "pending",
    ...overrides,
  };
}

function listingEntry(
  overrides: Partial<ListingProcessEntry> = {},
): ListingProcessEntry {
  const now = Date.now();
  return {
    id: "list-1",
    url: PLAYLIST_URL,
    title: "Some playlist",
    type: "playlist",
    monitoringType: "None",
    item: {
      url: PLAYLIST_URL,
      type: "playlist",
      currentMonitoringType: "None",
      reason: "added",
    },
    chunkSize: 10,
    isScheduledUpdate: true,
    flightKey: "flight-1",
    queuePosition: now,
    progress: null,
    itemsIndexed: 0,
    paused: false,
    startedAt: now,
    spawnType: "list",
    lastActivity: now,
    lastStdoutActivity: now,
    spawnTimeStamp: now,
    status: "running",
    spawnedProcess: pendingProcess(),
    ...overrides,
  };
}

function pausedListing(
  overrides: Partial<PausedJob> = {},
): PausedJob {
  return {
    ...listingEntry(),
    kind: "listing",
    chunkSize: 10,
    isScheduledUpdate: true,
    flightKey: "flight-1",
    ...overrides,
  } as PausedJob;
}

function pausedDownload(
  overrides: Partial<PausedJob> = {},
): PausedJob {
  return {
    ...downloadEntry(),
    kind: "download",
    item: downloadItem(),
    savePath: "",
    ...overrides,
  } as PausedJob;
}

/** Lets queued microtasks and zero-delay timers run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Ticks until `done` holds, failing after a bounded number of tries. */
async function waitUntil(done: () => boolean, tries = 200): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (done()) return;
    await tick();
  }
  throw new Error("condition not reached");
}

function write(savePath: string, names: string[]) {
  for (const name of names) {
    Deno.writeTextFileSync(`${savePath}/${name}`, "x");
  }
}

function remaining(savePath: string): string[] {
  return [...Deno.readDirSync(savePath)].map((entry) => entry.name).sort();
}

Deno.test("pause - a running download is stopped, kept, and keeps its bytes", () => {
  const process = pendingProcess();
  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({ status: "running", spawnedProcess: process }),
    );
    write(h.savePath, [`${FILE_NAME}.part`]);

    const result = h.control.pauseJob("job-1");

    assertEquals(result.outcome, "paused");
    // The whole point of pausing: the half-downloaded file is still there.
    assertEquals(result.partialDeleted, false);
    assertEquals(process.killed, true);
    // Out of the process map the cleanup job sweeps, and visible all the same:
    // the drawer still has a row, with a resume button on it.
    assertEquals(h.downloads.size, 0);
    const [view] = h.control.getQueueSnapshot();
    assertEquals(view.state, "paused");
    assertEquals(view.queuePosition, 0);
    assertEquals(remaining(h.savePath), [`${FILE_NAME}.part`]);
  } finally {
    h.restore();
  }
});

Deno.test("pause - a paused listing marks its run so a zero-chunk kill is not failed", () => {
  const h = buildHarness();
  try {
    // The run holds the map key it registered under. Pausing deletes the entry
    // from `listProcesses`, so this run-scoped marker is all the abandoned run
    // has left to tell a pause apart from a cancel when its SIGTERM'd process
    // drains without producing a chunk.
    h.listings.set("pending_list-1", listingEntry());
    const result = h.control.pauseJob("list-1");
    assertEquals(result.outcome, "paused");
    assertEquals(h.listingRuntime.pausedRuns.has("pending_list-1"), true);
    assertEquals(h.listings.size, 0);
  } finally {
    h.restore();
  }
});

Deno.test("pause - a paused download is not recorded as a failed one", async () => {
  // A kill the flow can see through. `pendingProcess` never reports an exit,
  // which keeps a pause test away from the completion path — but this test is
  // about the completion path, because that is where a pause is most easily
  // mistaken for a cancellation.
  const { promise, resolve } = Promise.withResolvers<Deno.CommandStatus>();
  const closed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  const killed = { value: false };
  const fake = {
    pid: 5151,
    get killed() {
      return killed.value;
    },
    kill: () => {
      killed.value = true;
      resolve({
        success: false,
        code: ProcessExitCodes.SIGTERM,
        signal: "SIGTERM",
      });
      return true;
    },
    stdout: closed,
    stderr: closed,
    status: promise,
  } satisfies ManagedProcess;

  const h = buildHarness({
    installVideoTable: true,
    spawnPythonProcess: () => fake,
  });

  try {
    await h.flow.resolveAndEnqueue([URL], "None");
    const entry = [...h.downloads.values()][0];
    // Registered before the process is spawned, so pause sees it running.
    while (!entry.spawnedProcess) await new Promise((r) => setTimeout(r, 1));

    const paused = h.control.pauseJob(entry.id);
    assertEquals(paused.outcome, "paused");

    // The run's own completion path now runs, on the same SIGTERM a cancel
    // sends. Neither of these may happen: a video row that claims to have
    // errored is a video the UI will show as broken, and `download-failed`
    // retires a job the user is one click away from resuming.
    await promise;
    await new Promise((r) => setTimeout(r, 10));

    assertEquals(
      h.emitted.filter((e) => e.event === "download-failed"),
      [],
    );
    assertEquals(
      h.videoUpdates.filter((u) => "lastDownloadError" in u),
      [],
    );
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a running download deletes exactly its own partials", async () => {
  const process = pendingProcess();
  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: process,
        savePath: h.savePath,
        fileName: FILE_NAME,
        destination: `${h.savePath}/${FILE_NAME}`,
      }),
    );
    write(h.savePath, [
      `${FILE_NAME}.part`,
      `${FILE_NAME}.part-Frag1`,
      `${FILE_NAME}.part-Frag2`,
      `${FILE_NAME}.ytdl`,
      `${FILE_NAME}.mp4`,
      // A neighbour's download, in the same folder.
      "Another video[zzz999].part",
      "Another video[zzz999].ytdl",
    ]);

    const result = await h.control.cancelJob("job-1");

    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, true);
    assertEquals(process.killed, true);
    assertEquals(h.downloads.size, 0);
    // A finished file is not a partial, and neither is a neighbour's bytes:
    // two downloads can share a folder.
    assertEquals(remaining(h.savePath), [
      "Another video[zzz999].part",
      "Another video[zzz999].ytdl",
      `${FILE_NAME}.mp4`,
    ]);
  } finally {
    h.restore();
  }
});

Deno.test("cancel - the partial outlives the process it belongs to", async () => {
  // A process that has been signalled but has not gone yet: the exact window
  // a delete has to miss. Removing the file while yt-dlp still holds it open
  // lets its last buffered write put it straight back, which is the one
  // outcome a cancel is not allowed to produce.
  const { promise, resolve } = Promise.withResolvers<Deno.CommandStatus>();
  const closed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  const process = {
    pid: 6161,
    killed: false,
    kill: () => true,
    stdout: closed,
    stderr: closed,
    status: promise,
  } as unknown as ManagedProcess;

  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: process,
        savePath: h.savePath,
        fileName: FILE_NAME,
        destination: `${h.savePath}/${FILE_NAME}`,
      }),
    );
    write(h.savePath, [`${FILE_NAME}.part`]);

    const cancelling = h.control.cancelJob("job-1");
    // Long enough that a delete which was never going to wait would already
    // have run: without the wait on the exit, the removal is a couple of file
    // operations away and 50 ms is generous for a temp directory.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assertEquals(remaining(h.savePath), [`${FILE_NAME}.part`]);

    resolve({ success: false, code: 143, signal: "SIGTERM" });
    const result = await cancelling;

    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, true);
    assertEquals(remaining(h.savePath), []);
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a queued download costs nothing", async () => {
  const h = buildHarness();
  try {
    const entry = downloadEntry({ savePath: h.savePath, fileName: FILE_NAME });
    h.downloads.set("queued_1", entry);
    write(h.savePath, [`${FILE_NAME}.part`]);

    const result = await h.control.cancelJob("job-1");

    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, false);
    assertEquals(h.downloads.size, 0);
    // Nothing ran, so nothing is thrown away — and the flag is what stops the
    // download starting when its slot finally comes round.
    assertEquals(entry.cancelled, true);
    assertEquals(remaining(h.savePath), [`${FILE_NAME}.part`]);
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a running download is deleted by its destination alone", async () => {
  // The post_process `fileName:` print arrives once the download is *over*, so
  // a cancel that waits for it has nothing to delete by the time it looks.
  // yt-dlp names the file before it starts, and that is what a cancel uses.
  const process = pendingProcess();
  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: process,
        destination: `${h.savePath}/${FILE_NAME}`,
        // Deliberately no fileName, which is the state a running download is
        // actually in.
        fileName: null,
      }),
    );
    write(h.savePath, [`${FILE_NAME}.part`, `${FILE_NAME}.ytdl`]);

    const result = await h.control.cancelJob("job-1");

    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, true);
    assertEquals(remaining(h.savePath), []);
  } finally {
    h.restore();
  }
});

Deno.test("cancel - no file name means nothing is deleted", async () => {
  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: pendingProcess(),
        savePath: h.savePath,
      }),
    );
    write(h.savePath, ["whatever.part", "whatever.ytdl"]);

    const result = await h.control.cancelJob("job-1");

    // Guessing at partials by scanning the folder would take out a
    // neighbour's bytes, so the answer says the partial could not be located.
    assertEquals(result.partialDeleted, false);
    assert((result.detail ?? "").length > 0);
    assertEquals(remaining(h.savePath), ["whatever.part", "whatever.ytdl"]);
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a paused job's bytes go with it", async () => {
  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: pendingProcess(),
        savePath: h.savePath,
        fileName: FILE_NAME,
      }),
    );
    write(h.savePath, [`${FILE_NAME}.part`, `${FILE_NAME}.ytdl`]);
    h.control.pauseJob("job-1");

    const result = await h.control.cancelJob("job-1");

    assertEquals(result.partialDeleted, true);
    // Exactly the bytes pausing kept.
    assertEquals(remaining(h.savePath), []);
    assertEquals(h.pausedJobs.size, 0);
    assertEquals(h.control.getQueueSnapshot().length, 0);
  } finally {
    h.restore();
  }
});

Deno.test("resume - a paused job is re-queued under the same id", () => {
  const h = buildHarness();
  try {
    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: pendingProcess(),
        savePath: h.savePath,
        fileName: FILE_NAME,
      }),
    );
    h.control.pauseJob("job-1");

    const result = h.control.resumeJob("job-1");

    assertEquals(result.outcome, "resumed");
    // Nothing was deleted, because nothing was asked to be.
    assertEquals(result.partialDeleted, null);
    assertEquals(h.pausedJobs.size, 0);

    const [view] = h.control.getQueueSnapshot();
    assertEquals(view.id, "job-1");
    assertEquals(view.state, "queued");
    assertEquals(view.queuePosition, 1);
  } finally {
    h.restore();
  }
});

Deno.test("actions - a queued job refuses a pause and a running one a resume", () => {
  const h = buildHarness();
  try {
    h.downloads.set("queued_1", downloadEntry());

    const pause = h.control.pauseJob("job-1");
    assertEquals(pause.outcome, "not-allowed");
    assertEquals(pause.partialDeleted, null);
    assertEquals(h.downloads.size, 1);

    h.downloads.set(
      "running_1",
      downloadEntry({
        status: "running",
        spawnedProcess: pendingProcess(),
      }),
    );

    const resume = h.control.resumeJob("job-1");
    assertEquals(resume.outcome, "not-allowed");
    assertEquals(resume.partialDeleted, null);
  } finally {
    h.restore();
  }
});

Deno.test("actions - an id nobody knows answers not-found", async () => {
  const h = buildHarness();
  try {
    assertEquals(h.control.pauseJob("nope").outcome, "not-found");
    assertEquals(h.control.resumeJob("nope").outcome, "not-found");
    assertEquals((await h.control.cancelJob("nope")).outcome, "not-found");
  } finally {
    h.restore();
  }
});

Deno.test("snapshot - positions number only the jobs still waiting", () => {
  const h = buildHarness();
  try {
    const now = Date.now();
    const shared = {
      item: downloadItem(),
      progress: null,
      itemsIndexed: null,
      paused: false,
      startedAt: now,
      spawnType: "download" as const,
      lastActivity: now,
      lastStdoutActivity: now,
      spawnTimeStamp: now,
    };
    // Accepted first to last: the first two have since started, so the third is
    // first in line and the running ones are not in it at all.
    h.downloads.set(
      "a",
      downloadEntry({ ...shared, id: "a", queuePosition: 1 }),
    );
    h.downloads.set(
      "b",
      downloadEntry({
        ...shared,
        id: "b",
        queuePosition: 2,
        status: "running",
        spawnedProcess: pendingProcess(),
      }),
    );
    h.downloads.set(
      "c",
      downloadEntry({
        ...shared,
        id: "c",
        queuePosition: 3,
        status: "running",
      }),
    );
    h.downloads.set(
      "d",
      downloadEntry({ ...shared, id: "d", queuePosition: 4 }),
    );

    const byId = Object.fromEntries(
      h.control.getQueueSnapshot().map((view) => [view.id, view]),
    );

    assertEquals(byId.a.state, "queued");
    assertEquals(byId.a.queuePosition, 1);
    assertEquals(byId.d.state, "queued");
    assertEquals(byId.d.queuePosition, 2);
    assertEquals(byId.b.state, "running");
    assertEquals(byId.b.queuePosition, 0);
    assertEquals(byId.c.state, "running");
    assertEquals(byId.c.queuePosition, 0);
  } finally {
    h.restore();
  }
});

Deno.test("progress - the line parses to bytes, eta and speed", () => {
  assertEquals(
    parseProgressLine(
      " 42.0%|42|1048576|10485760|0|524288",
    ),
    {
      downloadedBytes: 1048576,
      totalBytes: 10485760,
      bytesPerSecond: 524288,
      etaSeconds: 42,
    },
  );
});

Deno.test("progress - NA and an unknown total fall back to the estimate", () => {
  // A live stream: no total, no speed, no eta, and an estimate to stand in.
  assertEquals(
    parseProgressLine("  5.0%|NA|500|NA|1000|NA"),
    {
      downloadedBytes: 500,
      totalBytes: 1000,
      bytesPerSecond: null,
      etaSeconds: null,
    },
  );

  // Neither: a transfer with no size at all, which is a null and not a zero.
  assertEquals(
    parseProgressLine("  0.0%||0|NA|NA|NA"),
    {
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: null,
      etaSeconds: null,
    },
  );
});

Deno.test("progress - a chunk carrying several updates reports the last one", () => {
  // One read from the pipe is not one line. The earlier readings are stale by
  // the time anyone looks, so the last is the one that belongs on the entry.
  const chunk = [
    "[download] Destination: /app/downloads/Slow Transfer/video-slow.mp4",
    "  6.0%|5|64512|1071444|NA|201325",
    " 12.1%|6|130048|1071444|NA|134937",
    "",
  ].join("\n");

  assertEquals(parseProgressLine(chunk), {
    downloadedBytes: 130048,
    totalBytes: 1071444,
    bytesPerSecond: 134937,
    etaSeconds: 6,
  });
});

Deno.test("progress - a line that is not a progress line is ignored", () => {
  assertEquals(parseProgressLine("title:Some video [abc123]"), null);
  // Nothing is invented from a truncated line either, which is what would put
  // a NaN into the snapshot.
  assertEquals(parseProgressLine(" 42.0%|NA|"), null);
});

Deno.test("a run's counters and file name land on the entry it was queued as", async () => {
  // Resolved when the flow has read the last stdout line: the signal that the
  // run has done everything the pipe gave it, rather than a guess at how long
  // that takes. Scoped to stdout because the flow reads stderr with the same
  // helper, and stderr is empty here.
  const stdoutRead = Promise.withResolvers<void>();

  // Built before the harness and filled in after it: the lines name the
  // harness's own temp directory, and the harness wants the process that
  // reads them. A holder rather than a `let` because the two closures below
  // read it before it is assigned, and `prefer-const` is right that a `let`
  // written once and never again is not one.
  const ref: { fake?: ManagedProcess } = {};
  // What each save would have seen: a restart mid-transfer has to know where
  // the partial is, so a save must follow the destination arriving.
  const savedWith: (string | null | undefined)[] = [];
  const h = buildHarness({
    installVideoTable: true,
    onJobsChanged: () =>
      savedWith.push([...h.downloads.values()][0]?.destination),
    spawnPythonProcess: () => ref.fake!,
    streamTextChunks: (stream) =>
      (async function* () {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            if (ref.fake !== undefined && stream === ref.fake.stdout) {
              stdoutRead.resolve();
            }
            return;
          }
          yield decoder.decode(value);
        }
      })(),
  });

  const lines = [
    // What yt-dlp resolves before it starts, and what a cancel deletes by.
    `filePath:${h.savePath}/${FILE_NAME}`,
    " 50.0%|12|2048|4096|0|1024",
    `post_process:"fileName:${FILE_NAME}"`,
  ];

  ref.fake = {
    ...pendingProcess(),
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const line of lines) {
          controller.enqueue(new TextEncoder().encode(`${line}\n`));
        }
        controller.close();
      },
    }),
  } satisfies ManagedProcess;

  try {
    const { items } = await h.flow.resolveAndEnqueue([URL], "None");

    await stdoutRead.promise;
    const entry = [...h.downloads.values()][0];
    assert(
      savedWith.includes(`${h.savePath}/${FILE_NAME}`),
      "a save is scheduled once the destination is known",
    );

    const [view] = h.control.getQueueSnapshot();
    // The id minted on acceptance is the one the entry answers to: it survives
    // the queued → running transition.
    assertEquals(view.id, items[0].id);
    assertEquals(view.state, "running");
    assertEquals(view.progress, {
      downloadedBytes: 2048,
      totalBytes: 4096,
      bytesPerSecond: 1024,
      etaSeconds: 12,
    });

    assertEquals(entry.fileName, FILE_NAME);
    assertEquals(entry.destination, `${h.savePath}/${FILE_NAME}`);
    assertEquals(entry.savePath, h.savePath);
  } finally {
    h.restore();
  }
});

Deno.test("resume - a paused download is kept when its url is already being downloaded", () => {
  // The duplicate filter drops an item whose url is already queued or running.
  // A resume that reaches it is discarded without a word, so without the check
  // below the paused job is deleted, nothing is enqueued, and the user watches
  // a job leave the drawer with no download to replace it.
  const h = buildHarness();
  try {
    h.downloads.set(
      "dup",
      downloadEntry({ id: "dup-1", url: URL, status: "running" }),
    );
    h.pausedJobs.set("job-1", pausedDownload({ savePath: h.savePath }));

    const result = h.control.resumeJob("job-1");

    assertEquals(result.outcome, "not-allowed");
    assert(
      h.pausedJobs.has("job-1"),
      "a refused resume must leave the paused job where it was",
    );
  } finally {
    h.restore();
  }
});

Deno.test("resume - a listing waits for the run its pause released before starting", async () => {
  // SIGTERM stops yt-dlp, not the run around it. The pause releases the
  // single-flight key so the resume cannot join the dying run — but the run
  // keeps writing rows, and a second run starting beside it can insert a
  // mapping for a video the first is already inserting one for.
  const resumed: PausedJob[] = [];
  const h = buildHarness({
    resumeListing: (job) => {
      resumed.push(job);
      return Promise.resolve();
    },
  });
  try {
    const gate = Promise.withResolvers<ListingResult>();
    const entry = listingEntry();
    h.listings.set("list-1", entry);
    h.listingRuntime.inFlight.run(entry.flightKey, () => gate.promise);

    assertEquals(h.control.pauseJob(entry.id).outcome, "paused");
    assertEquals(h.control.resumeJob(entry.id).outcome, "resumed");

    await tick();
    assertEquals(
      resumed.length,
      0,
      "the replacement must not start while the run it replaced is in flight",
    );

    gate.resolve({ url: PLAYLIST_URL, status: "success" });
    await tick();
    await tick();
    assertEquals(resumed.length, 1);
    assertEquals(resumed[0].id, entry.id);
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a running download that will not confirm it exited keeps its partial", async () => {
  // SIGTERM is ignored here, so the grace period runs out and SIGKILL goes out
  // too. A kill makes a process unlikely to still be writing, not certain, and
  // deleting under an open handle is how a cancelled download grows its .part
  // back — so the bytes stay and the answer says so.
  const h = buildHarness();
  try {
    const stubborn = {
      ...pendingProcess(),
      status: new Promise<Deno.CommandStatus>(() => {}),
    };
    h.downloads.set(
      "pending_" + URL,
      downloadEntry({
        id: "job-1",
        savePath: h.savePath,
        fileName: FILE_NAME,
        destination: `${h.savePath}/${FILE_NAME}`,
        spawnedProcess: stubborn,
      }),
    );
    write(h.savePath, [`${FILE_NAME}.part`, `${FILE_NAME}.ytdl`]);

    const result = await h.control.cancelJob("job-1");

    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, false);
    assertEquals(
      remaining(h.savePath),
      [`${FILE_NAME}.part`, `${FILE_NAME}.ytdl`],
      "an unconfirmed exit must leave the partial files alone",
    );
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a paused listing says it has nothing to delete, not that a partial is missing", async () => {
  // A listing writes rows, not files. Falling through to the download path made
  // it report a partial file it could not locate — on a disk it never wrote to.
  const h = buildHarness();
  try {
    h.pausedJobs.set("list-1", pausedListing({ savePath: undefined }));

    const result = await h.control.cancelJob("list-1");

    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, false);
    assertEquals(result.detail, undefined);
    assert(!h.pausedJobs.has("list-1"));
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a listing cancelled while its resume is waiting never starts", async () => {
  // The window between an accepted listing resume and the run it starts. A
  // cancel sent into it used to answer `not-found` and the listing went ahead
  // regardless — the user asked for it to stop and it did not.
  const resumed: PausedJob[] = [];
  const h = buildHarness({
    resumeListing: (job) => {
      resumed.push(job);
      return Promise.resolve();
    },
  });
  try {
    const gate = Promise.withResolvers<ListingResult>();
    const entry = listingEntry();
    h.listings.set("list-1", entry);
    h.listingRuntime.inFlight.run(entry.flightKey, () => gate.promise);

    h.control.pauseJob(entry.id);
    h.control.resumeJob(entry.id);

    // Still a job: reported as queued, which is what puts a Cancel — and only
    // a Cancel — on it in the drawer.
    const waiting = h.control.getListingSnapshot();
    assertEquals(waiting.length, 1);
    assertEquals(waiting[0].id, entry.id);
    assertEquals(waiting[0].state, "queued");

    const result = await h.control.cancelJob(entry.id);
    assertEquals(result.outcome, "cancelled");
    assertEquals(result.partialDeleted, false);
    assertEquals(h.control.getListingSnapshot().length, 0);
    // Marked as well as untracked: by the time a cancel can arrive the resume
    // may already have been asked to start and be parked on the semaphore, and
    // the tombstone is gone by then. Only the mark reaches that run.
    assert(
      h.listingRuntime.abandoned.has(entry.id),
      "the run must be told it was cancelled, not only untracked",
    );

    gate.resolve({ url: PLAYLIST_URL, status: "success" });
    await tick();
    await tick();
    assertEquals(
      resumed.length,
      0,
      "a listing cancelled while waiting must not start when the wait ends",
    );
  } finally {
    h.restore();
  }
});

Deno.test("pause and resume - a listing waiting to start again is not a missing job", async () => {
  // The snapshot calls this job queued, so pause and resume are both invalid
  // transitions on a job that exists. Answering `not-found` told the drawer the
  // job had gone, which is the opposite of what happened — and neither attempt
  // may take it out of the wait.
  const resumed: PausedJob[] = [];
  const h = buildHarness({
    resumeListing: (job) => {
      resumed.push(job);
      return Promise.resolve();
    },
  });
  try {
    const gate = Promise.withResolvers<ListingResult>();
    const entry = listingEntry();
    h.listings.set("list-1", entry);
    h.listingRuntime.inFlight.run(entry.flightKey, () => gate.promise);

    h.control.pauseJob(entry.id);
    h.control.resumeJob(entry.id);

    assertEquals(h.control.pauseJob(entry.id).outcome, "not-allowed");
    assertEquals(h.control.resumeJob(entry.id).outcome, "not-allowed");
    assertEquals(h.control.getListingSnapshot().length, 1);

    gate.resolve({ url: PLAYLIST_URL, status: "success" });
    await tick();
    await tick();
    assertEquals(
      resumed.length,
      1,
      "neither refused action may cancel the resume that is waiting",
    );
  } finally {
    h.restore();
  }
});

Deno.test("cancel - a listing run that was already queued for a slot declines to start", async () => {
  // The other half of the mark. `listWithSemaphore` registers a listing only
  // after it takes a slot, so between the resume and the slot there is no entry
  // to find and no process to signal — and the run is already under way. The
  // only thing that can still stop it is the run itself reading the mark.
  const h = buildHarness();
  try {
    const job = pausedListing({ id: "list-9" });
    h.listingRuntime.abandon(job.id);

    const results = await resumeListing(h.listingRuntime, job);

    assertEquals(results[0].status, "cancelled");
    assertEquals(
      h.listings.size,
      0,
      "a declined listing must not register itself",
    );
    assertEquals(
      h.listingRuntime.abandoned.has(job.id),
      false,
      "the mark is consumed, so it cannot strand a later run under the same id",
    );
  } finally {
    h.restore();
  }
});

Deno.test("resume - a listing whose request is already being listed stays paused", () => {
  // A pause releases the single-flight key so a resume cannot join the run it is
  // killing, which leaves the key free for anyone else. A plain `/list` for the
  // same URL, monitoring type and scheduled-update state takes it back — and the
  // resume then joins that run instead of starting one of its own, so the id the
  // user is tracking is never registered.
  const resumed: PausedJob[] = [];
  const h = buildHarness({
    resumeListing: (job) => {
      resumed.push(job);
      return Promise.resolve();
    },
  });
  try {
    const entry = listingEntry();
    h.pausedJobs.set(entry.id, pausedListing());
    h.listingRuntime.inFlight.run(
      entry.flightKey,
      () => Promise.resolve({ url: PLAYLIST_URL, status: "success" }),
    );

    const result = h.control.resumeJob(entry.id);

    assertEquals(result.outcome, "not-allowed");
    assert(h.pausedJobs.has(entry.id), "the job must stay paused");
    assertEquals(resumed.length, 0);
  } finally {
    h.restore();
  }
});

Deno.test("resume - a listing whose key is taken while it waits goes back to paused", async () => {
  // The same conflict, arriving after the resume was accepted rather than
  // before. Answering "resumed" and then not starting would leave the user with
  // a job they cannot see, cancel, or retry.
  const resumed: PausedJob[] = [];
  const h = buildHarness({
    resumeListing: (job) => {
      resumed.push(job);
      return Promise.resolve();
    },
  });
  try {
    const gate = Promise.withResolvers<ListingResult>();
    const entry = listingEntry();
    h.listings.set("list-1", entry);
    h.listingRuntime.inFlight.run(entry.flightKey, () => gate.promise);

    h.control.pauseJob(entry.id);
    assertEquals(h.control.resumeJob(entry.id).outcome, "resumed");

    // A plain `/list` for the same request takes the released key while the
    // resume is still waiting for the old run to settle. Left pending on
    // purpose: a run that settled at once would release the key again through
    // single-flight's own cleanup before the resume ever looked.
    const competing = Promise.withResolvers<ListingResult>();
    h.listingRuntime.inFlight.run(entry.flightKey, () => competing.promise);

    gate.resolve({ url: PLAYLIST_URL, status: "success" });
    await tick();
    await tick();
    competing.resolve({ url: PLAYLIST_URL, status: "success" });

    assertEquals(resumed.length, 0);
    assert(h.pausedJobs.has(entry.id), "paused again, not lost");
    const waiting = h.control.getListingSnapshot();
    assertEquals(waiting.length, 1);
    assertEquals(waiting[0].state, "paused");
  } finally {
    h.restore();
  }
});

Deno.test("job-control - emits job-paused and job-resumed socket events", () => {
  const h = buildHarness();
  try {
    const entry = downloadEntry({
      status: "running",
      spawnedProcess: pendingProcess(),
    });
    h.downloads.set("dl-1", entry);

    const pauseResult = h.control.pauseJob(entry.id);
    assertEquals(pauseResult.outcome, "paused");
    const pauseEvents = h.emitted.filter((e) => e.event === "job-paused");
    assertEquals(pauseEvents.length, 1);
    assertEquals(pauseEvents[0].payload.id, entry.id);

    const resumeResult = h.control.resumeJob(entry.id);
    assertEquals(resumeResult.outcome, "resumed");
    const resumeEvents = h.emitted.filter((e) => e.event === "job-resumed");
    assertEquals(resumeEvents.length, 1);
    assertEquals(resumeEvents[0].payload.id, entry.id);
  } finally {
    h.restore();
  }
});

// ---------------------------------------------------------------------------
// Plan 07: the ordered queue, resume to the front, holds, and restarts
// ---------------------------------------------------------------------------

const URLS = [1, 2, 3].map((n) => `https://www.youtube.com/watch?v=q${n}`);

/**
 * Runs `fn` with one download slot, through the real flow: the first URL
 * takes the slot and stays running, the rest wait.
 */
async function withOneSlot(
  fn: (h: Harness, ids: string[]) => Promise<void>,
  deps: Parameters<typeof buildHarness>[0] = {},
) {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 1;
  const h = buildHarness({ installVideoTable: true, ...deps });
  try {
    const { items } = await h.flow.resolveAndEnqueue(URLS, "None");
    await tick();
    await fn(h, items.map((i) => i.id));
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
}

const stateOf = (h: Harness, id: string) =>
  h.control.getQueueSnapshot().find((v) => v.id === id);

Deno.test("jobs - cancelling a queued download reports it at once", async () => {
  await withOneSlot(async (h, [, second]) => {
    const result = await h.control.cancelJob(second);
    assertEquals(result.outcome, "cancelled");
    await tick();
    // Not when its turn would have come: the first job is still running.
    const failed = h.emitted.filter((e) => e.event === "download-failed");
    assertEquals(failed.map((e) => e.payload.url), [URLS[1]]);
    assertEquals(failed[0].payload.error, "Cancelled before it started");
    assertEquals(h.flow.queue.order().length, 1);
  });
});

Deno.test("jobs - moving a running job is not allowed", async () => {
  await withOneSlot((h, [first, second, third]) => {
    assertEquals(stateOf(h, first)?.state, "running");
    assertEquals(h.control.moveJob(first, "move-up").outcome, "not-allowed");
    assertEquals(h.control.moveJob("nobody", "move-up").outcome, "not-found");

    // A waiting one moves, and the positions follow the queue.
    assertEquals(stateOf(h, second)?.queuePosition, 1);
    assertEquals(h.control.moveJob(third, "move-up").outcome, "moved");
    assertEquals(stateOf(h, third)?.queuePosition, 1);
    assertEquals(stateOf(h, second)?.queuePosition, 2);
    assertEquals(
      h.control.moveJob(third, "move-top").outcome,
      "not-allowed",
      "already first",
    );
    return Promise.resolve();
  });
});

Deno.test("jobs - a resumed download starts before queued ones", async () => {
  await withOneSlot(async (h, [first, second, third]) => {
    assertEquals(h.control.pauseJob(first).outcome, "paused");
    await tick();
    // The slot it gave up went to the next in line.
    assertEquals(stateOf(h, second)?.state, "running");

    assertEquals(h.control.resumeJob(first).outcome, "resumed");
    await tick();
    assertEquals(h.flow.queue.order(), [first, third]);
  });
});

Deno.test("jobs - a resume doesn't stop the running download", async () => {
  const spawned: ReturnType<typeof pendingProcess>[] = [];
  await withOneSlot(async (h, [first, second]) => {
    h.control.pauseJob(first);
    await tick();
    const running = spawned.at(-1)!;
    h.control.resumeJob(first);
    await tick();
    assertEquals(running.killed, false);
    assertEquals(stateOf(h, second)?.state, "running");
    assertEquals(stateOf(h, first)?.state, "queued");
  }, {
    spawnPythonProcess: () => {
      const p = pendingProcess();
      spawned.push(p);
      return p;
    },
  });
});

Deno.test("jobs - with one slot busy, a resumed job reports position 1", async () => {
  await withOneSlot(async (h, [first]) => {
    h.control.pauseJob(first);
    await tick();
    h.control.resumeJob(first);
    // Before and after it has joined the line.
    assertEquals(stateOf(h, first)?.queuePosition, 1);
    await tick();
    assertEquals(stateOf(h, first)?.queuePosition, 1);
  });
});

Deno.test("jobs - resume all keeps the order when paused runs exit out of order", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 3;
  // The first three runs exit only when told to, as a slow yt-dlp would.
  const exits: PromiseWithResolvers<Deno.CommandStatus>[] = [];
  const slow = () => {
    const p = pendingProcess();
    if (exits.length >= 3) return p;
    const exit = Promise.withResolvers<Deno.CommandStatus>();
    exits.push(exit);
    return { ...p, status: exit.promise, kill: () => true };
  };
  const h = buildHarness({ installVideoTable: true, spawnPythonProcess: slow });
  const exited = { success: false, code: 143, signal: "SIGTERM" } as const;
  try {
    const { items } = await h.flow.resolveAndEnqueue(URLS, "None");
    await tick();
    const [first, second, third] = items.map((i) => i.id);
    assertEquals(h.control.pauseAll().count, 3);
    config.queue.maxDownloads = 1;

    const resuming = h.control.resumeAll();
    // The earliest run exits first, which used to put it last in line.
    exits[0].resolve(exited);
    await tick();
    exits[1].resolve(exited);
    await tick();
    exits[2].resolve(exited);
    assertEquals((await resuming).count, 3);
    await tick();
    await tick();
    assertEquals(stateOf(h, first)?.state, "running");
    assertEquals(stateOf(h, second)?.queuePosition, 1);
    assertEquals(stateOf(h, third)?.queuePosition, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a resume waits past the SIGKILL until the old yt-dlp is gone", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 2;
  // Ignores SIGTERM, and is still exiting when the grace period runs out.
  const exit = Promise.withResolvers<Deno.CommandStatus>();
  let spawns = 0;
  const stubborn = () => {
    spawns++;
    const p = pendingProcess();
    return spawns === 1 ? { ...p, status: exit.promise, kill: () => true } : p;
  };
  const h = buildHarness({
    installVideoTable: true,
    spawnPythonProcess: stubborn,
  });
  try {
    const { items: [job] } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    await tick();
    h.control.pauseJob(job.id);
    h.control.resumeJob(job.id);
    // Past the 3 s grace period, when SIGKILL has been sent.
    await new Promise((resolve) => setTimeout(resolve, 3_300));
    assertEquals(
      spawns,
      1,
      "no second yt-dlp while the first may hold the .part",
    );
    exit.resolve({ success: false, code: 137, signal: "SIGKILL" });
    await tick();
    await tick();
    assertEquals(spawns, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - resume all twice still starts the earliest job first", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 3;
  const h = buildHarness({ installVideoTable: true });
  try {
    const { items } = await h.flow.resolveAndEnqueue(URLS, "None");
    await tick();
    const [first, second, third] = items.map((i) => i.id);
    // One full round first; the second, checked below, is the one that reversed.
    for (let round = 0; round < 1; round++) {
      assertEquals(h.control.pauseAll().count, 3);
      await tick();
      assertEquals((await h.control.resumeAll()).count, 3);
      await tick();
      await tick();
    }
    config.queue.maxDownloads = 1;
    assertEquals(h.control.pauseAll().count, 3);
    await tick();
    assertEquals((await h.control.resumeAll()).count, 3);
    await tick();
    await tick();
    assertEquals(stateOf(h, first)?.state, "running");
    assertEquals(stateOf(h, second)?.queuePosition, 1);
    assertEquals(stateOf(h, third)?.queuePosition, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a resume waiting for a slot keeps where its partial files are", async () => {
  await withOneSlot(async (h, [first]) => {
    const entry = [...h.downloads.values()].find((e) => e.id === first)!;
    entry.destination = "/data/None/q1.mp4";
    entry.fileName = "q1.mp4";
    h.control.pauseJob(first);
    await tick();
    // The second job has the slot now, so the resumed one waits in line.
    assertEquals(h.control.resumeJob(first).outcome, "resumed");
    await tick();
    assertEquals(stateOf(h, first)?.state, "queued");
    const waiting = [...h.downloads.values()].find((e) => e.id === first)!;
    assertEquals(waiting.destination, "/data/None/q1.mp4");
    assertEquals(waiting.fileName, "q1.mp4");
  });
});

Deno.test("jobs - a resumed download's own output path replaces the carried one", async () => {
  // The title, and so the file name, can change while a job is paused. The
  // carried path is only a stand-in until the new run says where it writes:
  // a cancel after that has to find this run's partial, not the last one's.
  const paths = ["/data/None/old.mp4", "/data/None/new.mp4"];
  let spawned = 0;
  const h = buildHarness({
    installVideoTable: true,
    streamTextChunks: (stream) =>
      (async function* () {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          yield decoder.decode(value);
        }
      })(),
    spawnPythonProcess: () => {
      const line = `filePath:${paths[Math.min(spawned++, 1)]}\n`;
      return {
        ...pendingProcess(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(line));
            controller.close();
          },
        }),
      } satisfies ManagedProcess;
    },
  });
  try {
    const { items } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    const id = items[0].id;
    const entryOf = () => [...h.downloads.values()].find((e) => e.id === id);
    await waitUntil(() => entryOf()?.destination === paths[0]);

    h.control.pauseJob(id);
    await tick();
    assertEquals(h.control.resumeJob(id).outcome, "resumed");
    await waitUntil(() => spawned === 2 && entryOf()?.destination === paths[1]);
    assertEquals(entryOf()?.destination, paths[1]);
  } finally {
    h.restore();
  }
});

Deno.test("jobs - a resume waits for the paused yt-dlp to exit", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 2;
  // A process that takes its time to exit after SIGTERM.
  const exit = Promise.withResolvers<Deno.CommandStatus>();
  let spawns = 0;
  const slow = () => {
    spawns++;
    const p = pendingProcess();
    return spawns === 1 ? { ...p, status: exit.promise, kill: () => true } : p;
  };
  const h = buildHarness({ installVideoTable: true, spawnPythonProcess: slow });
  try {
    const { items: [job] } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    await tick();
    assertEquals(spawns, 1);
    h.control.pauseJob(job.id);
    h.control.resumeJob(job.id);
    await tick();
    // A free slot, and still no second yt-dlp on the same .part.
    assertEquals(spawns, 1);
    assertEquals(stateOf(h, job.id)?.state, "queued");
    exit.resolve({ success: false, code: 143, signal: "SIGTERM" });
    await tick();
    await tick();
    assertEquals(spawns, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a pause while a resume waits for the old yt-dlp holds it", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 2;
  const exit = Promise.withResolvers<Deno.CommandStatus>();
  let spawns = 0;
  const slow = () => {
    spawns++;
    const p = pendingProcess();
    return spawns === 1 ? { ...p, status: exit.promise, kill: () => true } : p;
  };
  const h = buildHarness({ installVideoTable: true, spawnPythonProcess: slow });
  try {
    const { items: [job] } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    await tick();
    h.control.pauseJob(job.id);
    h.control.resumeJob(job.id);
    await tick();
    // Not in the line yet, and Pause all still catches it.
    assertEquals(h.control.pauseAll().count, 1);
    assertEquals(stateOf(h, job.id)?.state, "paused");
    exit.resolve({ success: false, code: 143, signal: "SIGTERM" });
    await tick();
    await tick();
    assertEquals(spawns, 1, "the pause holds once the old run exits");
    assert(h.flow.queue.isHeld(job.id), "it joined the line held");
    assertEquals(h.control.resumeJob(job.id).outcome, "resumed");
    await tick();
    assertEquals(spawns, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - resuming before the old yt-dlp exits undoes a pause made meanwhile", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 2;
  const exit = Promise.withResolvers<Deno.CommandStatus>();
  let spawns = 0;
  const slow = () => {
    spawns++;
    const p = pendingProcess();
    return spawns === 1 ? { ...p, status: exit.promise, kill: () => true } : p;
  };
  const h = buildHarness({ installVideoTable: true, spawnPythonProcess: slow });
  try {
    const { items: [job] } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    await tick();
    h.control.pauseJob(job.id);
    h.control.resumeJob(job.id);
    await tick();
    assertEquals(h.control.pauseJob(job.id).outcome, "paused");
    assertEquals(h.control.resumeJob(job.id).outcome, "resumed");
    exit.resolve({ success: false, code: 143, signal: "SIGTERM" });
    await tick();
    await tick();
    assertEquals(spawns, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a video paused while a request is being looked up is not queued again", async () => {
  const h = buildHarness({ installVideoTable: true });
  const videoTable = VideoMetadata as unknown as {
    findOne: (options: unknown) => Promise<unknown>;
  };
  const stubbed = videoTable.findOne;
  let lookups = 0;
  // The first URL passes its paused check; it is paused while the second is
  // being looked up, which is the window the final check has to cover.
  videoTable.findOne = (options) => {
    if (++lookups === 2) {
      h.pausedJobs.set(
        "p",
        pausedDownload({ id: "p", url: URLS[0], savePath: h.savePath }),
      );
    }
    return stubbed(options);
  };
  try {
    const result = await h.flow.resolveAndEnqueue(URLS.slice(0, 2), "None");
    assertEquals(result.items.map((i) => i.url), [URLS[1]]);
    assertEquals(result.paused, [URLS[0]]);
    assertEquals(
      [...h.downloads.values()].map((e) => e.url),
      [URLS[1]],
    );
  } finally {
    videoTable.findOne = stubbed;
    h.restore();
  }
});

Deno.test("cancel - a video stays reserved until a cancelled resume's partial is gone", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 2;
  const exit = Promise.withResolvers<Deno.CommandStatus>();
  let spawns = 0;
  const slow = () => {
    spawns++;
    const p = pendingProcess();
    return spawns === 1 ? { ...p, status: exit.promise, kill: () => true } : p;
  };
  const h = buildHarness({ installVideoTable: true, spawnPythonProcess: slow });
  try {
    const { items: [job] } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    await tick();
    const running = [...h.downloads.values()].find((e) => e.id === job.id)!;
    running.destination = `${h.savePath}/q1.mp4`;
    write(h.savePath, ["q1.mp4.part"]);
    h.control.pauseJob(job.id);
    h.control.resumeJob(job.id);
    await tick();
    const cancelling = h.control.cancelJob(job.id);
    await tick();
    // The old run has not exited, so its partial is not deleted yet: a new
    // request for the video now would write the file about to be removed.
    const again = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    assertEquals(again.items, []);
    assertEquals(again.paused, [URLS[0]]);
    exit.resolve({ success: false, code: 143, signal: "SIGTERM" });
    assertEquals((await cancelling).partialDeleted, true);
    assertEquals(h.control.isReserved(URLS[0]), false);
    const later = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    assertEquals(later.items.length, 1, "free again once cleanup is done");
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a paused video isn't queued again; the answer is to resume it", async () => {
  await withOneSlot(async (h, [first]) => {
    h.control.pauseJob(first);
    const again = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    assertEquals(again.items, []);
    assertEquals(again.paused, [URLS[0]]);
    assert(h.pausedJobs.has(first), "the paused job is still there");
  });
});

Deno.test("jobs - pause on a queued job holds it in place, and resume releases it", async () => {
  await withOneSlot(async (h, [first, second, third]) => {
    assertEquals(h.control.pauseJob(second).outcome, "paused");
    assertEquals(stateOf(h, second)?.state, "paused");
    assertEquals(stateOf(h, third)?.queuePosition, 1);
    assertEquals(h.control.pauseJob(second).outcome, "not-allowed");

    // The running job finishes its slot: the held one is skipped.
    h.control.pauseJob(first);
    await tick();
    assertEquals(stateOf(h, third)?.state, "running");
    assertEquals(stateOf(h, second)?.state, "paused");

    assertEquals(h.control.resumeJob(second).outcome, "resumed");
    assertEquals(stateOf(h, second)?.state, "queued");
  });
});

Deno.test("jobs - pause all and resume all", async () => {
  await withOneSlot(async (h, [first, second, third]) => {
    const paused = h.control.pauseAll();
    assertEquals(paused.count, 3);
    await tick();
    const states = () =>
      [first, second, third].map((id) => stateOf(h, id)?.state);
    assertEquals(states(), ["paused", "paused", "paused"]);

    const resumed = await h.control.resumeAll();
    assertEquals(resumed.count, 3);
    await tick();
    await tick();
    // The first one, paused while running, is back at the front and starts.
    assertEquals(stateOf(h, first)?.state, "running");
    assertEquals(stateOf(h, second)?.state, "queued");
    assertEquals(stateOf(h, third)?.state, "queued");
  });
});

Deno.test("jobs - resume all with free slots starts the earliest job first", async () => {
  // The restart case: every download comes back paused and nothing is
  // running, so each resume could take a free slot the moment it joins.
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 3;
  const h = buildHarness({ installVideoTable: true });
  try {
    const { items } = await h.flow.resolveAndEnqueue(URLS, "None");
    await tick();
    const [first, second, third] = items.map((i) => i.id);
    assertEquals(h.control.pauseAll().count, 3);
    await tick();
    // The flow re-reads the limit on every enqueue, so set it at the source.
    config.queue.maxDownloads = 1;

    assertEquals((await h.control.resumeAll()).count, 3);
    await tick();
    await tick();
    assertEquals(stateOf(h, first)?.state, "running");
    assertEquals(stateOf(h, second)?.queuePosition, 1);
    assertEquals(stateOf(h, third)?.queuePosition, 2);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - held jobs in the line don't confuse the waiting ones' numbers", async () => {
  const urls = [1, 2, 3, 4, 5, 6, 7].map((n) =>
    `https://www.youtube.com/watch?v=h${n}`
  );
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 1;
  const h = buildHarness({ installVideoTable: true });
  try {
    const { items } = await h.flow.resolveAndEnqueue(urls, "None");
    await tick();
    const ids = items.map((i) => i.id);
    // Held jobs scattered through the line, then moves across them.
    for (const id of [ids[2], ids[4]]) {
      assertEquals(h.control.pauseJob(id).outcome, "paused");
    }
    assertEquals(h.control.moveJob(ids[6], "move-top").outcome, "moved");
    assertEquals(h.control.moveJob(ids[1], "move-bottom").outcome, "moved");
    assertEquals(h.control.moveJob(ids[5], "move-up").outcome, "moved");

    const expected = h.flow.queue.order().filter((id) =>
      !h.flow.queue.isHeld(id)
    );
    const numbered = h.control.getQueueSnapshot()
      .filter((v) => v.state === "queued")
      .sort((a, b) => a.queuePosition - b.queuePosition)
      .map((v) => v.id);
    assertEquals(numbered, expected);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a download paused for 14 days is dropped with its partials", async () => {
  const h = buildHarness();
  try {
    write(h.savePath, [`${FILE_NAME}.part`, "neighbour.mp4.part"]);
    const now = Date.now();
    h.pausedJobs.set(
      "old",
      pausedDownload({
        id: "old",
        savePath: h.savePath,
        fileName: FILE_NAME,
        pausedAt: now - 15 * 24 * 3600 * 1000,
      }),
    );
    h.pausedJobs.set(
      "fresh",
      pausedDownload({
        id: "fresh",
        url: URLS[1],
        savePath: h.savePath,
        fileName: "fresh.mp4",
        pausedAt: now - 24 * 3600 * 1000,
      }),
    );
    assertEquals(await h.control.expirePaused(now), 1);
    assertEquals([...h.pausedJobs.keys()], ["fresh"]);
    assertEquals(remaining(h.savePath), ["neighbour.mp4.part"]);
  } finally {
    h.restore();
  }
});

Deno.test("jobs - expiry skips a job resumed while an earlier one was being deleted", async () => {
  const h = buildHarness({ installVideoTable: true });
  try {
    const now = Date.now();
    const old = now - 15 * 24 * 3600 * 1000;
    write(h.savePath, [`${FILE_NAME}.part`, "b.mp4.part"]);
    h.pausedJobs.set(
      "a",
      pausedDownload({
        id: "a",
        savePath: h.savePath,
        fileName: FILE_NAME,
        pausedAt: old,
      }),
    );
    h.pausedJobs.set(
      "b",
      pausedDownload({
        id: "b",
        url: URLS[1],
        savePath: h.savePath,
        fileName: "b.mp4",
        pausedAt: old,
      }),
    );
    const expiring = h.control.expirePaused(now);
    // Expiry is awaiting the disk for "a" now; "b" resumes in that window.
    h.pausedJobs.delete("b");
    assertEquals(await expiring, 1);
    assertEquals(remaining(h.savePath), ["b.mp4.part"]);
  } finally {
    h.restore();
  }
});

Deno.test("jobs - an expiring download keeps its URL reserved until its files are gone", async () => {
  const h = buildHarness({ installVideoTable: true });
  try {
    const now = Date.now();
    write(h.savePath, [`${FILE_NAME}.part`]);
    h.pausedJobs.set(
      "a",
      pausedDownload({
        id: "a",
        url: URLS[0],
        savePath: h.savePath,
        fileName: FILE_NAME,
        pausedAt: now - 15 * 24 * 3600 * 1000,
      }),
    );
    const expiring = h.control.expirePaused(now);
    // The delete is in flight: a new request and a resume are both refused.
    const again = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    assertEquals(again.items, []);
    assertEquals(again.paused, [URLS[0]]);
    assertEquals(h.control.resumeJob("a").outcome, "not-allowed");
    assertEquals(await expiring, 1);
    assertEquals(h.pausedJobs.has("a"), false);
    assertEquals(remaining(h.savePath), []);
  } finally {
    h.restore();
  }
});

Deno.test("jobs - a cancel during expiry does not free the video before expiry's delete is done", async () => {
  const h = buildHarness({ installVideoTable: true });
  const originalRemove = Deno.remove;
  // Holds the first delete (expiry's) until told to go, so the cancel's own
  // delete can finish first, which is the order the race needs.
  const expiryDelete = Promise.withResolvers<void>();
  let removes = 0;
  Deno.remove = (async (...args: Parameters<typeof Deno.remove>) => {
    if (removes++ === 0) await expiryDelete.promise;
    return await originalRemove(...args);
  }) as typeof Deno.remove;
  try {
    const now = Date.now();
    write(h.savePath, [`${FILE_NAME}.part`]);
    h.pausedJobs.set(
      "a",
      pausedDownload({
        id: "a",
        url: URLS[0],
        savePath: h.savePath,
        fileName: FILE_NAME,
        pausedAt: now - 15 * 24 * 3600 * 1000,
      }),
    );
    const expiring = h.control.expirePaused(now);
    let expired = false;
    void expiring.then(() => (expired = true));
    while (removes === 0) await tick();
    // Cancelled while expiry is still deleting: the cancel finishes first.
    assertEquals((await h.control.cancelJob("a")).outcome, "cancelled");
    assertEquals(expired, false, "expiry's delete is still pending");
    // So the video stays reserved, and a new request for it is turned away
    // instead of starting a `.part` the pending delete would remove.
    assertEquals(h.control.isReserved(URLS[0]), true);
    const again = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    assertEquals(again.items, []);
    assertEquals(again.paused, [URLS[0]]);
    expiryDelete.resolve();
    await expiring;
    assertEquals(h.control.isReserved(URLS[0]), false);
  } finally {
    Deno.remove = originalRemove;
    expiryDelete.resolve();
    h.restore();
  }
});

Deno.test("cancel - a resume still waiting on the old yt-dlp deletes only after it exits", async () => {
  const before = config.queue.maxDownloads;
  config.queue.maxDownloads = 2;
  const exit = Promise.withResolvers<Deno.CommandStatus>();
  let spawns = 0;
  const slow = () => {
    spawns++;
    const p = pendingProcess();
    return spawns === 1 ? { ...p, status: exit.promise, kill: () => true } : p;
  };
  const h = buildHarness({ installVideoTable: true, spawnPythonProcess: slow });
  try {
    const { items: [job] } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    await tick();
    const running = [...h.downloads.values()].find((e) => e.id === job.id)!;
    running.destination = `${h.savePath}/q1.mp4`;
    write(h.savePath, ["q1.mp4.part"]);
    h.control.pauseJob(job.id);
    h.control.resumeJob(job.id);
    await tick();
    let settled = false;
    const cancelling = h.control.cancelJob(job.id).then((r) => {
      settled = true;
      return r;
    });
    await tick();
    assertEquals(settled, false, "waits for the old yt-dlp first");
    assertEquals(remaining(h.savePath), ["q1.mp4.part"]);
    exit.resolve({ success: false, code: 143, signal: "SIGTERM" });
    const result = await cancelling;
    assertEquals(result.partialDeleted, true);
    assertEquals(remaining(h.savePath), []);
  } finally {
    config.queue.maxDownloads = before;
    h.restore();
  }
});

Deno.test("jobs - a download held for more than 14 days is dropped with its partial files", async () => {
  await withOneSlot(async (h, [, second, third]) => {
    write(h.savePath, ["q2.mp4.part", "neighbour.mp4.part"]);
    assertEquals(h.control.pauseJob(second).outcome, "paused");
    assertEquals(h.control.pauseJob(third).outcome, "paused");
    const now = Date.now();
    const held = [...h.downloads.values()].find((e) => e.id === second)!;
    held.heldAt = now - 15 * 24 * 3600 * 1000;
    held.destination = `${h.savePath}/q2.mp4`;
    assertEquals(await h.control.expirePaused(now), 1);
    assertEquals(stateOf(h, second), undefined);
    assertEquals(stateOf(h, third)?.state, "paused", "a fresh hold stays");
    assertEquals(remaining(h.savePath), ["neighbour.mp4.part"]);
  });
});

Deno.test("jobs - new downloads are numbered after a restored job", async () => {
  const h = buildHarness({ installVideoTable: true });
  try {
    h.flow.noteAcceptance(50);
    const { items } = await h.flow.resolveAndEnqueue([URLS[0]], "None");
    assertEquals(items[0].queuePosition, 51);
  } finally {
    h.restore();
  }
});

Deno.test("jobaction - moves and bulk actions route, and a missing id is not-found", async () => {
  const calls: string[] = [];
  const ok = (id: string, action: string) => ({
    id,
    action,
    outcome: "moved",
    partialDeleted: null,
  });
  const handlers = {
    pauseJob: () => ok("", "pause") as never,
    resumeJob: () => ok("", "resume") as never,
    cancelJob: () => Promise.resolve(ok("", "cancel") as never),
    moveJob: (id: string, action: string) => {
      calls.push(`${action}:${id}`);
      return ok(id, action) as never;
    },
    pauseAll: () => {
      calls.push("pause-all");
      return { ...ok("*", "pause-all"), count: 2 } as never;
    },
    resumeAll: () => Promise.resolve(ok("*", "resume-all") as never),
  };
  const answer = async (body: Record<string, unknown>) => {
    let text = "";
    await processJobActionRequest(handlers, body as never, {
      headersSent: false,
      setHeader: () => {},
      writeHead: () => {},
      write: () => {},
      end: (chunk?: string | Uint8Array) => {
        text = typeof chunk === "string"
          ? chunk
          : new TextDecoder().decode(chunk);
      },
    } as never);
    return JSON.parse(text);
  };
  assertEquals(
    (await answer({ id: "j", action: "move-down" })).outcome,
    "moved",
  );
  assertEquals((await answer({ action: "pause-all" })).count, 2);
  assertEquals((await answer({ action: "pause" })).outcome, "not-found");
  assertEquals(calls, ["move-down:j", "pause-all"]);
});

/**
 * The owner's rule for a `/list` that changes a playlist's monitoring mode while
 * that playlist is still being listed (2026-12-07): the running listing finishes
 * with the mode it arrived with, the new mode is applied by a second listing
 * after it, and a repeat with the same mode is skipped.
 *
 * The second listing here is abandoned before it starts, so it settles as
 * "cancelled" the moment it takes a slot and never reaches the database. That
 * is enough to see when it would have started.
 */
Deno.test("listing - a new monitoring mode waits for the running listing of that URL", async () => {
  const h = buildHarness();
  try {
    const running = Promise.withResolvers<ListingResult>();
    h.listingRuntime.perUrl.run(PLAYLIST_URL, () => running.promise);

    h.listingRuntime.abandon("list-end");
    let settled = false;
    const second = listItemsConcurrently(
      h.listingRuntime,
      [{
        url: PLAYLIST_URL,
        type: "playlist",
        previousMonitoringType: "Start",
        currentMonitoringType: "End",
        jobId: "list-end",
        reason: "Monitoring type changed",
      }],
      10,
      false,
    ).then((results) => {
      settled = true;
      return results;
    });

    await tick();
    await tick();
    assertEquals(settled, false, "must not start beside the running listing");
    assertEquals(
      h.listingRuntime.abandoned.has("list-end"),
      true,
      "has not even taken a slot yet",
    );
    assertEquals(
      getListingQueueDepth(h.listingRuntime),
      1,
      "the waiting listing counts toward the backlog",
    );

    running.resolve({ url: PLAYLIST_URL, status: "completed" });
    const results = await second;
    assertEquals(results[0].status, "cancelled");
    assertEquals(getListingQueueDepth(h.listingRuntime), 0);
  } finally {
    h.restore();
  }
});

Deno.test("listing - the second mode still runs when the listing ahead of it fails", async () => {
  const h = buildHarness();
  try {
    const running = Promise.withResolvers<ListingResult>();
    h.listingRuntime.perUrl.run(PLAYLIST_URL, () => running.promise)
      .catch(() => {});

    h.listingRuntime.abandon("list-end");
    const second = listItemsConcurrently(
      h.listingRuntime,
      [{
        url: PLAYLIST_URL,
        type: "playlist",
        currentMonitoringType: "End",
        jobId: "list-end",
        reason: "Monitoring type changed",
      }],
      10,
      false,
    );

    running.reject(new Error("yt-dlp died"));
    const results = await second;
    assertEquals(results[0].status, "cancelled", "it ran once the first ended");
  } finally {
    h.restore();
  }
});

Deno.test("listing - the same monitoring mode joins the running listing", async () => {
  const h = buildHarness();
  try {
    const item = {
      url: PLAYLIST_URL,
      type: "playlist" as const,
      currentMonitoringType: "Start",
      reason: "Monitoring type changed",
    };
    const running = Promise.withResolvers<ListingResult>();
    const key = JSON.stringify([PLAYLIST_URL, "Start", false]);
    h.listingRuntime.inFlight.run(key, () => running.promise);

    const repeat = listItemsConcurrently(h.listingRuntime, [item], 10, false);
    await tick();
    assertEquals(
      getListingQueueDepth(h.listingRuntime),
      0,
      "a repeat with the same mode queues nothing of its own",
    );

    running.resolve({ url: PLAYLIST_URL, status: "completed", title: "A" });
    const results = await repeat;
    assertEquals(results[0].title, "A", "it got the running listing's result");
  } finally {
    h.restore();
  }
});

Deno.test("listing - other URLs are not held up by a busy one", async () => {
  const h = buildHarness();
  try {
    const running = Promise.withResolvers<ListingResult>();
    h.listingRuntime.perUrl.run(PLAYLIST_URL, () => running.promise);

    h.listingRuntime.abandon("other");
    const results = await listItemsConcurrently(
      h.listingRuntime,
      [{
        url: "https://mock-tube/playlist/other.rss",
        type: "playlist",
        currentMonitoringType: "End",
        jobId: "other",
        reason: "URL not found in database",
      }],
      10,
      false,
    );
    assertEquals(results[0].status, "cancelled");
    running.resolve({ url: PLAYLIST_URL, status: "completed" });
  } finally {
    h.restore();
  }
});
