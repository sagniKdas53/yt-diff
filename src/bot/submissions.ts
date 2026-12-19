import { NO_MONITORING } from "./commands.ts";
import { runPlaylistIndex } from "./indexing.ts";
import {
  buildPlayerLink,
  deliverVideo,
  hasFileOnDisk,
  queuePositionFor,
  resolveIndexedVideo,
  resolvePostVideos,
} from "./deliver.ts";
import { editAck, fail, reply, settle } from "./replies.ts";
import {
  attachPostMessage,
  type PostVideo,
  type PostWatch,
  reconcilePost,
  renderPostList,
  watchPost,
} from "./post-watch.ts";
import { formatBytes } from "./deliver.ts";
import {
  type BotRuntime,
  pendingCountForChat,
  type PendingSubmission,
} from "./runtime.ts";
import type { BotAdapter, DeliveryTarget, IncomingMessage } from "./types.ts";
import type { DeliveryMode, ListingResultLike } from "./runtime.ts";

/**
 * How long a submission may sit with no bus event before it is failed.
 *
 * Without this a submission hangs forever if the pipeline dies before emitting
 * a terminal event.
 */
const WATCHDOG_MS = 30 * 60 * 1000;

export function armWatchdog(
  rt: BotRuntime,
  canonicalUrl: string,
): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    const entry = rt.pending.get(canonicalUrl);
    if (!entry || entry.settled) {
      return;
    }
    void fail(
      rt,
      entry,
      canonicalUrl,
      "Gave up waiting — the download never reported back.",
    );
  }, WATCHDOG_MS);
}

/**
 * Handles a link the user wants fetched.
 *
 * A playlist link never reaches the download tiers: listing one produces
 * hundreds of videos, so it is catalogued instead and the user pulls
 * individual entries out of it with /list and /get.
 *
 * @param resume - Set when replaying a submission that was still in flight
   when the process died: its row is reused instead of opening a second one,
   so one user request stays one row across the restart.
 */
export async function handleSubmission(
  rt: BotRuntime,
  adapter: BotAdapter,
  message: IncomingMessage,
  rawUrl: string,
  mode: DeliveryMode,
  resume?: { submissionId: string },
) {
  const target: DeliveryTarget = {
    platform: adapter.platform,
    chatId: message.chatId,
  };

  // The cap is backpressure on what a chat asks for; a replay is work the
  // same chat already had accepted, and refusing it here would recreate the
  // silence the replay exists to end.
  if (
    !resume &&
    pendingCountForChat(rt, message.chatId) >= rt.deps.maxPendingPerChat
  ) {
    await reply(
      adapter,
      target,
      "You already have the maximum number of requests in flight. Wait for one to finish.",
    );
    return;
  }

  const canonicalUrl = rt.deps.normalizeUrl(rawUrl);

  // Checked before the submission row is opened, so a duplicate leaves no
  // half-finished row behind. A playlist is tracked in `listings`, not
  // `pending`, so both maps have to be consulted.
  if (rt.pending.has(canonicalUrl) || rt.listings.has(canonicalUrl)) {
    await reply(adapter, target, "That one is already in progress.");
    return;
  }

  // Reserve the slot synchronously. Everything below awaits, so two messages
  // arriving together would both clear the check above and double-queue the
  // same download (which also defeats the per-chat backpressure).
  const entry: PendingSubmission = {
    submissionId: "",
    adapter,
    target,
    ack: null,
    mode,
    startedAt: Date.now(),
    estimatedSize: 0,
    lastProgressAt: 0,
    lastProgressText: "",
    watchdog: null,
    settled: false,
  };
  rt.pending.set(canonicalUrl, entry);

  const isPlaylist = rt.deps.isPlaylistUrl(canonicalUrl);

  let submission: { id: string };
  if (resume) {
    submission = { id: resume.submissionId };
  } else {
    try {
      submission = await rt.deps.store.createSubmission({
        platform: adapter.platform,
        chatId: message.chatId,
        messageId: message.messageId,
        requestedUrl: rawUrl,
        kind: isPlaylist ? "playlist" : "video",
        retention: rt.deps.retentionMode,
        requestedDeliveryMode: mode,
      });
    } catch (error) {
      // Release the reservation, otherwise the URL is wedged until restart.
      rt.pending.delete(canonicalUrl);
      throw error;
    }
  }
  entry.submissionId = submission.id;

  if (isPlaylist) {
    // Release the download reservation — runPlaylistIndex tracks its own
    // progress, and nothing here is going to emit a download event.
    rt.pending.delete(canonicalUrl);
    await runPlaylistIndex(rt, {
      adapter,
      target,
      canonicalUrl,
      monitoringType: null,
      submissionId: submission.id,
    });
    return;
  }

  // A multi-video post answers with a list of its videos, whatever tier it
  // would otherwise land in.
  if (await answerWithPostVideos(rt, entry, canonicalUrl)) {
    return;
  }

  // Tier 1: already downloaded and the file is still on disk. No listing, no
  // download, no yt-dlp process — and downloadedByBot stays false so the
  // reaper never touches a file the bot did not fetch.
  let known = await resolveIndexedVideo(rt, canonicalUrl);
  // A post indexed before its videos got a row each sits on one row whose
  // file is whichever video came last. It is indexed again rather than
  // trusted, which gives each video its row and the user the list.
  if (known && await rt.deps.store.isCollapsedPostRow(known.videoUrl)) {
    known = null;
  }
  if (known && await hasFileOnDisk(rt, known)) {
    if (mode === "store") {
      // Nothing to do: /download asked for it on the server, and it is.
      entry.ack = await reply(
        adapter,
        target,
        `Already downloaded: ${known.title}`,
      );
      await settle(rt, entry, canonicalUrl, {
        canonicalUrl: known.videoUrl,
        status: "downloaded",
        deliveryMode: "none",
      });
      return;
    }
    entry.ack = await reply(
      adapter,
      target,
      "Already have that one, sending…",
    );
    entry.watchdog = armWatchdog(rt, canonicalUrl);
    await rt.deps.store.updateSubmission(submission.id, {
      canonicalUrl: known.videoUrl,
      status: "downloading",
    });
    await deliverVideo(rt, entry, canonicalUrl, known, false);
    return;
  }

  // Tier 2: indexed but not downloaded — skip listing entirely.
  if (known) {
    entry.ack = await reply(adapter, target, "Queued for download…");
    entry.watchdog = armWatchdog(rt, canonicalUrl);
    await rt.deps.store.updateSubmission(submission.id, {
      canonicalUrl: known.videoUrl,
      status: "downloading",
    });
    entry.estimatedSize = known.approximateSize;
    await enqueue(rt, entry, canonicalUrl, known.videoUrl);
    return;
  }

  // Tier 3: unknown — index first.
  const listingQueueDepth = rt.deps.getListingQueueDepth();
  entry.ack = await reply(
    adapter,
    target,
    listingQueueDepth > 0
      ? `Indexing… (${listingQueueDepth} ahead in the listing queue)`
      : "Indexing…",
  );
  entry.watchdog = armWatchdog(rt, canonicalUrl);
  await rt.deps.store.updateSubmission(submission.id, { status: "indexing" });

  let results: ListingResultLike[];
  try {
    results = await rt.deps.listItemsConcurrently(
      [{
        url: canonicalUrl,
        // executeListing decides playlist vs single item itself, including
        // the x.com exception, so "undetermined" is deliberate.
        type: "undetermined",
        // Nothing submitted for download is monitored. If executeListing does
        // classify this as a playlist after all, "N/A" is the watch mode the
        // web UI shows for one nobody is watching — "None" is the pseudo
        // playlist's URL, not a monitoring type, and storing it there leaves
        // the row with a watch mode the UI does not recognise.
        currentMonitoringType: NO_MONITORING,
        reason: "Chat bot submission",
      }],
      rt.deps.chunkSize,
      false,
    );
  } catch (error) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      `Couldn't index that link: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    return;
  }

  const result = results[0];
  if (result?.status === "paused") {
    // The user paused this from the jobs drawer. It is neither a success nor
    // a failure: the list is part-written and resuming it is the drawer's
    // job, so the submission keeps its "indexing" state rather than being
    // failed. `settle` clears the watchdog and the reservation.
    await settle(rt, entry, canonicalUrl, { status: "indexing" });
    return;
  }
  if (
    !result || (result.status !== "completed" && result.status !== "success")
  ) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      `Couldn't index that link: ${
        result?.error ?? result?.status ?? "no result"
      }`,
    );
    return;
  }

  if (await answerWithPostVideos(rt, entry, canonicalUrl)) {
    return;
  }

  // Re-resolve: listing stores yt-dlp's webpage_url, which may differ from
  // the URL we canonicalised.
  const indexed = await resolveIndexedVideo(rt, canonicalUrl);
  if (!indexed) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      "That link indexed but produced no video entry.",
    );
    return;
  }

  await rt.deps.store.updateSubmission(submission.id, {
    canonicalUrl: indexed.videoUrl,
    status: "downloading",
  });
  entry.estimatedSize = indexed.approximateSize;
  await enqueue(rt, entry, canonicalUrl, indexed.videoUrl);
}

/**
 * Answers a multi-video X post with one message listing its videos.
 *
 * Sending one file would be arbitrary (it used to be the last video, the only
 * one the row kept), and an upload per video for one link is noise. Instead
 * every video not already on the server is queued for download there, and the
 * chat gets a single message with each video's title and player link. The
 * submission is settled as stored on the server, like /download, so the
 * reaper leaves the files alone. That message is then edited as each queued
 * download finishes or fails (see post-watch.ts), ending with whether every
 * video made it.
 *
 * Returns false, doing nothing, for anything but a post with 2+ videos.
 */
async function answerWithPostVideos(
  rt: BotRuntime,
  entry: PendingSubmission,
  canonicalUrl: string,
): Promise<boolean> {
  const videos = await resolvePostVideos(rt, canonicalUrl);
  if (videos.length < 2) {
    return false;
  }

  const listed: PostVideo[] = [];
  for (const video of videos) {
    listed.push({
      videoUrl: video.videoUrl,
      title: video.title,
      link: await buildPlayerLink(rt, video.videoUrl),
      state: (await hasFileOnDisk(rt, video)) ? "on-server" : "queued",
    });
  }
  const missing = listed.filter((video) => video.state === "queued");

  // Tracked before anything is queued (see watchPost), and before the list
  // goes out: attachPostMessage writes in whatever finished meanwhile.
  const watch: PostWatch = {
    adapter: entry.adapter,
    target: entry.target,
    ref: null,
    videos: listed,
    queueNote: "",
    lastText: "",
    timer: null,
    stopped: false,
    editing: Promise.resolve(),
  };
  watchPost(rt, watch);

  if (missing.length > 0) {
    try {
      const enqueued = await rt.deps.resolveAndEnqueue(
        missing.map((video) => video.videoUrl),
        "None",
      );
      const queued = new Set(enqueued.items.map((item) => item.url));
      const paused = new Set(enqueued.paused ?? []);
      reconcilePost(
        rt,
        watch,
        (video) =>
          paused.has(video.videoUrl)
            ? { state: "paused" }
            : queued.has(video.videoUrl)
            ? null
            // resolveAndEnqueue stops at the first video it cannot find, so
            // nothing past it was queued either.
            : {
              state: "failed",
              error: enqueued.notIndexed.includes(video.videoUrl)
                ? "not indexed"
                : "not queued",
            },
      );
      watch.queueNote = missing.length === videos.length
        ? "\n\nDownloading them to the server now; each link plays once its download finishes. This message updates as they finish."
        : `\n\nDownloading the ${missing.length} not on the server yet; each link plays once its download finishes. This message updates as they finish.`;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      reconcilePost(rt, watch, () => ({
        state: "failed",
        error: `couldn't queue it: ${reason}`,
      }));
      watch.queueNote = `\n\nCouldn't queue the downloads: ${reason}`;
    }
  }

  const text = renderPostList(listed, watch.queueNote);

  await settle(rt, entry, canonicalUrl, {
    canonicalUrl: videos[0].videoUrl,
    status: "downloaded",
    deliveryMode: "none",
    retention: "persistent",
    expiresAt: null,
  });
  const sent = await reply(entry.adapter, entry.target, text, {
    notify: true,
  });
  if (entry.ack) {
    await editAck(
      entry,
      sent ? `${videos.length} videos in that post: list below.` : text,
    );
  }
  // With the list unsent, the ack holds it instead, so that is what to edit.
  await attachPostMessage(rt, watch, sent ?? entry.ack, text);
  return true;
}

export async function enqueue(
  rt: BotRuntime,
  entry: PendingSubmission,
  canonicalUrl: string,
  videoUrl: string,
) {
  let enqueued;
  try {
    enqueued = await rt.deps.resolveAndEnqueue([videoUrl], "None");
  } catch (error) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      `Couldn't queue that download: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    return;
  }

  if (enqueued.notIndexed.length > 0) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      "That link indexed but produced no video entry.",
    );
    return;
  }

  // Starting another download would collide with the paused one's partial
  // file, so the answer is where to resume it.
  if ((enqueued.paused?.length ?? 0) > 0 && enqueued.items.length === 0) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      "That video is paused in the download queue; resume it there.",
    );
    return;
  }

  // Re-key the pending entry on the URL the pipeline will actually emit.
  if (videoUrl !== canonicalUrl) {
    rt.pending.delete(canonicalUrl);
    rt.pending.set(videoUrl, entry);
  }

  const fallback = enqueued.items[0]?.queuePosition ?? 1;
  const position = queuePositionFor(rt, videoUrl, fallback);
  const size = entry.estimatedSize;
  // Flag big files up front: they take a while and will very likely come back
  // as a link rather than an upload. Neither half applies to /download, which
  // uploads nothing and is expected to take as long as it takes.
  const warning = entry.mode === "store"
    ? "\nIt stays on the server; nothing will be sent here."
    : size > rt.deps.largeFileWarnBytes
    ? `\nHeads up: this looks like ~${
      formatBytes(size)
    }, so it may take a while${
      size > entry.adapter.maxUploadBytes
        ? " and will arrive as a link rather than a file"
        : ""
    }.`
    : "";
  await editAck(
    entry,
    `Queued for download — position ${position}${warning}`,
  );
}
