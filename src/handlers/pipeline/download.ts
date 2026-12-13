import he from "he";
import { config } from "../../config.ts";
import { PlaylistMetadata, VideoMetadata } from "../../db/models.ts";
import { logger } from "../../logger.ts";
import type { HttpResponseLike } from "../../transport/http.ts";
import { exists, mkdir, readdir } from "../../utils/fs.ts";
import {
  basename,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "../../utils/path.ts";
import { readChapters } from "./chapters.ts";
import { DownloadQueue } from "./download-queue.ts";
import { resolveVideoPlaylist } from "./download-location.ts";
import type {
  CancelOutcome,
  DiscoveredMetadata,
  DownloadCompletionUpdates,
  DownloadItem,
  DownloadProcessEntry,
  DownloadRequestBody,
  DownloadResult,
  FileSyncStatus,
  HttpError,
  PausedJob,
  PipelineHandlerDependencies,
  QueuedDownloadItem,
  SyncExtrasResult,
  VideoEntryRecord,
} from "./types.ts";
import {
  classifyStderrReason,
  configuredExtras,
  downloadOptions,
  ExtraKind,
  extrasOnlyOptions,
  newJobId,
  parseOfferedExtras,
  parseProgressLine,
  ProcessExitCodes,
} from "./types.ts";
import { json } from "../../utils/http.ts";
import type { ProcessStatus, ProcessStatusOptions } from "./process-manager.ts";
import { createYtDlpLauncher } from "./ytdlp.ts";
import { splitXVideoIndex } from "../../utils/url.ts";

/**
 * What to hand yt-dlp to fetch exactly the video a stored URL names.
 *
 * One video of a multi-video X post is stored as `<post>/video/<n>`; yt-dlp
 * gets the post and picks the video with `--playlist-items` (see
 * `splitXVideoIndex` for why not yt-dlp's own `/video/<n>`). A post with one
 * video ignores the flag. Only downloads do this: a listing has to see the
 * whole post, or a single-video post shared as `/video/1` would be stored
 * under the bare post and no longer match the link it was listed from.
 */
function downloadTarget(videoUrl: string): { url: string; flags: string[] } {
  const selection = splitXVideoIndex(videoUrl);
  return selection
    ? {
      url: selection.url,
      flags: ["--playlist-items", String(selection.index)],
    }
    : { url: videoUrl, flags: [] };
}

/** How many stderr lines to keep as evidence of a partial run. */
const STDERR_TAIL_LINES = 20;

/** How much of that tail is worth storing. */
const STDERR_TAIL_BYTES = 500;

/** What the download pipeline exposes to the routes, the bot and the jobs. */
export interface DownloadFlow {
  /** Numbers later submissions after a job restored with this number. */
  noteAcceptance: (queuePosition: number) => void;
  processDownloadRequest: (
    requestBody: DownloadRequestBody,
    response: HttpResponseLike,
  ) => Promise<unknown>;
  processSyncExtrasRequest: (
    requestBody: { videoUrl: string },
    response: HttpResponseLike,
  ) => Promise<unknown>;
  resolveAndEnqueue: (
    urlList: string[],
    playlistUrl: string,
  ) => Promise<{
    items: QueuedDownloadItem[];
    notIndexed: string[];
    paused: string[];
  }>;
  /**
   * Re-enters the queue for a paused download, under the id it was given and
   * ahead of everything waiting. `after` is the paused run's exit: the resume
   * waits for it, so two yt-dlp processes never hold one `.part`.
   */
  resumeDownload: (job: PausedJob, options?: { after?: Promise<void> }) => void;
  /** The ordered line of waiting downloads, for job control. */
  queue: DownloadQueue;
  syncExtras: (videoUrl: string) => Promise<SyncExtrasResult>;
  cancelDownload: (url: string) => CancelOutcome;
}

/** How a job joins the line; `carry` restores a resumed job's file fields. */
interface StartOptions {
  front?: boolean;
  after?: Promise<void>;
  carry?: Pick<DownloadProcessEntry, "savePath" | "fileName" | "destination">;
}

export function createDownloadFlow(
  deps: PipelineHandlerDependencies,
  downloadProcesses: Map<string, DownloadProcessEntry>,
  processManager: {
    updateProcessActivity: (processKey: string, isStdout?: boolean) => void;
    setProcessStatus: (
      processKey: string,
      status: ProcessStatus,
      options?: ProcessStatusOptions,
    ) => boolean;
    cleanupProcess: (processKey: string, pid: number | undefined) => void;
  },
  options: {
    /** True when a download for this URL is paused, waiting for a resume. */
    isPaused?: (url: string) => boolean;
    /** Called when the set of queued downloads changes, for persisting it. */
    onJobsChanged?: () => void;
  } = {},
) {
  const { safeEmit, buildSiteArgs, spawnPythonProcess, streamTextChunks } =
    deps;
  const isPaused = options.isPaused ?? (() => false);
  const jobsChanged = options.onJobsChanged ?? (() => {});
  // Ordered and keyed by job id, so a waiting download can be moved, held or
  // taken out (plan 07). Extras sync shares these slots and joins at the back.
  const queue = new DownloadQueue(
    config.queue.maxDownloads,
    "DownloadQueue",
  );
  const { updateProcessActivity, setProcessStatus, cleanupProcess } =
    processManager;
  const launchYtDlp = createYtDlpLauncher({
    buildSiteArgs,
    spawnPythonProcess,
  });
  let queueSequence = 0;

  /**
   * Resolves each URL's save directory, assigns queue positions, and starts the
   * downloads — everything `processDownloadRequest` did before it wrote a
   * response. Transport-agnostic so the bot can enqueue without an HTTP
   * response object.
   *
   * If any URL is not indexed, nothing is enqueued and the URL is returned in
   * `notIndexed`. That mirrors the original handler, which returned 404 on the
   * first miss and started no downloads at all; resolution short-circuits there
   * for the same reason, so `notIndexed` holds at most one entry.
   *
   * @param urlList - Video URLs to download; duplicates are ignored
   * @param playlistUrl - Owning playlist, or "None"/"init" for unlisted videos
   */
  async function resolveAndEnqueue(
    urlList: string[],
    playlistUrl: string,
  ): Promise<{
    items: QueuedDownloadItem[];
    notIndexed: string[];
    paused: string[];
  }> {
    const videosToDownload: DownloadItem[] = [];
    const uniqueUrls = new Set();
    const paused: string[] = [];

    for (const videoUrl of urlList) {
      if (uniqueUrls.has(videoUrl)) {
        continue;
      }

      logger.debug("Checking video in database", { url: videoUrl });

      const videoEntry = await VideoMetadata.findOne({
        where: { videoUrl: videoUrl },
      });

      if (!videoEntry) {
        logger.error("Video not found in database", { url: videoUrl });
        return { items: [], notIndexed: [videoUrl], paused: [] };
      }

      // A paused download keeps its partial file and its place in the drawer.
      // A second request would start a fresh yt-dlp on the same `.part`, and
      // the paused job could then never resume (plan 07, finding 7), so the
      // answer is to resume it instead.
      if (isPaused(videoUrl)) {
        logger.info("Not queuing a paused video again", { url: videoUrl });
        paused.push(videoUrl);
        uniqueUrls.add(videoUrl);
        continue;
      }

      let saveDirectory = videoEntry.saveDirectory ?? "";

      if (playlistUrl !== "init" && playlistUrl !== "None") {
        try {
          const playlist = await PlaylistMetadata.findOne({
            where: { playlistUrl: playlistUrl },
          });
          if (playlist) {
            saveDirectory = playlist.saveDirectory;
          }
        } catch (error) {
          logger.error("Error getting playlist save directory", {
            error: (error as Error).message,
            playlistUrl,
          });
        }
      } else if (!saveDirectory || saveDirectory === "None") {
        // Shared with `/locate` and with the bot's player link: the playlist a
        // file lands in and the playlist a link opens have to be one answer,
        // not two lookups that can disagree.
        try {
          const location = await resolveVideoPlaylist(videoUrl);
          if (location) {
            saveDirectory = location.saveDirectory;
          }
        } catch (error) {
          logger.error("Error getting fallback playlist save directory", {
            error: (error as Error).message,
            videoUrl,
          });
        }
      }

      videosToDownload.push({
        url: videoUrl,
        title: videoEntry.title,
        saveDirectory: saveDirectory,
        videoId: videoEntry.videoId,
      });
      uniqueUrls.add(videoUrl);
    }

    // Checked again here: the lookups above await, and a download paused in
    // the meantime passed the check in the loop. Nothing awaits between here
    // and registration, so this answer holds.
    const stillFree = videosToDownload.filter((item) => {
      if (!isPaused(item.url)) return true;
      logger.info("Not queuing a video paused while it was looked up", {
        url: item.url,
      });
      paused.push(item.url);
      return false;
    });

    // Assign queue positions and ids before starting downloads, so both are
    // included in the HTTP response and the socket events: the id is what the
    // drawer's pause, resume and cancel are addressed by from the moment the
    // job is accepted.
    const itemsWithPositions: QueuedDownloadItem[] = stillFree.map(
      (item) => ({
        ...item,
        queuePosition: ++queueSequence,
        id: newJobId(),
      }),
    );

    void downloadItemsConcurrently(
      itemsWithPositions,
      config.queue.maxDownloads,
    );
    logger.debug("Download processes started", {
      itemCount: itemsWithPositions.length,
    });

    return { items: itemsWithPositions, notIndexed: [], paused };
  }

  async function processDownloadRequest(
    requestBody: DownloadRequestBody,
    response: HttpResponseLike,
  ) {
    try {
      const { items, notIndexed, paused } = await resolveAndEnqueue(
        requestBody.urlList,
        requestBody.playListUrl ?? "None",
      );

      if (notIndexed.length > 0) {
        return json(response, 404, {
          error: `Video with URL ${notIndexed[0]} is not indexed`,
        });
      }

      if (paused.length > 0 && items.length === 0) {
        return json(response, 409, {
          error: "That video is paused; resume it.",
          paused,
        });
      }

      json(response, 200, {
        status: "success",
        message: "Downloads initiated",
        items,
      });
    } catch (error) {
      logger.error("Download processing failed", {
        error: (error as Error).message,
        stack: (error as Error).stack,
      });

      const statusCode = (error as HttpError).status || 500;
      json(response, statusCode, {
        status: "error",
        message: he.escape((error as Error).message),
      });
    }
  }

  async function downloadItemsConcurrently(
    items: QueuedDownloadItem[],
    maxConcurrent: number = 2,
    start: StartOptions = {},
  ): Promise<boolean> {
    logger.trace(
      `Downloading ${items.length} videos concurrently (max ${maxConcurrent} concurrent)`,
    );

    queue.setMaxConcurrent(maxConcurrent);

    const uniqueItems = items.filter((item) => {
      const existingDownload = Array.from(downloadProcesses.values())
        .find((process) =>
          process.url === item.url &&
          ["running", "pending"].includes(process.status)
        );
      return !existingDownload;
    });

    logger.trace(`Filtered ${uniqueItems.length} unique items for download`);

    const downloadResults = await Promise.all(
      uniqueItems.map((item) => downloadWithSemaphore(item, start)),
    );

    const allSuccessful = downloadResults.every((result) =>
      result && result.status === "success"
    );

    downloadResults.forEach((result) => {
      if (result.status === "success") {
        logger.info(`Downloaded ${result.title} successfully`);
      } else if (result.status === "paused") {
        // Neither a success nor a failure: it is waiting for a resume.
        logger.info(`Paused ${result.title}; partial files kept`);
      } else {
        logger.error(`Failed to download ${result.title}: ${result.error}`);
      }
    });

    return allSuccessful;
  }

  /**
   * Re-enters the queue for a paused download.
   *
   * The same path a fresh submission takes, with two differences: the id is
   * the one the paused job already answered to, so the drawer keeps tracking
   * the job it paused, and it goes to the front of the waiting line. In the
   * owner's words, "if a download is already running and parallelism is set
   * to 1 it should be 2nd": it never interrupts a running download, and it
   * doesn't wait behind everything queued since it stopped.
   */
  /**
   * Acceptance numbers outlive the run that gave them: restored jobs keep
   * theirs, so the counter starts past them or a new download would share or
   * undercut an older job's number and jump ahead of it on Resume all.
   */
  function noteAcceptance(queuePosition: number): void {
    if (Number.isFinite(queuePosition)) {
      queueSequence = Math.max(queueSequence, queuePosition);
    }
  }

  function resumeDownload(
    job: PausedJob,
    resume: { after?: Promise<void> } = {},
  ): void {
    const item = job.item as DownloadItem;
    // The acceptance key is kept, not renumbered: Resume all orders by it, and
    // a fresh number on each resume would reverse the order the next time.
    noteAcceptance(job.queuePosition);
    void downloadItemsConcurrently(
      [
        { ...item, queuePosition: job.queuePosition, id: job.id },
      ],
      config.queue.maxDownloads,
      {
        front: true,
        after: resume.after,
        // Until the new run reports them, these are the only record of where
        // the partial files are; a save before then must not drop them.
        carry: {
          savePath: job.savePath,
          fileName: job.fileName,
          destination: job.destination,
        },
      },
    );
  }

  async function downloadWithSemaphore(
    downloadItem: QueuedDownloadItem,
    start: StartOptions = {},
  ): Promise<DownloadResult> {
    logger.trace(
      `Starting download with semaphore: ${JSON.stringify(downloadItem)}`,
    );

    const { url: videoUrl, title: videoTitle } = downloadItem;
    const now = Date.now();
    const downloadEntry: DownloadProcessEntry = {
      id: downloadItem.id,
      url: videoUrl,
      title: videoTitle,
      item: downloadItem,
      queuePosition: downloadItem.queuePosition,
      progress: null,
      itemsIndexed: null,
      paused: false,
      startedAt: now,
      spawnType: "download",
      lastActivity: now,
      lastStdoutActivity: now,
      spawnTimeStamp: now,
      status: "pending",
      ...start.carry,
    };

    const entryKey = `pending_${videoUrl}_${Date.now()}`;
    downloadProcesses.set(entryKey, downloadEntry);
    jobsChanged();

    /**
     * A download cancelled before it held a slot has no process to kill, so it
     * is reported here. The event is emitted rather than only returned, because
     * whoever asked for this was waiting on it: a silent "stopped" is the
     * failure this whole path exists to avoid. With the ordered queue this
     * runs as soon as the cancel lands, not when the job's turn would have come
     * (plan 07, finding 5).
     */
    const cancelledBeforeStart = (): DownloadResult => {
      const reason = "Cancelled before it started";
      logger.info("Dropping a cancelled download", { url: videoUrl });
      safeEmit("download-failed", {
        url: videoUrl,
        title: videoTitle,
        error: reason,
      });
      return {
        url: videoUrl,
        title: videoTitle,
        status: "failed",
        error: reason,
      };
    };

    try {
      // A resume waits for the run it replaces to exit, so two yt-dlp
      // processes never write one `.part` (plan 07, finding 6). The job is
      // registered before the wait, so the drawer shows it and a cancel finds
      // it the whole time. A pause in that window marks it held, and it
      // joins the line held rather than taking a slot.
      if (start.after) {
        downloadEntry.awaitingExit = true;
        try {
          await start.after;
        } finally {
          delete downloadEntry.awaitingExit;
        }
      }
      if (downloadEntry.cancelled) return cancelledBeforeStart();

      const granted = await queue.enqueue(downloadItem.id, {
        front: start.front,
        held: downloadEntry.heldAt !== undefined,
      });
      if (!granted) return cancelledBeforeStart();

      try {
        // Still read here: a cancel that raced the grant set the flag after
        // the queue had already handed over the slot.
        if (downloadEntry.cancelled) return cancelledBeforeStart();
        return await executeDownload(downloadItem, entryKey, downloadEntry);
      } finally {
        queue.release();
      }
    } finally {
      if (downloadProcesses.has(entryKey)) {
        downloadProcesses.delete(entryKey);
      }
      jobsChanged();
    }
  }

  /**
   * Stops a download that is queued for a slot or already running.
   *
   * A running one has a yt-dlp process, so it is killed and the existing
   * SIGTERM path reports it as a failed download like any other kill. A
   * queued one has nothing to kill: it is flagged, and `downloadWithSemaphore`
   * reads the flag when the slot finally comes round.
   */
  function cancelDownload(videoUrl: string): CancelOutcome {
    let outcome: CancelOutcome = "not-found";

    for (const entry of downloadProcesses.values()) {
      if (
        entry.url !== videoUrl ||
        (entry.status !== "pending" && entry.status !== "running")
      ) {
        continue;
      }

      if (entry.spawnedProcess) {
        try {
          entry.spawnedProcess.kill("SIGTERM");
          outcome = "killed";
        } catch (error) {
          logger.warn("Could not kill a cancelled download process", {
            url: videoUrl,
            error: (error as Error).message,
          });
        }
        continue;
      }

      entry.cancelled = true;
      // Out of the line now, so its failure event fires at once.
      queue.remove(entry.id);
      outcome = "queued";
    }

    return outcome;
  }

  async function executeDownload(
    downloadItem: QueuedDownloadItem,
    processKey: string,
    downloadEntry: DownloadProcessEntry,
  ): Promise<DownloadResult> {
    const {
      url: videoUrl,
      title: videoTitle,
      saveDirectory,
      videoId,
    } = downloadItem;

    try {
      const saveDirectoryTrimmed = saveDirectory.trim();
      const savePath = join(config.saveLocation, saveDirectoryTrimmed);

      logger.debug(`Downloading to path: ${savePath}`);

      // Written to the entry rather than kept in this closure: a cancel that
      // lands mid-transfer has no other way to learn where this job's partial
      // files are, and it may be answered by a request that never went through
      // this function.
      const trackedEntry = downloadProcesses.get(processKey);
      if (trackedEntry) {
        trackedEntry.savePath = savePath;
      }

      if (savePath !== config.saveLocation && !(await exists(savePath))) {
        await mkdir(savePath, { recursive: true });
      }
      return new Promise<DownloadResult>((resolve, reject) => {
        let progressPercent: number | null = null;
        let capturedTitle: string | null = null;
        let capturedFileName: string | null = null;
        // What the source said it had, read from the same run. Null until the
        // before_dl extras line arrives.
        let offeredExtras: Set<ExtraKind> | null = null;
        // Whether this run has reported its output path. Per run, not read off
        // the entry: a resumed job carries the last run's path, and this run's
        // own report has to replace it (the title, and so the name, can change
        // while it was paused).
        let reportedDestination = false;
        // A ring buffer rather than a log line: stderr is where the reason a
        // sidecar failed lives, and by the time anyone asks it has scrolled.
        const stderrTail: string[] = [];

        // Checked before anything irreversible happens. Spawning first and
        // only then finding the entry is gone left a live subprocess that
        // nothing would ever reap, and rejecting there took the whole server
        // down with it: the rejection climbed through Promise.all in
        // downloadItemsConcurrently, which resolveAndEnqueue invokes with
        // `void`, so nothing caught it. The fix belongs here rather than in a
        // handler — every link that reaches the bot now ends in a file, a
        // link, or a "failed: <reason>" line on the original chat.
        if (!downloadProcesses.has(processKey)) {
          const reason = "Download was dropped before it started";
          logger.warn("Download entry is gone before spawn", {
            processKey,
            url: videoUrl,
          });
          safeEmit("download-failed", {
            title: videoTitle,
            url: videoUrl,
            error: reason,
          });
          return resolve({
            url: videoUrl,
            title: videoTitle,
            status: "failed",
            error: reason,
          });
        }

        safeEmit("download-started", {
          url: videoUrl,
          percentage: 101,
        });

        const target = downloadTarget(videoUrl);
        const { process: downloadProcess } = launchYtDlp({
          url: target.url,
          options: downloadOptions,
          flags: [...target.flags, "-P", "home:" + savePath],
          reason: `Starting download for ${videoUrl}`,
          context: { title: videoTitle, savePath },
        });

        // Still fatal, but no longer fatal to the process. The subprocess is
        // running and nothing would ever reap it, so it is killed here and
        // the download reported as failed instead of thrown.
        if (
          !setProcessStatus(processKey, "running", {
            spawnedProcess: downloadProcess,
          })
        ) {
          const reason = "Download was dropped before it started";
          try {
            downloadProcess.kill("SIGKILL");
          } catch (error) {
            logger.warn("Could not kill an untracked download process", {
              pid: downloadProcess.pid,
              error: (error as Error).message,
            });
          }
          logger.error("Process entry not found", {
            processKey,
            url: videoUrl,
            pid: downloadProcess.pid,
          });
          safeEmit("download-failed", {
            title: videoTitle,
            url: videoUrl,
            error: reason,
          });
          return resolve({
            url: videoUrl,
            title: videoTitle,
            status: "failed",
            error: reason,
          });
        }

        // Held so the completion handler can wait for them: the verdict is
        // taken from what these two read (the file name, the extras line, the
        // stderr tail), and `process.status` resolving does not mean the last
        // chunk has been consumed. Deciding first lost the filename often
        // enough that every run looked like it had produced no file.
        let lastPercentEmitTime = 0;
        const stdoutRead = (async () => {
          try {
            for await (const data of streamTextChunks(downloadProcess.stdout)) {
              try {
                const output = data.toString().trim();
                const percentMatch = /(\d{1,3}\.\d)/.exec(output);

                if (percentMatch) {
                  const percent = parseFloat(percentMatch[0]);
                  const progressBlock = Math.floor(percent / 10);

                  if (progressBlock === 0 && progressPercent === null) {
                    progressPercent = 0;
                    logger.debug(output, { pid: downloadProcess.pid });
                  } else if (
                    progressPercent !== null && progressBlock > progressPercent
                  ) {
                    progressPercent = progressBlock;
                    logger.debug(output, { pid: downloadProcess.pid });
                  }

                  const now = Date.now();
                  if (now - lastPercentEmitTime >= 250 || percent >= 100) {
                    lastPercentEmitTime = now;
                    safeEmit("downloading-percent-update", {
                      url: videoUrl,
                      percentage: percent,
                    });
                  }
                }

                // The counters the job drawer polls for. Read here rather
                // than at the end because the run reporting them is the one
                // still transferring; by completion there is nothing to read.
                const transfer = parseProgressLine(output);
                if (transfer && trackedEntry) {
                  trackedEntry.progress = transfer;
                }

                // The output path, resolved before the transfer starts. A
                // cancel that has this can delete the partial it left; one
                // that only has the post_process file name — which arrives
                // after the download is over — has nothing to delete, which is
                // the opposite of what cancelling a running download is for.
                //
                // Read from our own `filePath:` print rather than yt-dlp's
                // `Destination:` line: a `--print` among the arguments
                // suppresses that one entirely, and there is one there.
                const destination = /filePath:(.+)/.exec(output);
                if (
                  trackedEntry && destination?.[1] && !reportedDestination
                ) {
                  reportedDestination = true;
                  trackedEntry.destination = destination[1].trim();
                  // Saved now, not at the next queue change: a restart in the
                  // middle of this transfer has to know where its partial is,
                  // or a cancel of the restored job leaves the bytes behind.
                  jobsChanged();
                }

                const itemTitle = /title:(.+)/m.exec(output);
                if (itemTitle?.[1] && !capturedFileName) {
                  capturedTitle = itemTitle[1].trim();
                  logger.debug(`Video Title from process ${capturedTitle}`, {
                    pid: downloadProcess.pid,
                  });
                }

                const extrasInDest = parseOfferedExtras(output);
                if (extrasInDest) {
                  offeredExtras = extrasInDest;
                  logger.debug(
                    `Source offers: ${[...extrasInDest].join(", ")}`,
                    { pid: downloadProcess.pid },
                  );
                }

                const fileNameInDest = /fileName:(.+)"/m.exec(output);
                if (fileNameInDest?.[1]) {
                  const finalFileName = fileNameInDest[1].trim();
                  capturedFileName = basename(finalFileName);
                  // Also on the entry: a cancel deletes exactly the partials
                  // of this one file name, and this is the only place the run
                  // ever names it.
                  if (
                    trackedEntry && trackedEntry.fileName !== capturedFileName
                  ) {
                    trackedEntry.fileName = capturedFileName;
                    jobsChanged();
                  }
                  logger.debug(
                    `Filename in destination: ${finalFileName}, basename: ${capturedFileName}, DB title: ${videoTitle}`,
                    { pid: downloadProcess.pid },
                  );
                }

                updateProcessActivity(processKey, true);
              } catch (error) {
                if (!(error instanceof TypeError)) {
                  safeEmit("error", { message: (error as Error).message });
                }
              }
            }
          } catch (error) {
            logger.error(
              `Download stdout processing error: ${(error as Error).message}`,
              {
                pid: downloadProcess.pid,
              },
            );
            updateProcessActivity(processKey);
            reject(error);
          }
        })();

        const stderrRead = (async () => {
          for await (const error of streamTextChunks(downloadProcess.stderr)) {
            logger.error(`Download error: ${error}`, {
              pid: downloadProcess.pid,
            });
            stderrTail.push(error.trim());
            // Bounded on purpose: the tail is evidence, not a transcript.
            if (stderrTail.length > STDERR_TAIL_LINES) {
              stderrTail.shift();
            }
            updateProcessActivity(processKey);
          }
        })();

        void (async () => {
          const { code } = await downloadProcess.status;
          try {
            // Both pipes are closed by the time the process has exited, so
            // these settle; awaiting them is what makes the captured values
            // above complete rather than merely started.
            await Promise.all([stdoutRead, stderrRead]);
            const videoEntry = await VideoMetadata.findOne({
              where: { videoUrl: videoUrl },
            });
            const videoEntryForDiscovery = videoEntry
              ? {
                downloadStatus: Boolean(
                  videoEntry.getDataValue("downloadStatus"),
                ),
                fileName: videoEntry.getDataValue("fileName") as
                  | string
                  | null,
              }
              : null;

            // The filesystem decides, not the exit code. yt-dlp exits 1
            // whenever it reported anything at all, so a thumbnail 429 after
            // the video was written used to be recorded as a failed download
            // of a file that was sitting on disk.
            const { metadata, syncStatus } = await discoverFiles(
              capturedFileName,
              savePath,
              videoEntryForDiscovery,
            );
            const mediaLanded = syncStatus.videoFileFound ||
              (capturedFileName !== null &&
                await exists(join(savePath, capturedFileName)));

            if (code !== ProcessExitCodes.SUCCESS) {
              logger.info("yt-dlp exited non-zero", {
                code,
                mediaLanded,
                url: videoUrl,
              });
            }

            if (code === ProcessExitCodes.SUCCESS || mediaLanded) {
              const unhelpfulTitle = videoTitle === videoId ||
                videoTitle === "NA";
              const fallbackTitle = capturedTitle || videoTitle;
              const stderrText = stderrTail.join("\n").slice(
                -STDERR_TAIL_BYTES,
              );

              // Chapters are embedded in the container by the same run that
              // wrote the media file, so there is no separate file to look
              // for; their presence is the media file's presence.
              const foundByKind: Record<ExtraKind, boolean> = {
                subtitles: syncStatus.subTitleFileFound,
                thumbnail: syncStatus.thumbNailFileFound,
                description: syncStatus.descriptionFileFound,
                comments: syncStatus.commentsFileFound,
                chapters: syncStatus.videoFileFound,
              };

              // `expected = configured ∩ offered`. An extra the source never
              // had is not missing, which is why the offered set has to come
              // from the same run rather than from a guess. When the line
              // never arrived — an older yt-dlp, a run killed before the
              // download — the configured set stands in, so the worst case is
              // today's behaviour rather than a silent "complete".
              const configured = configuredExtras();
              const expected = offeredExtras
                ? configured.filter((kind) => offeredExtras!.has(kind))
                : configured;
              if (!offeredExtras) {
                logger.warn(
                  "No extras line from yt-dlp; assuming every configured sidecar was expected",
                  { url: videoUrl },
                );
              }

              const missing = expected.filter((kind) => !foundByKind[kind]);
              const reason = missing.length > 0
                ? classifyStderrReason(stderrText)
                : null;

              const updates: DownloadCompletionUpdates = {
                downloadStatus: true,
                isAvailable: true,
                title: unhelpfulTitle ? fallbackTitle : videoTitle,
                fileName: null,
                descriptionFile: null,
                commentsFile: null,
                subTitleFile: null,
                thumbNailFile: null,
                isMetaDataSynced: missing.length === 0,
                saveDirectory: computeSaveDirectory(savePath),
                missingExtras: missing.length > 0 ? missing : null,
                lastDownloadError: stderrText || null,
                downloadFailureReason: reason,
                // A fresh download starts the retry budget over; otherwise a
                // re-download after three failures could never be retried.
                extrasSyncAttempts: 0,
              };

              Object.assign(updates, metadata);

              // The chapters are already in the container — `--embed-chapters`
              // has been in the options all along — and nothing could read
              // them. One sub-second ffprobe per download, while the file the
              // pipeline has just written is still in hand.
              const chapters = metadata.fileName
                ? await readChapters(join(savePath, metadata.fileName))
                : [];
              updates.chapters = chapters.length > 0 ? chapters : null;

              if (missing.length > 0) {
                logger.info("Download landed with sidecars missing", {
                  missing: missing.join(","),
                  url: videoUrl,
                });
              }

              if (videoEntry) {
                logger.debug(`Updating video: ${JSON.stringify(updates)}`, {
                  pid: downloadProcess.pid,
                });
                await videoEntry.update(updates);
              }

              try {
                safeEmit("download-done", {
                  url: videoUrl,
                  title: updates.title,
                  fileName: updates.fileName,
                  saveDirectory: computeSaveDirectory(savePath),
                  isMetaDataSynced: updates.isMetaDataSynced,
                  thumbNailFile: updates.thumbNailFile,
                  subTitleFile: updates.subTitleFile,
                  descriptionFile: updates.descriptionFile,
                  partial: missing.length > 0,
                  missingExtras: updates.missingExtras,
                  reason,
                });
              } catch (e) {
                logger.error("Error computing save directory, using fallback", {
                  error: (e as Error).message,
                });
                safeEmit("download-done", {
                  url: videoUrl,
                  title: updates.title,
                  fileName: updates.fileName,
                  saveDirectory: "",
                  partial: missing.length > 0,
                  missingExtras: updates.missingExtras,
                });
              }

              cleanupProcess(processKey, downloadProcess.pid);

              resolve({
                url: videoUrl,
                title: updates.title,
                status: "success",
              });
            } else if (downloadEntry.paused) {
              // A pause, not a failure. The kill a pause sends and the one a
              // cancellation sends are the same signal, so the entry is what
              // tells them apart: recording an error here would tell the UI a
              // video is broken when it is sitting in the queue waiting to be
              // resumed, and emitting `download-failed` would retire a job the
              // user has not finished with. The partial files are deliberately
              // still on disk.
              logger.info("Download paused; its partial files are kept", {
                url: videoUrl,
                id: downloadEntry.id,
              });
              cleanupProcess(processKey, downloadProcess.pid);
              resolve({
                url: videoUrl,
                title: videoTitle,
                status: "paused",
              });
            } else {
              const errorMsg = code === ProcessExitCodes.SIGTERM
                ? "Process was killed (likely by user or timeout)"
                : `Process exited with code ${code}`;

              if (videoEntry) {
                await videoEntry.update({
                  lastDownloadError: stderrTail.join("\n")
                    .slice(-STDERR_TAIL_BYTES) || errorMsg,
                });
              }

              // `error` is additive: existing socket consumers ignore it, while
              // in-process consumers get the reason without having to await the
              // resolved ListingResult.
              safeEmit("download-failed", {
                title: videoEntry
                  ? videoEntry.getDataValue("title") as string
                  : videoTitle,
                url: videoUrl,
                error: errorMsg,
              });

              resolve({
                url: videoUrl,
                title: videoTitle,
                status: "failed",
                error: errorMsg,
              });
            }
          } catch (error) {
            logger.error(
              `Error handling download completion: ${(error as Error).message}`,
              { pid: downloadProcess.pid },
            );
            reject(error);
          }
        })().catch((error) => {
          logger.error(`Download process error: ${(error as Error).message}`, {
            pid: downloadProcess.pid,
          });
          updateProcessActivity(processKey);
          reject(error);
        });
      });
    } catch (error) {
      logger.error(`Download error: ${(error as Error).message}`);
      return Promise.resolve({
        url: videoUrl,
        title: videoTitle,
        status: "failed",
        error: (error as Error).message,
      });
    }
  }

  async function discoverFiles(
    mainFileName: string | null,
    savePath: string,
    videoEntry: Pick<VideoEntryRecord, "downloadStatus" | "fileName"> | null,
  ): Promise<{ metadata: DiscoveredMetadata; syncStatus: FileSyncStatus }> {
    const metadata: DiscoveredMetadata = {
      fileName: null,
      descriptionFile: null,
      commentsFile: null,
      subTitleFile: null,
      thumbNailFile: null,
    };

    const syncStatus: FileSyncStatus = {
      videoFileFound: false,
      descriptionFileFound: !config.saveDescription,
      commentsFileFound: !config.saveComments,
      subTitleFileFound: !config.saveSubs,
      thumbNailFileFound: !config.saveThumbnail,
    };

    if (!mainFileName) {
      logger.debug("No main file name provided for metadata discovery");
      if (videoEntry && videoEntry.downloadStatus) {
        mainFileName = videoEntry.fileName ?? null;
        logger.debug("Using main file name from database", { mainFileName });
      }
    }

    if (!mainFileName) {
      logger.debug("No main file name found in database");
      return { metadata, syncStatus };
    }

    try {
      const base = basename(mainFileName);
      const mainFileExt = extname(mainFileName);
      const mainFileBase = base.endsWith(mainFileExt)
        ? base.slice(0, -mainFileExt.length)
        : base;

      logger.debug("Scanning savePath for extra metadata files", {
        savePath,
        mainFileBase,
      });

      const patterns = {
        video: [".mp4", ".webm", ".mkv", ".avi", ".mov", ".flv", ".m4v"],
        description: [".description"],
        comments: [".info.json"],
        subtitle: [".vtt", ".srt"],
        thumbnail: [".webp", ".jpg", ".jpeg", ".png"],
      };

      const checkFile = async (baseName: string, extensions: string[]) => {
        for (const ext of extensions) {
          const filePath = join(savePath, baseName + ext);
          if (await exists(filePath)) {
            return baseName + ext;
          }
        }
        return null;
      };

      if (config.saveDescription) {
        const found = await checkFile(mainFileBase, patterns.description);
        if (found) {
          metadata.descriptionFile = found;
          syncStatus.descriptionFileFound = true;
          logger.trace("Found description file", { file: found });
        }
      }

      if (config.saveComments) {
        const found = await checkFile(mainFileBase, patterns.comments);
        if (found) {
          metadata.commentsFile = found;
          syncStatus.commentsFileFound = true;
          logger.trace("Found comments file", { file: found });
        }
      }

      if (config.saveSubs) {
        const commonLanguages = [
          "en",
          "fr",
          "de",
          "es",
          "it",
          "pt",
          "ru",
          "ja",
          "zh",
          "ko",
        ];
        const subtitlePatterns = [
          ...patterns.subtitle,
          ...commonLanguages.flatMap((lang) =>
            patterns.subtitle.map((ext) => `.${lang}${ext}`)
          ),
        ];

        const found = await checkFile(mainFileBase, subtitlePatterns);
        if (found) {
          metadata.subTitleFile = found;
          syncStatus.subTitleFileFound = true;
          logger.trace("Found subtitles file", { file: found });
        }
      }

      if (config.saveThumbnail) {
        const found = await checkFile(mainFileBase, patterns.thumbnail);
        if (found) {
          metadata.thumbNailFile = found;
          syncStatus.thumbNailFileFound = true;
          logger.trace("Found thumbnail file", { file: found });
        }
      }

      if (mainFileExt && patterns.video.includes(mainFileExt)) {
        patterns.video = [
          mainFileExt,
          ...patterns.video.filter((ext) => ext !== mainFileExt),
        ];
      }

      const videoFile = await checkFile(mainFileBase, patterns.video);
      if (videoFile) {
        metadata.fileName = videoFile;
        syncStatus.videoFileFound = true;
        logger.trace("Found video file", { file: videoFile });
      } else {
        logger.trace(
          "Video file not found with common extensions, scanning directory",
        );
        const files = await readdir(savePath);
        const filesOfInterest = files.filter((file) =>
          file.startsWith(mainFileBase)
        );
        const knownMetadataExts = [
          ...patterns.description,
          ...patterns.comments,
          ...patterns.subtitle,
          ...patterns.thumbnail,
        ];

        for (const file of filesOfInterest) {
          if (!knownMetadataExts.some((metaExt) => file.endsWith(metaExt))) {
            metadata.fileName = file;
            syncStatus.videoFileFound = true;
            logger.trace("Found video file", { file });
            break;
          }
        }
      }

      return { metadata, syncStatus };
    } catch (error) {
      logger.debug("Could not read savePath for extra metadata files", {
        savePath,
        error: (error as Error).message,
      });
      return {
        metadata,
        syncStatus: {
          videoFileFound: false,
          descriptionFileFound: false,
          commentsFileFound: false,
          subTitleFileFound: false,
          thumbNailFileFound: false,
        },
      };
    }
  }

  function computeSaveDirectory(savePath: string) {
    try {
      let saveDir = relative(
        resolve(config.saveLocation),
        resolve(savePath),
      );

      if (saveDir === sep || saveDir === ".") {
        saveDir = "";
      }
      if (saveDir.startsWith(sep)) {
        saveDir = saveDir.slice(1);
      }
      if (saveDir.endsWith(sep)) {
        saveDir = saveDir.slice(0, -1);
      }

      return saveDir;
    } catch (error) {
      logger.error("Error computing save directory", {
        savePath,
        saveLocation: config.saveLocation,
        error: (error as Error).message,
      });
      return "";
    }
  }

  /**
   * Fetches only the sidecars a previous run missed.
   *
   * Same options, same output template, same directory and the same semaphore
   * slot a download takes, so a retry cannot pile onto a rate limit and lands
   * beside the file that is already there. Whichever gap closed is dropped from
   * `missingExtras`; the rest stay, and the chip stays too.
   */
  async function syncExtras(videoUrl: string): Promise<SyncExtrasResult> {
    const videoEntry = await VideoMetadata.findOne({
      where: { videoUrl },
    });
    const missing = Array.isArray(videoEntry?.getDataValue("missingExtras"))
      ? videoEntry!.getDataValue("missingExtras") as ExtraKind[]
      : [];

    if (!videoEntry || missing.length === 0) {
      return {
        url: videoUrl,
        status: "unchanged",
        recovered: [],
        stillMissing: missing,
        reason: null,
      };
    }

    const fileName = videoEntry.getDataValue("fileName") as string | null;
    if (!fileName) {
      return {
        url: videoUrl,
        status: "failed",
        recovered: [],
        stillMissing: missing,
        reason: null,
      };
    }

    const savePath = join(
      config.saveLocation,
      (videoEntry.getDataValue("saveDirectory") ?? "").trim(),
    );

    // Extras share the download slots and join at the back. The id is
    // internal: an extras run isn't a job the drawer shows or acts on.
    await queue.enqueue(`extras:${newJobId()}`);
    try {
      const target = downloadTarget(videoUrl);
      const { process: extrasProcess } = launchYtDlp({
        url: target.url,
        options: extrasOnlyOptions,
        flags: [...target.flags, "-P", "home:" + savePath],
        reason: `Fetching missing extras for ${videoUrl}`,
        context: { savePath },
      });

      const stderrTail: string[] = [];
      // Held so it can be awaited: `status` resolves when the process exits,
      // which is not the same moment as the last chunk of stderr arriving. A
      // reader left detached can still be pushing into `stderrTail` after the
      // text is built, and the rate-limit line this exists to read is
      // exactly the kind that arrives last.
      const stderrRead = (async () => {
        for await (const chunk of streamTextChunks(extrasProcess.stderr)) {
          stderrTail.push(chunk.trim());
          if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
        }
      })();

      const { code } = await extrasProcess.status;
      await stderrRead;
      const stderrText = stderrTail.join("\n").slice(-STDERR_TAIL_BYTES);

      const { metadata, syncStatus } = await discoverFiles(
        fileName,
        savePath,
        {
          downloadStatus: true,
          fileName,
        },
      );

      const foundByKind: Record<ExtraKind, boolean> = {
        subtitles: syncStatus.subTitleFileFound,
        thumbnail: syncStatus.thumbNailFileFound,
        description: syncStatus.descriptionFileFound,
        comments: syncStatus.commentsFileFound,
        chapters: syncStatus.videoFileFound,
      };
      const recovered = missing.filter((kind) => foundByKind[kind]);
      const stillMissing = missing.filter((kind) => !foundByKind[kind]);

      const updates: Record<string, unknown> = {
        isMetaDataSynced: stillMissing.length === 0,
        missingExtras: stillMissing.length > 0 ? stillMissing : null,
        lastDownloadError: stderrText || null,
        downloadFailureReason: stillMissing.length > 0
          ? classifyStderrReason(stderrText)
          : null,
        extrasSyncAttempts: (videoEntry.getDataValue("extrasSyncAttempts") ??
          0) as number + 1,
      };
      // Only the file columns that actually turned up, so a retry that got the
      // subtitles does not blank a thumbnail it never touched.
      for (const [column, value] of Object.entries(metadata)) {
        if (value !== null) updates[column] = value;
      }
      await videoEntry.update(updates);

      const result: SyncExtrasResult = {
        url: videoUrl,
        status: recovered.length > 0 ? "recovered" : "unchanged",
        recovered,
        stillMissing,
        reason: classifyStderrReason(stderrText),
      };
      logger.info("Extras sync finished", {
        url: videoUrl,
        exitCode: code,
        recovered: recovered.join(","),
        stillMissing: stillMissing.join(","),
      });
      return result;
    } catch (error) {
      logger.error("Could not fetch missing extras", {
        url: videoUrl,
        error: (error as Error).message,
      });
      return {
        url: videoUrl,
        status: "failed",
        recovered: [],
        stillMissing: missing,
        reason: null,
      };
    } finally {
      queue.release();
    }
  }

  /**
   * The HTTP shape of `syncExtras`.
   *
   * Answers with what came back rather than a bare 200: the caller has to tell
   * "recovered everything" from "still rate limited" to decide whether the chip
   * goes away, and that difference is the whole point of the endpoint.
   */
  async function processSyncExtrasRequest(
    requestBody: { videoUrl: string },
    response: HttpResponseLike,
  ) {
    try {
      const result = await syncExtras(requestBody.videoUrl);
      json(response, result.status === "failed" ? 500 : 200, result);
    } catch (error) {
      logger.error("Extras sync request failed", {
        videoUrl: requestBody.videoUrl,
        error: (error as Error).message,
      });
      const statusCode = (error as HttpError).status || 500;
      json(response, statusCode, {
        status: "error",
        message: he.escape((error as Error).message),
      });
    }
  }

  return {
    processDownloadRequest,
    processSyncExtrasRequest,
    resolveAndEnqueue,
    resumeDownload,
    noteAcceptance,
    syncExtras,
    cancelDownload,
    queue,
  } satisfies DownloadFlow;
}
