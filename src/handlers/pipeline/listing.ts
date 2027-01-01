import { Op } from "sequelize";
import { nextRealPosition } from "../filing/positions.ts";
import { PlaylistMetadata, PlaylistVideoMapping } from "../../db/models.ts";
import { logger } from "../../logger.ts";
import {
  extractPlaylistId,
  isChannelUrl,
  isYouTubeApiConfigured,
  isYouTubeUrl,
  resolveChannelUploadsPlaylistId,
} from "../youtube-api.ts";
import { Semaphore } from "./semaphore.ts";
import { config } from "../../config.ts";
import { ListingProcessError, newJobId, playlistRegex } from "./types.ts";
import type {
  CancelOutcome,
  ListingItem,
  ListingProcessEntry,
  ListingResult,
  ManagedProcess,
  PausedJob,
  PipelineHandlerDependencies,
} from "./types.ts";
import { ProcessExitCodes } from "./types.ts";
import { isSiteXDotCom } from "../../utils/url.ts";
import type { ProcessStatus, ProcessStatusOptions } from "./process-manager.ts";
import { chunkPlaylistLines, type PlaylistChunk } from "./chunks.ts";
import {
  createSequencer,
  createSingleFlight,
  type Sequencer,
  type SingleFlight,
} from "./singleflight.ts";
import { createYtDlpLauncher, type YtDlpLauncher } from "./ytdlp.ts";
import { fetchPlaylistItemsChunked } from "../youtube-api.ts";
import {
  itemVideoUrl,
  processStreamingVideoInformation,
} from "./ingest-chunk.ts";
import { addPlaylist } from "./playlist-records.ts";

/**
 * Everything the listing flow needs that outlives a single call.
 *
 * This used to be closure state inside one 1,600-line factory: a semaphore,
 * a yt-dlp launcher, and the process manager's two mutators, captured by
 * twenty nested functions. It is now an explicit parameter, so every function
 * below is a plain export a test can call without building the rest of the
 * pipeline. The sort-order counter and its invalidation hook — the last
 * genuinely mutable closure state — are gone entirely; see
 * `playlist-records.ts` for where that value comes from now.
 */
export interface ListingRuntime {
  safeEmit: PipelineHandlerDependencies["safeEmit"];
  launchYtDlp: YtDlpLauncher;
  streamLines: PipelineHandlerDependencies["streamLines"];
  streamTextChunks: PipelineHandlerDependencies["streamTextChunks"];
  listProcesses: Map<string, ListingProcessEntry>;
  semaphore: Semaphore;
  /**
   * One run per URL and intent. A listing is only registered in
   * `listProcesses` after it takes a semaphore slot, so without this a queued
   * listing is invisible and the same URL can be queued repeatedly.
   */
  inFlight: SingleFlight<ListingResult>;
  /**
   * One listing per URL at a time. A request for a different monitoring mode
   * is different work, so it does not join through `inFlight`; it waits here
   * for the listing already running on that URL to finish, then runs with its
   * own mode.
   */
  perUrl: Sequencer;
  /**
   * Job ids cancelled while their run was still queued for a slot.
   *
   * A listing registers itself only after it acquires, so between a resume
   * being accepted and its run becoming findable there is no entry to look up
   * and no process to signal. This is what a cancel leaves behind for that
   * window; the run reads its own id and declines to start.
   */
  abandoned: Set<string>;
  /** Marks a job as cancelled before its run has taken a slot. */
  abandon(jobId: string): void;
  /**
   * Process keys whose runs were paused rather than cancelled.
   *
   * `pauseJob` removes the entry from `listProcesses` before it signals the
   * process, so by the time a SIGTERM'd stream drains there is no entry left
   * to read `paused` from and a zero-chunk run would be reported as failed.
   * This marker outlives the entry; the run clears it in its own `finally`
   * once it has settled.
   */
  pausedRuns: Set<string>;
  updateProcessActivity: (processKey: string, isStdout?: boolean) => void;
  setProcessStatus: (
    processKey: string,
    status: ProcessStatus,
    options?: ProcessStatusOptions,
  ) => boolean;
}

/**
 * Assembles the runtime from the pipeline's shared dependencies.
 *
 * Pure wiring — nothing here closes over mutable state, and nothing the
 * functions below do depends on this being the only runtime in the process.
 */
export function createListingRuntime(
  deps: PipelineHandlerDependencies,
  listProcesses: Map<string, ListingProcessEntry>,
  processManager: {
    updateProcessActivity: (processKey: string, isStdout?: boolean) => void;
    setProcessStatus: (
      processKey: string,
      status: ProcessStatus,
      options?: ProcessStatusOptions,
    ) => boolean;
  },
): ListingRuntime {
  const {
    safeEmit,
    buildSiteArgs,
    spawnPythonProcess,
    streamTextChunks,
    streamLines,
  } = deps;

  const abandoned = new Set<string>();
  const pausedRuns = new Set<string>();

  return {
    abandoned,
    abandon(jobId: string) {
      abandoned.add(jobId);
    },
    pausedRuns,
    safeEmit,
    launchYtDlp: createYtDlpLauncher({ buildSiteArgs, spawnPythonProcess }),
    streamLines,
    streamTextChunks,
    listProcesses,
    semaphore: new Semaphore(config.queue.maxListings, "ListingSemaphore"),
    inFlight: createSingleFlight<ListingResult>(),
    perUrl: createSequencer(),
    updateProcessActivity: processManager.updateProcessActivity,
    setProcessStatus: processManager.setProcessStatus,
  };
}

/**
 * True listing backlog: items holding a slot, those parked in the queue, and
 * those waiting for an earlier listing of the same URL to finish.
 */
export function getListingQueueDepth(rt: ListingRuntime): number {
  return rt.listProcesses.size + rt.semaphore.pendingCount +
    rt.perUrl.waiting;
}

/**
 * Stops a running playlist listing.
 *
 * Only a listing that holds a semaphore slot is in `listProcesses`, so a
 * queued one reports "not-found" — there is nothing of it to stop yet, and
 * the caller waiting for the result will be told so rather than being left to
 * infer it. Killing the process is enough for the joiners already waiting on
 * `inFlight`: the exit is a SIGTERM they read as a deliberate termination.
 *
 * Whatever the listing had already written stays written. Chunks are
 * persisted as they arrive precisely so a killed run leaves a partial index
 * rather than none; the next listing of the same playlist tops it up.
 */
export function cancelListing(
  rt: ListingRuntime,
  playlistUrl: string,
): CancelOutcome {
  let outcome: CancelOutcome = "not-found";
  for (const entry of rt.listProcesses.values()) {
    if (entry.url !== playlistUrl || !entry.spawnedProcess) {
      continue;
    }
    try {
      entry.spawnedProcess.kill("SIGTERM");
      outcome = "killed";
    } catch (error) {
      logger.warn("Could not kill a cancelled listing process", {
        url: playlistUrl,
        error: (error as Error).message,
      });
    }
  }

  if (outcome === "killed") {
    logger.info("Cancelled a listing; its partial index is kept", {
      url: playlistUrl,
    });
  }

  return outcome;
}

/**
 * Drives every item through the semaphore concurrently and logs the outcomes.
 */
export async function listItemsConcurrently(
  rt: ListingRuntime,
  items: ListingItem[],
  chunkSize: number,
  isScheduledUpdate: boolean,
): Promise<ListingResult[]> {
  logger.trace(
    `Listing ${items.length} items concurrently (chunk size: ${chunkSize})`,
  );

  if (items.length === 0) {
    logger.trace("No items to list");
    return [];
  }

  rt.semaphore.setMaxConcurrent(config.queue.maxListings);

  const listingResults = await Promise.all(
    items.map((item) => listOnce(rt, item, chunkSize, isScheduledUpdate)),
  );

  try {
    listingResults.forEach((result) => {
      if (result.status === "completed") {
        logger.info(
          `Listed ${result.title || result.playlistTitle} successfully`,
        );
      } else if (result.status === "paused") {
        // Neither a success nor a failure: it is waiting for a resume.
        logger.info(`Paused listing ${result.title}; partial index kept`);
      } else {
        logger.error(
          `Failed to list ${result.title}: ${JSON.stringify(result)}`,
        );
      }
    });
  } catch (error) {
    logger.error("Failed to log listing results", {
      error: (error as Error).message,
      stack: (error as Error).stack,
    });
  }

  return listingResults;
}

/**
 * What counts as "the same listing" for the purpose of joining one.
 *
 * The URL alone is not enough: `/index <url> Start` and a bare submission of
 * the same URL ask for different things, and collapsing them would hand the
 * second caller a result computed under the first one's watch mode. Requests
 * that agree on all three fields are genuinely the same request, which is the
 * case that was being queued twice.
 *
 * Requests that share the URL but not the mode do not join. They run one
 * after the other instead; see `listOnce`.
 */
function listingKey(item: ListingItem, isScheduledUpdate: boolean): string {
  return JSON.stringify([
    item.url,
    item.currentMonitoringType,
    item.isScheduledUpdate === true || isScheduledUpdate,
  ]);
}

/**
 * Starts a listing, joins the one already running or queued for it, or queues
 * one behind it.
 *
 * Same URL and same mode: joins, so the repeat does no work of its own (the
 * owner's "if it's added with the identical listing type, skip it"). Same URL,
 * different mode: waits for the listing ahead of it to finish with the mode
 * it arrived with, then runs as a second listing that applies the new mode.
 * Before this the second one started straight away, beside the first.
 */
function listOnce(
  rt: ListingRuntime,
  item: ListingItem,
  chunkSize: number,
  isScheduledUpdate: boolean,
): Promise<ListingResult> {
  const key = listingKey(item, isScheduledUpdate);

  if (rt.inFlight.has(key)) {
    logger.info("Listing already under way for this URL, joining it", {
      url: item.url,
      monitoringType: item.currentMonitoringType,
    });
  } else if (rt.perUrl.busy(item.url)) {
    logger.info(
      "Another listing of this URL is under way, queuing this one after it",
      { url: item.url, monitoringType: item.currentMonitoringType },
    );
  }

  return rt.inFlight.run(
    key,
    () =>
      rt.perUrl.run(
        item.url,
        () => listWithSemaphore(rt, item, chunkSize, isScheduledUpdate, key),
      ),
  );
}

/**
 * Re-runs a paused listing from the top, under the id it was paused as.
 *
 * From the top, not from where it stopped: rows already written are on
 * record, and re-listing a playlist that is already indexed is a cheap no-op
 * rather than a second pass worth resuming halfway.
 */
export function resumeListing(
  rt: ListingRuntime,
  job: PausedJob,
): Promise<ListingResult[]> {
  const item = job.item as ListingItem;
  // Handed back rather than swallowed. A listing registers itself only after
  // it takes a semaphore slot, so until this settles the job exists only to
  // whoever is waiting on it, and a caller that has to be able to find it in
  // that window needs to know when the window closes.
  return listItemsConcurrently(
    rt,
    [{
      ...item,
      jobId: job.id,
      isResumed: true,
      isScheduledUpdate: job.isScheduledUpdate,
    }],
    job.chunkSize ?? config.chunkSize,
    job.isScheduledUpdate === true,
  );
}

async function listWithSemaphore(
  rt: ListingRuntime,
  item: ListingItem,
  chunkSize: number,
  isScheduledUpdate: boolean,
  flightKey: string,
): Promise<ListingResult> {
  logger.trace(`Starting listing with semaphore: ${JSON.stringify(item)}`);

  await rt.semaphore.acquire();

  // The key this run registered under, kept outside the try so the pause
  // marker is cleared even if the run throws before `entryKey` is assigned.
  let runKey: string | undefined;

  try {
    const { url: videoUrl, type: itemType, currentMonitoringType } = item;

    // A cancel that arrived while this run was queued for a slot. Checked
    // after the wait rather than before it because the wait is the whole
    // window: there is no entry to look up and no process to signal until one
    // exists, so without this the cancel is taken and then the listing starts
    // anyway the moment a slot frees. The id is consumed — one cancel, one
    // decline — so it cannot strand a later run under the same id.
    if (item.jobId !== undefined && rt.abandoned.has(item.jobId)) {
      rt.abandoned.delete(item.jobId);
      logger.info("A listing was cancelled before it took a slot", {
        id: item.jobId,
        url: videoUrl,
      });
      return { url: videoUrl, status: "cancelled" };
    }
    const now = Date.now();
    const resolvedIsScheduledUpdate = item.isScheduledUpdate === true ||
      isScheduledUpdate;
    const listEntry: ListingProcessEntry = {
      id: item.jobId ?? newJobId(),
      url: videoUrl,
      // Empty until the run resolves the playlist's own title, which is the
      // first thing it learns from the database.
      title: "",
      type: itemType,
      monitoringType: currentMonitoringType,
      item,
      chunkSize,
      isScheduledUpdate: resolvedIsScheduledUpdate,
      flightKey,
      // Where it stands in line is its registration time: a listing only
      // registers once it holds a slot, so this is an ordering key rather
      // than a position anybody waits on, and equal times keep arrival order.
      queuePosition: now,
      progress: null,
      itemsIndexed: 0,
      paused: false,
      startedAt: now,
      spawnType: "list",
      lastActivity: now,
      lastStdoutActivity: now,
      spawnTimeStamp: now,
      status: "pending",
    };

    const entryKey = `pending_${videoUrl}_${Date.now()}`;
    runKey = entryKey;
    rt.listProcesses.set(entryKey, listEntry);

    const result = await executeListing(
      rt,
      item,
      entryKey,
      chunkSize,
      resolvedIsScheduledUpdate,
    );

    listEntry.spawnedProcess = null;

    logger.trace("Listing completed", {
      result: JSON.stringify(result),
      listEntry: JSON.stringify(listEntry),
    });

    if (rt.listProcesses.has(entryKey)) {
      rt.listProcesses.delete(entryKey);
    }

    return result;
  } finally {
    // Cleared once the run has settled: until then the marker is what a
    // zero-chunk termination reads to report "paused" rather than "failed".
    if (runKey !== undefined) {
      rt.pausedRuns.delete(runKey);
    }
    rt.semaphore.release();
  }
}

export async function executeListing(
  rt: ListingRuntime,
  item: ListingItem,
  processKey: string,
  chunkSize: number,
  isScheduledUpdate: boolean = false,
): Promise<ListingResult> {
  const resolvedIsScheduledUpdate = isScheduledUpdate ||
    item.isScheduledUpdate === true;
  // Per-playlist progress: on for interactive listings, and for scheduled
  // ones that explicitly opt in (batch re-index). Chunk-level emits stay
  // gated on isScheduledUpdate alone so a batch stays per-playlist only.
  const shouldEmitProgress = !resolvedIsScheduledUpdate ||
    item.emitProgress === true;
  logger.debug(`isScheduledUpdate: ${resolvedIsScheduledUpdate}`, {
    item: JSON.stringify(item),
    isScheduledUpdate,
  });
  const { url: videoUrl, currentMonitoringType } = item;
  let itemType = item.type;

  try {
    if (shouldEmitProgress) {
      rt.safeEmit("listing-started", {
        url: videoUrl,
        type: itemType,
        status: "started",
      });
    }

    const isPlaylist = playlistRegex.test(videoUrl) ||
      itemType === "playlist";
    itemType = isPlaylist && !isSiteXDotCom(videoUrl) ? "playlist" : "unlisted";

    let playlistTitle = "";
    let seekPlaylistListTo = 0;

    if (itemType === "playlist") {
      const existingPlaylist = await PlaylistMetadata.findOne({
        where: { playlistUrl: videoUrl },
      });
      if (existingPlaylist) {
        logger.debug("Playlist already exists in database", {
          url: videoUrl,
        });
        if (
          existingPlaylist.monitoringType ===
            currentMonitoringType && !resolvedIsScheduledUpdate
        ) {
          return handleEmptyResponse(rt, videoUrl);
        } else if (
          existingPlaylist.monitoringType !==
            currentMonitoringType
        ) {
          logger.debug("Playlist monitoring has changed", { url: videoUrl });
          await existingPlaylist.update({
            monitoringType: ["Refresh", "Full"].includes(currentMonitoringType)
              ? "N/A"
              : currentMonitoringType,
            lastUpdatedByScheduler: resolvedIsScheduledUpdate ||
                ["Refresh", "Full"].includes(currentMonitoringType)
              ? new Date()
              : existingPlaylist.lastUpdatedByScheduler,
          });
          logger.debug("Playlist monitoring type updated", { url: videoUrl });
        } else if (resolvedIsScheduledUpdate) {
          await existingPlaylist.update({
            monitoringType: currentMonitoringType === "Full"
              ? "N/A"
              : existingPlaylist.monitoringType,
            lastUpdatedByScheduler: new Date(),
          });
        }
        playlistTitle = existingPlaylist.title;
        seekPlaylistListTo = existingPlaylist.sortOrder;
      } else {
        logger.debug("Playlist not found in database, adding to database", {
          url: videoUrl,
        });
        const newPlaylist = await addPlaylist(
          rt,
          videoUrl,
          ["Refresh", "Full"].includes(currentMonitoringType)
            ? "N/A"
            : currentMonitoringType,
          // So the title probe is tracked against this listing's entry rather
          // than running untracked, which is how a wedged one stayed
          // invisible to the cleanup job.
          processKey,
        );
        if (newPlaylist === null) {
          return {
            url: videoUrl,
            title: "Playlist",
            status: isRunPaused(rt, processKey) ? "paused" : "cancelled",
          };
        }
        playlistTitle = newPlaylist.title;
        seekPlaylistListTo = newPlaylist.sortOrder;
      }

      // The drawer shows a listing by name, and the entry is registered
      // before anything knows what the playlist is called.
      const titled = rt.listProcesses.get(processKey);
      if (titled) {
        titled.title = playlistTitle;
      }

      return await handlePlaylistStreaming(rt, {
        videoUrl,
        chunkSize,
        isScheduledUpdate: resolvedIsScheduledUpdate,
        shouldEmitProgress,
        playlistTitle,
        seekPlaylistListTo,
        processKey,
        monitoringType: currentMonitoringType,
        isResumed: item.isResumed === true,
      });
    }

    return await handleSingleVideoStreaming(rt, {
      videoUrl,
      itemType,
      isScheduledUpdate: resolvedIsScheduledUpdate,
      processKey,
    });
  } catch (error) {
    return handleListingError(rt, error as Error, videoUrl, itemType);
  }
}

/**
 * Where chunks come from, and what this source's failures mean.
 *
 * The two listing paths — yt-dlp's line stream and the YouTube Data API —
 * were line-for-line duplicates of one algorithm apart from these four
 * things. They are now the only things each path states.
 */
interface PlaylistChunkSource {
  chunks: AsyncIterable<PlaylistChunk>;
  /** Stops production when the consumer breaks out early. */
  stop?(): void;
  /** What an entirely empty run means here. May throw, and is caught. */
  onEmpty(): ListingResult;
  /**
   * What a failure means here. Returning `null` says the run finished rather
   * than failed, and the driver completes normally — which is how a listing
   * this code deliberately killed reports the items it did ingest. Throwing
   * propagates, which is how the API path asks its caller to fall back.
   */
  onError(error: Error): ListingResult | null;
  /** Per-chunk hook for source-specific progress logging. */
  onChunkDone?(processedChunks: number): void;
}

/**
 * Common to both paths: a re-index starts from an empty mapping table.
 *
 * Except when the run is a resume. A `Full` or `Refresh` empties the table
 * because it is about to rebuild all of it — but a resumed run is replacing one
 * that was part way through, and the rows still there are that run's work. The
 * pause held on to them precisely so they would survive; deleting them here
 * throws the partial index away and rebuilds from zero, so a replacement that
 * then fails leaves less behind than the pause had.
 */
export async function clearMappingsForReindex(
  videoUrl: string,
  monitoringType: string,
  isResumed: boolean,
) {
  if (monitoringType !== "Full" && monitoringType !== "Refresh") return;
  if (isResumed) {
    logger.info("Resumed re-index; keeping the mappings already written", {
      url: videoUrl,
      monitoringType,
    });
    return;
  }

  // Real positions only. A negative one is a video the filing job put here,
  // and a re-index builds the playlist from the source, which knows nothing
  // about it; clearing it would silently un-file the video.
  const deletedCount = await PlaylistVideoMapping.destroy({
    where: { playlistUrl: videoUrl, positionInPlaylist: { [Op.gte]: 0 } },
  });
  logger.info(
    `Cleared ${deletedCount} existing mapping(s) before ${monitoringType} re-index`,
    { url: videoUrl },
  );
}

/**
 * Drives one playlist listing to completion, whatever produced the chunks.
 *
 * Everything here was written twice: ingest the chunk, count it, refresh the
 * process's liveness clock, emit a progress frame, and stop early once two
 * consecutive chunks turn out to be entirely items already on record. The
 * two copies had drifted — one compared the duplicate count against the
 * configured chunk size and the other against the chunk actually received,
 * which differ on a final partial chunk.
 *
 * Early exit applies to `Start` only when two chunks contain exact-position
 * rows and no moves. A uniform shift in one chunk is not enough evidence of a
 * pure prepend: a deletion or reorder can still appear below that chunk, so
 * any observed move makes the driver walk the complete listing.
 */
export async function consumePlaylistChunks(
  rt: ListingRuntime,
  source: PlaylistChunkSource,
  item: {
    videoUrl: string;
    isScheduledUpdate: boolean;
    shouldEmitProgress: boolean;
    playlistTitle: string;
    seekPlaylistListTo: number;
    processKey: string;
    monitoringType: string;
    /**
     * Set by `handlePlaylistStreaming` for `End` tail walks. When the tail
     * window contains moved rows, per-chunk updates alone cannot repair the
     * head the window never visited, so the flag asks the caller to restart
     * the walk from position 1. The YouTube-API path (already a full scan)
     * never sets it.
     */
    reportTailMove?: { triggered: boolean };
  },
): Promise<ListingResult> {
  const {
    videoUrl,
    isScheduledUpdate,
    shouldEmitProgress,
    playlistTitle,
    seekPlaylistListTo,
    processKey,
    monitoringType,
  } = item;

  let processedChunks = 0;
  let consecutiveDuplicateChunks = 0;
  let changedInRun = false;
  // A mapping represents one occurrence, not merely one video URL. Keep its
  // consumption state for the entire listing so a duplicate in a later chunk
  // cannot steal and move an occurrence already observed in an earlier one.
  const consumedMappings = new Set<string>();

  try {
    for await (const chunk of source.chunks) {
      const result = await processStreamingVideoInformation(
        chunk.items,
        videoUrl,
        chunk.startIndex,
        isScheduledUpdate,
        monitoringType,
        consumedMappings,
      );

      processedChunks++;
      // A real count of rows this run wrote, not chunks times the chunk size:
      // the final chunk of a playlist is nearly always a partial one, and an
      // estimate would over-report every listing by the size of one chunk.
      const listingEntry = rt.listProcesses.get(processKey);
      if (listingEntry) {
        listingEntry.itemsIndexed = (listingEntry.itemsIndexed ?? 0) +
          chunk.items.length;
      }
      rt.updateProcessActivity(processKey, true);

      if (!isScheduledUpdate) {
        rt.safeEmit("listing-playlist-chunk-complete", {
          url: videoUrl,
          type: "playlist-chunk",
          status: "chunk-completed",
          processedChunks,
          playlistTitle,
          seekPlaylistListTo,
          seekPlaylistUrl: videoUrl,
        });
      }

      source.onChunkDone?.(processedChunks);

      const fullyKnown = result.alreadyExistedCount === chunk.items.length;

      // "Start" walks a playlist from the top looking for what is new.
      if (monitoringType === "Start") {
        // Once this run observes a new occurrence or a moved row, unchanged
        // chunks cannot prove the unseen tail is unchanged. Walk to the end.
        changedInRun ||= !fullyKnown || result.moves.length > 0;
        if (!changedInRun && fullyKnown) {
          consecutiveDuplicateChunks++;
          if (consecutiveDuplicateChunks >= 2) {
            logger.info(
              "Two consecutive chunks were entirely known items; stopping early",
              { url: videoUrl, processedChunks },
            );
            source.stop?.();
            break;
          }
        } else {
          consecutiveDuplicateChunks = 0;
        }
      } else if (
        monitoringType === "End" &&
        item.reportTailMove &&
        result.moves.length > 0
      ) {
        item.reportTailMove.triggered = true;
      }
    }

    if (processedChunks === 0) {
      return source.onEmpty();
    }
  } catch (error) {
    const handled = source.onError(error as Error);
    if (handled) return handled;
  }

  // Reached whether the run ended naturally or was stopped early: in both
  // cases the process is done and the cleanup job should be able to reap it.
  // The early-stop path used to leave the entry at "running" until the idle
  // timeout noticed.
  rt.setProcessStatus(processKey, "completed");

  return completePlaylistListing(
    rt,
    videoUrl,
    processedChunks,
    playlistTitle,
    seekPlaylistListTo,
    shouldEmitProgress,
  );
}

/**
 * Where a "Start" listing resumes from.
 *
 * "End" walks the tail, so it rewinds one chunk from the last position on
 * record rather than starting at the top. Every other mode starts at 1.
 */
export async function resolveStartIndex(
  videoUrl: string,
  chunkSize: number,
  monitoringType: string,
): Promise<number> {
  if (monitoringType !== "End") return 1;

  const lastVideo = await PlaylistVideoMapping.findOne({
    where: { playlistUrl: videoUrl },
    order: [["positionInPlaylist", "DESC"]],
    attributes: ["positionInPlaylist"],
  });

  const maxPosition = lastVideo
    ? lastVideo.getDataValue("positionInPlaylist")
    : 0;
  return maxPosition > 0 ? Math.max(1, maxPosition - chunkSize + 1) : 1;
}

/**
 * Errors that mean "we stopped this ourselves", not "this listing failed".
 *
 * Reads the exit code off the typed error rather than matching the message:
 * the producer appends `: <reason>` whenever yt-dlp wrote to stderr, so a
 * SIGTERM-with-stderr used to slip past a string comparison and surface to
 * the user as a listing failure.
 */
function isDeliberateTermination(error: Error): boolean {
  return error instanceof ListingProcessError &&
    error.isDeliberateTermination;
}

/**
 * Whether the run behind `processKey` was paused rather than cancelled.
 *
 * `pauseJob` removes the entry from `listProcesses` before it signals the
 * process, so a SIGTERM'd stream that yields no chunks has no entry left to
 * read `paused` from. The run-scoped marker is what lets it report "paused"
 * instead of "failed"; it is cleared once the run settles.
 */
function isRunPaused(rt: ListingRuntime, processKey: string): boolean {
  return rt.pausedRuns.has(processKey) ||
    rt.listProcesses.get(processKey)?.paused === true;
}

export async function handlePlaylistStreaming(
  rt: ListingRuntime,
  item: {
    videoUrl: string;
    chunkSize: number;
    isScheduledUpdate: boolean;
    shouldEmitProgress: boolean;
    playlistTitle: string;
    seekPlaylistListTo: number;
    processKey: string;
    monitoringType: string;
    isResumed?: boolean;
  },
): Promise<ListingResult> {
  const { videoUrl, chunkSize, processKey, monitoringType } = item;

  logger.info("Starting streaming listing for playlist", { url: videoUrl });

  // If YouTube API is configured and this is a YouTube URL, always use the API
  if (isYouTubeApiConfigured() && isYouTubeUrl(videoUrl)) {
    // Try extracting playlist ID directly, or resolve channel URL to uploads playlist
    let playlistId = extractPlaylistId(videoUrl);
    if (!playlistId && isChannelUrl(videoUrl)) {
      playlistId = await resolveChannelUploadsPlaylistId(videoUrl);
    }
    if (playlistId) {
      try {
        logger.info(
          "Routing to YouTube API path",
          { url: videoUrl, playlistId },
        );
        return await handlePlaylistViaApi(rt, { ...item, playlistId });
      } catch (apiError) {
        logger.warn(
          "YouTube API failed, falling back to yt-dlp",
          { url: videoUrl, error: (apiError as Error).message },
        );
      }
    }
  }

  await clearMappingsForReindex(
    videoUrl,
    monitoringType,
    item.isResumed === true,
  );
  const startIndex = await resolveStartIndex(
    videoUrl,
    chunkSize,
    monitoringType,
  );

  const streamProcessor = streamPlayListItems(
    rt,
    videoUrl,
    processKey,
    startIndex,
  );

  // The tail window of an `End` walk never visits the head, so moved rows
  // in it mean positions above the window shifted too (head deletions,
  // middle inserts, reorders). The window's own rows are already fixed by
  // per-chunk updates; the restart below repairs the unvisited head with the
  // same move logic, one pass, no clearing. Pure appends never set the flag
  // and stay on the cheap path.
  const reportTailMove = { triggered: false };

  const tailResult = await consumePlaylistChunks(
    rt,
    {
      chunks: chunkPlaylistLines(
        streamProcessor.iterator,
        chunkSize,
        startIndex,
      ),
      stop: () => streamProcessor.process.kill("SIGTERM"),
      onEmpty: () => {
        if (isRunPaused(rt, processKey)) {
          return {
            url: videoUrl,
            title: item.playlistTitle || "Playlist",
            status: "paused",
          };
        }
        // A tail walk that starts past the top and finds nothing is not an
        // empty playlist — the positions it was told about are gone.
        if (monitoringType === "End" && startIndex > 1) {
          throw new Error(
            "End mode index returned empty due to likely deletions.",
          );
        }
        return handleEmptyResponse(rt, videoUrl);
      },
      onError: (error) =>
        isDeliberateTermination(error)
          ? null
          : handleListingError(rt, error, videoUrl, "playlist"),
    },
    monitoringType === "End" && startIndex > 1
      ? { ...item, reportTailMove }
      : item,
  );

  if (monitoringType === "End" && reportTailMove.triggered) {
    logger.info(
      "End tail window showed moved positions; restarting walk from the top",
      { url: videoUrl },
    );
    const fullStream = streamPlayListItems(rt, videoUrl, processKey, 1);
    return await consumePlaylistChunks(rt, {
      chunks: chunkPlaylistLines(fullStream.iterator, chunkSize, 1),
      stop: () => fullStream.process.kill("SIGTERM"),
      onEmpty: () => {
        if (isRunPaused(rt, processKey)) {
          return {
            url: videoUrl,
            title: item.playlistTitle || "Playlist",
            status: "paused",
          };
        }
        return handleEmptyResponse(rt, videoUrl);
      },
      onError: (error) =>
        isDeliberateTermination(error)
          ? null
          : handleListingError(rt, error, videoUrl, "playlist"),
    }, item);
  }

  return tailResult;
}

async function handlePlaylistViaApi(
  rt: ListingRuntime,
  item: {
    videoUrl: string;
    chunkSize: number;
    isScheduledUpdate: boolean;
    shouldEmitProgress: boolean;
    playlistTitle: string;
    seekPlaylistListTo: number;
    processKey: string;
    monitoringType: string;
    playlistId: string;
    isResumed?: boolean;
  },
): Promise<ListingResult> {
  const { videoUrl, chunkSize, processKey, monitoringType, playlistId } = item;

  logger.info("Starting YouTube API listing for playlist", {
    url: videoUrl,
    playlistId,
  });

  await clearMappingsForReindex(
    videoUrl,
    monitoringType,
    item.isResumed === true,
  );

  // Tell the cleanup job this key is live work, not a stalled entry. The
  // yt-dlp path gets this from spawning; there is no process here to do it.
  rt.setProcessStatus(processKey, "running", { stdout: true });

  let totalExpected = 0;

  async function* apiChunks(): AsyncGenerator<PlaylistChunk> {
    for await (
      const page of fetchPlaylistItemsChunked(playlistId, chunkSize)
    ) {
      totalExpected = page.totalExpected;
      yield { items: page.items, startIndex: page.chunkStartIndex };
    }
  }

  return await consumePlaylistChunks(rt, {
    chunks: apiChunks(),
    onEmpty: () => handleEmptyResponse(rt, videoUrl),
    onError: (error) => {
      logger.error("YouTube API listing failed", {
        url: videoUrl,
        playlistId,
        error: error.message,
        stack: error.stack,
      });
      rt.setProcessStatus(processKey, "failed");
      // Rethrown rather than reported: the caller uses this to decide
      // whether to fall back to yt-dlp.
      throw error;
    },
    onChunkDone: (processedChunks) => {
      if (processedChunks % 10 === 0) {
        logger.info("YouTube API processing progress", {
          url: videoUrl,
          processedChunks,
          totalExpected,
        });
      }
    },
  }, item);
}

async function handleSingleVideoStreaming(
  rt: ListingRuntime,
  item: {
    videoUrl: string;
    itemType: string;
    isScheduledUpdate: boolean;
    processKey: string;
  },
): Promise<ListingResult> {
  const { videoUrl, itemType, isScheduledUpdate, processKey } = item;
  const playlistUrl = "None";

  if (itemType === "undownloaded") {
    return {
      url: videoUrl,
      title: "Video",
      status: "unchanged",
      processedChunks: 0,
    };
  }

  try {
    const streamProcessor = streamPlayListItems(rt, videoUrl, processKey);
    const chunkItems: string[] = [];

    for await (const line of streamProcessor.iterator) {
      chunkItems.push(line);
    }

    if (chunkItems.length === 0) {
      if (isRunPaused(rt, processKey)) {
        return {
          url: videoUrl,
          title: "Video",
          status: "paused",
        };
      }
      return handleEmptyResponse(rt, videoUrl);
    }

    // Keyed by the first entry, under the key ingest writes, so a link listed
    // again lands where it was: one video on its own row, or a multi-video
    // post on the run of rows that starts at its first video.
    const existingMapping = await PlaylistVideoMapping.findOne({
      where: {
        videoUrl: itemVideoUrl(JSON.parse(chunkItems[0])),
        playlistUrl,
      },
    });

    let newStartIndex: number;
    if (existingMapping) {
      newStartIndex = existingMapping.getDataValue(
        "positionInPlaylist",
      ) as number;
    } else {
      const lastVideo = await PlaylistVideoMapping.findOne({
        where: { playlistUrl },
        order: [["positionInPlaylist", "DESC"]],
        attributes: ["positionInPlaylist"],
        limit: 1,
      });
      // Not `last + 1`: a playlist holding only filed videos has a negative
      // last position, and a real entry must not land in the job's range.
      newStartIndex = nextRealPosition(
        lastVideo?.getDataValue("positionInPlaylist"),
      );
    }

    const result = await processStreamingVideoInformation(
      chunkItems,
      playlistUrl,
      newStartIndex,
      isScheduledUpdate,
    );

    if (result.count === 1) {
      rt.safeEmit("listing-single-item-complete", {
        url: videoUrl,
        type: itemType,
        title: result.title,
        status: "completed",
        processedChunks: 1,
        seekSubListTo: newStartIndex,
        alreadyExisted: result.alreadyExistedCount > 0,
        duplicateScope: result.alreadyExistedCount > 0 ? "none" : undefined,
      });
      return {
        url: videoUrl,
        title: result.title,
        status: "completed",
        processedChunks: 1,
      };
    }

    return {
      url: videoUrl,
      title: result.title,
      status: "completed",
      processedChunks: result.count,
    };
  } catch (error) {
    if (
      isDeliberateTermination(error as Error) ||
      isRunPaused(rt, processKey)
    ) {
      return {
        url: videoUrl,
        title: "Video",
        status: "paused",
      };
    }
    return handleListingError(rt, error as Error, videoUrl, itemType);
  }
}

/**
 * Spawns the yt-dlp listing subprocess and wraps its stdout as a line
 * iterator that classifies the exit.
 *
 * Fatal if the process entry is gone by the time the child is up: the
 * subprocess is running and nothing would ever reap it.
 */
export function streamPlayListItems(
  rt: ListingRuntime,
  videoUrl: string,
  processKey: string,
  startIndex: number = 1,
): { process: ManagedProcess; iterator: AsyncGenerator<string> } {
  logger.trace("Starting streaming fetch for items", {
    url: videoUrl,
    processKey,
    startIndex,
  });

  const { process: listProcess } = rt.launchYtDlp({
    url: videoUrl,
    flags: [
      "--playlist-start",
      startIndex.toString(),
      "--dump-json",
      "--no-download",
    ],
    reason: `Starting streaming listing for ${videoUrl}`,
  });

  if (
    !rt.setProcessStatus(processKey, "running", {
      spawnedProcess: listProcess,
    })
  ) {
    throw new Error(`Process entry not found: ${processKey}`);
  }

  // Retain the last yt-dlp diagnostic so a failure can report *why* rather
  // than only an exit code ("No video could be found in this tweet" is far
  // more actionable than "Process exited with code 1").
  let lastStderr = "";
  const stderrDrained = (async () => {
    for await (const data of rt.streamTextChunks(listProcess.stderr)) {
      logger.error("List process error", {
        error: data,
        pid: listProcess.pid,
      });
      const trimmed = data.trim();
      if (trimmed) {
        lastStderr = trimmed;
      }
      rt.updateProcessActivity(processKey);
    }
  })().catch(() => {
    // Draining stderr is best-effort; never let it mask the real failure.
  });

  /** Last stderr line, normalised for use in an error message. */
  function stderrReason(): string {
    const line = lastStderr
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? "";
    return line.replace(/^ERROR:\s*/i, "").slice(0, 300);
  }

  async function* lineIterator() {
    let linesYielded = 0;
    try {
      for await (const line of rt.streamLines(listProcess.stdout)) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          rt.updateProcessActivity(processKey, true);
          linesYielded++;
          yield trimmed;
        }
      }

      const exitCode = listProcess.killed
        ? null
        : (await listProcess.status).code;
      const isAllowedError = exitCode === ProcessExitCodes.PARTIAL_ERROR &&
        linesYielded > 0;

      if (
        !listProcess.killed && exitCode !== ProcessExitCodes.SUCCESS &&
        !isAllowedError
      ) {
        rt.setProcessStatus(processKey, "failed");
        // The exit code travels as a field; the message keeps its original
        // shape and appends the reason when yt-dlp gave one.
        await stderrDrained;
        throw new ListingProcessError(exitCode, stderrReason());
      } else {
        rt.setProcessStatus(processKey, "completed");
      }
    } catch (error) {
      rt.setProcessStatus(processKey, "errored");
      if (!listProcess.killed) {
        listProcess.kill();
      }
      throw error;
    }
  }

  return {
    process: listProcess,
    iterator: lineIterator(),
  };
}

function handleEmptyResponse(rt: ListingRuntime, videoUrl: string) {
  rt.safeEmit("listing-error", {
    url: videoUrl,
    error: "No items found",
  });

  return {
    url: videoUrl,
    title: "Video",
    status: "failed",
    error: "No items found",
  };
}

function handleListingError(
  rt: ListingRuntime,
  error: Error,
  videoUrl: string,
  itemType: string,
) {
  logger.error("Listing failed", {
    url: videoUrl,
    error: error.message,
    stack: error.stack,
  });
  rt.safeEmit("listing-error", {
    url: videoUrl,
    error: error.message,
  });
  return {
    url: videoUrl,
    title: itemType === "playlist" ? "Playlist" : "Video",
    status: "failed",
    error: error.message,
  };
}

/**
 * `seekPlaylistListTo` is the playlist's sortOrder, which only stands for a
 * page position while Channels and Playlists are one list. They are two, and
 * the auto channels sit at -1, so the key goes out as well and a client opens
 * the playlist directly.
 */
export function completePlaylistListing(
  rt: ListingRuntime,
  videoUrl: string,
  processedChunks: number,
  playlistTitle: string,
  seekPlaylistListTo: number,
  shouldEmitProgress: boolean,
) {
  logger.info("Playlist listing completed", {
    url: videoUrl,
    processedChunks,
    playlistTitle,
    seekPlaylistListTo,
  });

  if (shouldEmitProgress) {
    rt.safeEmit("listing-playlist-complete", {
      url: videoUrl,
      type: "playlist",
      status: "completed",
      processedChunks,
      playlistTitle,
      seekPlaylistListTo,
      seekPlaylistUrl: videoUrl,
    });
  }

  return {
    url: videoUrl,
    type: "Playlist",
    status: "completed",
    processedChunks,
    playlistTitle,
    seekPlaylistListTo,
    seekPlaylistUrl: videoUrl,
  };
}
