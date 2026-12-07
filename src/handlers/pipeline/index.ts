import type {
  DownloadProcessEntry,
  ListingProcessEntry,
  PausedJob,
  PipelineHandlerDependencies,
} from "./types.ts";
import {
  cleanupStaleProcesses,
  createProcessManager,
} from "./process-manager.ts";
import { createDownloadFlow } from "./download.ts";
import {
  cancelListing,
  createListingRuntime,
  getListingQueueDepth,
  listItemsConcurrently,
  resumeListing,
} from "./listing.ts";
import { createJobControl, processJobActionRequest } from "./job-control.ts";
import { processCancelRequest } from "./cancel.ts";
import { locateVideo, processLocateRequest } from "./locate.ts";
import { processListingRequest } from "./listing-requests.ts";
import { createPersister, jobsToPersist, type JobStore } from "./job-store.ts";
import { logger } from "../../logger.ts";

export * from "./types.ts";

/** How often paused downloads are checked for expiry. */
const PAUSED_EXPIRY_CHECK_MS = 60 * 60 * 1000;

export function createPipelineHandlers(
  deps: PipelineHandlerDependencies,
  options: {
    /** Keeps queued and paused downloads across a restart. */
    jobStore?: JobStore;
  } = {},
) {
  const downloadProcesses = new Map<string, DownloadProcessEntry>();
  const listProcesses = new Map<string, ListingProcessEntry>();
  // Jobs stopped on request. Kept apart from both process maps because they
  // have no process, and those maps are swept on staleness clocks.
  const pausedJobs = new Map<string, PausedJob>();

  const persister = options.jobStore
    ? createPersister(
      options.jobStore,
      () => jobsToPersist(downloadProcesses.values(), pausedJobs.values()),
    )
    : null;
  // While the saved queue is loading, a save would write the store before it
  // has been read and lose what the last run kept. The restore saves once
  // when it is done, with everything in it.
  // A failed load leaves saving off for the rest of the run: writing the
  // in-memory queue then would replace saved jobs nobody has read yet.
  let restoring = false;
  let restoreFailed = false;
  const onJobsChanged = () => {
    if (!restoring && !restoreFailed) persister?.schedule();
  };

  const processManager = createProcessManager(downloadProcesses, listProcesses);
  const downloadFlow = createDownloadFlow(
    deps,
    downloadProcesses,
    processManager,
    {
      // A video still being cleaned up after a cancel counts too: a new
      // request now would write the `.part` that cleanup is about to delete.
      // Read when called, after jobControl below exists.
      isPaused: (url) =>
        Array.from(pausedJobs.values()).some((job) =>
          job.kind === "download" && job.url === url
        ) || jobControl.isReserved(url),
      onJobsChanged,
    },
  );
  downloadFlow.queue.onChange(onJobsChanged);
  const listingRuntime = createListingRuntime(
    deps,
    listProcesses,
    processManager,
  );
  const jobControl = createJobControl({
    downloadProcesses,
    listProcesses,
    listingRuntime,
    pausedJobs,
    resumeDownload: downloadFlow.resumeDownload,
    resumeListing: (job: PausedJob) => resumeListing(listingRuntime, job),
    abandonListing: (id: string) => listingRuntime.abandon(id),
    safeEmit: deps.safeEmit,
    queue: downloadFlow.queue,
    onJobsChanged,
  });

  /**
   * Loads what the last run saved, **as paused**, and drops anything paused
   * for longer than PAUSED_JOB_TTL_MS with its partial files. Call once at
   * boot. The server may already be taking requests while it loads, so a
   * download accepted in that window wins over its saved copy.
   */
  async function restoreJobs(): Promise<number> {
    if (!options.jobStore) return 0;
    let restored = 0;
    restoring = true;
    let loaded = false;
    try {
      const saved = await options.jobStore.load();
      loaded = true;
      const now = Date.now();
      // Read after the load: these are the downloads asked for while it ran.
      // Bringing a saved copy back beside one would leave two jobs on one
      // file, and cancelling the paused copy would delete the live partial.
      // Paused ones count too: a download accepted and then paused before
      // the load finished is in `pausedJobs`, not `downloadProcesses`, and
      // its saved copy would be a second paused job for the same `.part`.
      const live = new Set([
        ...Array.from(downloadProcesses.values(), (entry) => entry.url),
        ...Array.from(pausedJobs.values())
          .filter((job) => job.kind === "download")
          .map((job) => job.url),
      ]);
      for (const job of saved) {
        if (pausedJobs.has(job.id)) continue;
        if (job.kind === "download" && live.has(job.url)) continue;
        pausedJobs.set(job.id, {
          ...job,
          paused: true,
          status: "pending",
          pausedAt: job.pausedAt ?? now,
        });
        downloadFlow.noteAcceptance(job.queuePosition);
        restored++;
      }
      const expired = await jobControl.expirePaused(now);
      logger.info("Restored the saved download queue as paused", {
        restored: restored - expired,
        expired,
      });
      restored -= expired;
    } catch (error) {
      // Only an unread store is at risk; once it was read, saving is safe.
      restoreFailed = !loaded;
      logger.error(
        loaded
          ? "Could not finish restoring the saved download queue"
          : "Could not read the saved download queue; not saving it this run, so the saved copy is kept",
        { error: (error as Error).message },
      );
    } finally {
      restoring = false;
    }
    onJobsChanged();
    return restored;
  }

  /** Starts the hourly expiry of old paused downloads. Returns a stop. */
  function startPausedExpiry(): () => void {
    const timer = setInterval(() => {
      void jobControl.expirePaused().catch((error: Error) => {
        logger.error("Paused-download expiry failed", {
          error: error.message,
        });
      });
    }, PAUSED_EXPIRY_CHECK_MS);
    try {
      Deno.unrefTimer(timer as unknown as number);
    } catch {
      // Best effort: the interval is cleared on shutdown either way.
    }
    return () => clearInterval(timer);
  }

  return {
    cleanupStaleProcesses,
    downloadProcesses,
    listProcesses,
    listItemsConcurrently: (
      items: Parameters<typeof listItemsConcurrently>[1],
      chunkSize: Parameters<typeof listItemsConcurrently>[2],
      isScheduledUpdate: Parameters<typeof listItemsConcurrently>[3],
    ) =>
      listItemsConcurrently(
        listingRuntime,
        items,
        chunkSize,
        isScheduledUpdate,
      ),
    processDownloadRequest: downloadFlow.processDownloadRequest,
    processSyncExtrasRequest: downloadFlow.processSyncExtrasRequest,
    processLocateRequest,
    locateVideo,
    cancelDownload: downloadFlow.cancelDownload,
    cancelListing: (url: string) => cancelListing(listingRuntime, url),
    processCancelRequest: (
      requestBody: Parameters<typeof processCancelRequest>[1],
      response: Parameters<typeof processCancelRequest>[2],
    ) =>
      processCancelRequest(
        {
          cancelDownload: downloadFlow.cancelDownload,
          cancelListing: (url: string) => cancelListing(listingRuntime, url),
        },
        requestBody,
        response,
      ),
    processJobActionRequest: (
      requestBody: Parameters<typeof processJobActionRequest>[1],
      response: Parameters<typeof processJobActionRequest>[2],
    ) => processJobActionRequest(jobControl, requestBody, response),
    resolveAndEnqueue: downloadFlow.resolveAndEnqueue,
    resumeDownload: downloadFlow.resumeDownload,
    processListingRequest: (
      requestBody: Parameters<typeof processListingRequest>[1],
      response: Parameters<typeof processListingRequest>[2],
    ) =>
      processListingRequest(
        {
          safeEmit: listingRuntime.safeEmit,
          enqueue: (items, chunkSize, isScheduledUpdate) =>
            listItemsConcurrently(
              listingRuntime,
              items,
              chunkSize,
              isScheduledUpdate,
            ),
          queueDepth: () => getListingQueueDepth(listingRuntime),
        },
        requestBody,
        response,
      ),
    getQueueSnapshot: jobControl.getQueueSnapshot,
    getListingSnapshot: jobControl.getListingSnapshot,
    pauseJob: jobControl.pauseJob,
    resumeJob: jobControl.resumeJob,
    cancelJob: jobControl.cancelJob,
    moveJob: jobControl.moveJob,
    pauseAll: jobControl.pauseAll,
    resumeAll: jobControl.resumeAll,
    restoreJobs,
    startPausedExpiry,
    /** Writes the queue now, for a clean shutdown. */
    flushJobs: () =>
      restoring || restoreFailed
        ? Promise.resolve()
        : persister?.flush() ?? Promise.resolve(),
    syncExtras: downloadFlow.syncExtras,
    getListingQueueDepth: () => getListingQueueDepth(listingRuntime),
  };
}
