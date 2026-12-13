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
 * - "paused"    a download of it is paused in the drawer, so none was queued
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
  const progressed = videos.some((video) =>
    video.state === "done" || video.state === "failed"
  );
  const marked = progressed || stoppedTracking;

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
  const waiting = videos.filter((video) => !isSettled(video)).length;

  let footer = queueNote;
  if (stoppedTracking) {
    footer = `\n\n${onServer} of ${total} on the server` +
      `${failed > 0 ? `, ${failed} failed` : ""}. Stopped tracking ` +
      `the ${waiting} still downloading after ${
        POST_WATCH_MS / 3_600_000
      } hours; send the post again to check on them.`;
  } else if (progressed && waiting > 0) {
    footer = `\n\n${onServer} of ${total} on the server so far` +
      `${failed > 0 ? `, ${failed} failed` : ""}; ` +
      `${waiting} still downloading.`;
  } else if (progressed && failed === 0 && onServer === total) {
    footer = `\n\nAll ${total} are on the server; every link plays now.`;
  } else if (progressed) {
    footer = `\n\n${onServer} of ${total} on the server` +
      `${failed > 0 ? `, ${failed} failed` : ""}. ` +
      `Send the post again to retry the ${total - onServer} missing.`;
  }

  return `This post has ${total} videos:\n\n${lines.join("\n\n")}${footer}`;
}

/** Starts tracking a post's queued downloads. Nothing is sent yet. */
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
    void editPostList(
      watch,
      renderPostList(watch.videos, watch.queueNote, true),
    );
  }, POST_WATCH_MS);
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
  await editPostList(watch, renderPostList(watch.videos, watch.queueNote));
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

  for (const watch of watches) {
    for (const video of watch.videos) {
      if (video.videoUrl !== videoUrl || video.state !== "queued") continue;
      if (outcome.ok) {
        video.state = "done";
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
      await editPostList(watch, renderPostList(watch.videos, watch.queueNote));
    }
  }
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

function unwatch(rt: BotRuntime, watch: PostWatch): void {
  if (watch.timer !== null) {
    clearTimeout(watch.timer);
    watch.timer = null;
  }
  for (const video of watch.videos) {
    const watches = rt.postWatches.get(video.videoUrl);
    if (!watches) continue;
    watches.delete(watch);
    if (watches.size === 0) {
      rt.postWatches.delete(video.videoUrl);
    }
  }
}

async function editPostList(watch: PostWatch, rawText: string): Promise<void> {
  const text = clip(rawText);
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
}
