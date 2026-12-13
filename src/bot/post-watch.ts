import { logger } from "../logger.ts";
import { clip } from "./replies.ts";
import type { BotRuntime } from "./runtime.ts";
import type { BotAdapter, DeliveryTarget, MessageRef } from "./types.ts";

/**
 * Where one video of a multi-video post stands.
 *
 * - "on-server" its file was already there when the post was sent
 * - "queued"    a download was queued for it and has not finished
 * - "done"      that download finished
 * - "failed"    that download failed; `error` says why
 * - "paused"    a download of it is paused in the drawer, so none was queued;
 *               it is not waited on, but a resume that finishes still counts
 */
export type PostVideoState =
  | "on-server"
  | "queued"
  | "done"
  | "failed"
  | "paused";

export interface PostVideo {
  videoUrl: string;
  title: string;
  /** The yt-diff player link the list shows for it. */
  link: string;
  state: PostVideoState;
  error?: string;
}

/**
 * The list message the bot sent for a multi-video post, kept so it can be
 * edited as the post's downloads finish.
 *
 * Only in memory: a restart drops it, and the message then keeps saying the
 * videos are downloading. Each link still plays once its file is there.
 */
export interface PostWatch {
  adapter: BotAdapter;
  target: DeliveryTarget;
  /** Null until the list is sent, and for good if sending it failed. */
  ref: MessageRef | null;
  videos: PostVideo[];
  /** The note under the list as first sent; kept until a download finishes. */
  queueNote: string;
  /** Text of the last send or edit, so an unchanged edit is not sent. */
  lastText: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** Set once tracking gave up; the message then says so. */
  stopped: boolean;
  /** The edit in flight, so the next one waits its turn. */
  editing: Promise<void>;
}

/**
 * How long a post's list keeps being updated.
 *
 * A download that never reports back would otherwise hold its watch forever.
 * The download queue can be long, so this is generous; past it the message
 * says it stopped tracking rather than going quiet.
 */
export const POST_WATCH_MS = 12 * 60 * 60 * 1000;

const MARK: Record<PostVideoState, string> = {
  "on-server": "✅",
  done: "✅",
  failed: "❌",
  queued: "⏳",
  paused: "⏸",
};

function isSettled(video: PostVideo): boolean {
  return video.state !== "queued";
}

function isOnServer(video: PostVideo): boolean {
  return video.state === "on-server" || video.state === "done";
}

/**
 * The list message, as first sent and as edited later.
 *
 * Before anything has finished it is the plain list with a note on what is
 * being downloaded. Once a download finishes, every line gets a mark and the
 * note says how far the post has got; when nothing is left to wait for, it
 * says whether every video made it, and how to retry the ones that did not.
 *
 * @param queueNote - The note on the first send: what was queued, or why
 *   nothing could be
 */
export function renderPostList(
  videos: PostVideo[],
  queueNote: string,
  stoppedTracking = false,
): string {
  // Anything past "on the server" or "queued" is news the plain list can't
  // carry: a finish, a failure, or a pause that no download will ever end.
  const marked = stoppedTracking ||
    videos.some((video) =>
      video.state !== "on-server" && video.state !== "queued"
    );

  const lines = videos.map((video, index) => {
    const head = `${index + 1}. ${marked ? `${MARK[video.state]} ` : ""}${
      video.title || video.videoUrl
    }`;
    const detail = !marked
      ? ""
      : video.state === "failed"
      ? `\nFailed: ${video.error ?? "unknown reason"}`
      : video.state === "paused"
      ? "\nPaused in the download queue; resume it there."
      : "";
    return `${head}${detail}\n${video.link}`;
  });

  const total = videos.length;
  const onServer = videos.filter(isOnServer).length;
  const failed = videos.filter((video) => video.state === "failed").length;
  const paused = videos.filter((video) => video.state === "paused").length;
  const waiting = videos.filter((video) => !isSettled(video)).length;
  const tally = (soFar: boolean) =>
    `${onServer} of ${total} on the server${soFar ? " so far" : ""}` +
    `${failed > 0 ? `, ${failed} failed` : ""}` +
    `${paused > 0 ? `, ${paused} paused` : ""}`;

  let footer = queueNote;
  if (stoppedTracking) {
    footer = `\n\n${tally(false)}. Stopped tracking the ${waiting} still ` +
      `downloading after ${
        POST_WATCH_MS / 3_600_000
      } hours; send the post again to check on them.`;
  } else if (marked && waiting > 0) {
    footer = `\n\n${tally(true)}; ${waiting} still downloading.`;
  } else if (marked && onServer === total) {
    footer = `\n\nAll ${total} are on the server; every link plays now.`;
  } else if (marked) {
    footer = `\n\n${tally(false)}.` +
      `${
        failed > 0 ? ` Send the post again to retry the ${failed} failed.` : ""
      }` +
      `${paused > 0 ? " Resume the paused in the download queue." : ""}`;
  }

  return `This post has ${total} videos:\n\n${lines.join("\n\n")}${footer}`;
}

/**
 * Starts tracking a post's queued downloads. Nothing is sent yet.
 *
 * Called before the downloads are queued: one already running can finish
 * while that call is still looking rows up, and its event has to find the
 * watch. `reconcilePost` then marks what the queue turned away.
 */
export function watchPost(
  rt: BotRuntime,
  watch: PostWatch,
): void {
  const queued = watch.videos.filter((video) => video.state === "queued");
  if (queued.length === 0) {
    return;
  }
  for (const video of queued) {
    let watches = rt.postWatches.get(video.videoUrl);
    if (!watches) {
      watches = new Set();
      rt.postWatches.set(video.videoUrl, watches);
    }
    watches.add(watch);
  }
  watch.timer = setTimeout(() => {
    watch.timer = null;
    unwatch(rt, watch);
    watch.stopped = true;
    void editPostList(watch);
  }, POST_WATCH_MS);
}

/**
 * Applies what queueing the downloads reported, to the videos that are still
 * waiting. A video whose download already finished or failed in the meantime
 * keeps that outcome.
 */
export function reconcilePost(
  rt: BotRuntime,
  watch: PostWatch,
  outcome: (video: PostVideo) => Pick<PostVideo, "state" | "error"> | null,
): void {
  for (const video of watch.videos) {
    if (video.state !== "queued") continue;
    const next = outcome(video);
    if (!next) continue;
    video.state = next.state;
    video.error = next.error;
    // A paused one stays tracked: resumed, it can still finish while the
    // others download. A failed one has nothing left to report.
    if (next.state === "failed") {
      dropVideo(rt, watch, video.videoUrl);
    }
  }
  if (watch.videos.every(isSettled)) {
    unwatch(rt, watch);
  }
}

/**
 * Hands the watch the message it should edit, once the list is sent.
 *
 * A download can finish while the list is still being sent, so anything that
 * changed in the meantime is written straight away.
 */
export async function attachPostMessage(
  rt: BotRuntime,
  watch: PostWatch,
  ref: MessageRef | null,
  sentText: string,
): Promise<void> {
  watch.ref = ref;
  watch.lastText = clip(sentText);
  if (!ref) {
    // Nothing to edit; tracking it would only hold the timer.
    unwatch(rt, watch);
    return;
  }
  await editPostList(watch);
}

/**
 * Records a finished or failed download against every post list waiting on
 * it, and edits those lists.
 *
 * The list is edited on every finish, not only the last: a post's downloads
 * can be hours apart, and a failure is worth seeing when it happens.
 */
export async function onPostVideoSettled(
  rt: BotRuntime,
  videoUrl: string,
  outcome: { ok: true } | { ok: false; error?: string },
): Promise<void> {
  const watches = rt.postWatches.get(videoUrl);
  if (!watches) {
    return;
  }
  rt.postWatches.delete(videoUrl);

  const edits: Promise<void>[] = [];
  for (const watch of watches) {
    for (const video of watch.videos) {
      if (video.videoUrl !== videoUrl) continue;
      if (video.state !== "queued" && video.state !== "paused") continue;
      if (outcome.ok) {
        video.state = "done";
        video.error = undefined;
      } else {
        video.state = "failed";
        video.error = outcome.error;
      }
    }
    if (watch.videos.every(isSettled)) {
      unwatch(rt, watch);
    }
    // Not sent yet: attachPostMessage writes the latest state once it is.
    if (watch.ref) {
      edits.push(editPostList(watch));
    }
  }
  await Promise.all(edits);
}

/** Drops every watch, for shutdown. Nothing is edited. */
export function clearPostWatches(rt: BotRuntime): void {
  for (const watches of rt.postWatches.values()) {
    for (const watch of watches) {
      if (watch.timer !== null) {
        clearTimeout(watch.timer);
        watch.timer = null;
      }
    }
  }
  rt.postWatches.clear();
}

function dropVideo(rt: BotRuntime, watch: PostWatch, videoUrl: string): void {
  const watches = rt.postWatches.get(videoUrl);
  if (!watches) return;
  watches.delete(watch);
  if (watches.size === 0) {
    rt.postWatches.delete(videoUrl);
  }
}

function unwatch(rt: BotRuntime, watch: PostWatch): void {
  if (watch.timer !== null) {
    clearTimeout(watch.timer);
    watch.timer = null;
  }
  for (const video of watch.videos) {
    dropVideo(rt, watch, video.videoUrl);
  }
}

/**
 * Writes the watch's current state into its message.
 *
 * Edits to one message run one at a time, and each renders the state as it
 * is when its turn comes. Two downloads finishing together would otherwise
 * race two requests to Telegram, and an older "still downloading" edit
 * landing last would overwrite the final one for good.
 */
function editPostList(watch: PostWatch): Promise<void> {
  watch.editing = watch.editing.then(async () => {
    const text = clip(
      renderPostList(watch.videos, watch.queueNote, watch.stopped),
    );
    if (!watch.ref || text === watch.lastText) {
      return;
    }
    watch.lastText = text;
    try {
      await watch.adapter.editText(watch.ref, text);
    } catch (error) {
      // Best effort, like every other edit: the downloads themselves are fine.
      logger.debug("Bot failed to update a post's video list", {
        chatId: watch.target.chatId,
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  });
  return watch.editing;
}
