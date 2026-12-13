import { logger } from "../logger.ts";
import { exists } from "../utils/fs.ts";
import { join } from "../utils/path.ts";
import { xPostIdWithoutIndex } from "../utils/url.ts";
import type { VideoRecord } from "./store.ts";
import type { BotRuntime, PendingSubmission } from "./runtime.ts";
import { editAck, fail, reply, settle } from "./replies.ts";

/**
 * Looks up the row listing actually produced for a URL.
 *
 * Listing stores yt-dlp's `webpage_url`, which can differ from
 * `normalizeUrl(input)`, so a direct hit is tried first and a videoId + host
 * match is the fallback.
 */
export async function resolveIndexedVideo(
  rt: BotRuntime,
  canonicalUrl: string,
): Promise<VideoRecord | null> {
  const direct = await rt.deps.store.findVideoByUrl(canonicalUrl);
  if (direct) {
    return direct;
  }

  // A multi-video X post is stored one row per video; the post URL itself
  // answers with its first video, and `resolvePostVideos` has the rest.
  const postVideos = await resolvePostVideos(rt, canonicalUrl);
  if (postVideos.length > 0) {
    return postVideos[0];
  }

  let host: string;
  let videoId: string | null;
  try {
    const parsed = new URL(canonicalUrl);
    host = parsed.hostname.replace(/^www\./, "");
    videoId = parsed.searchParams.get("v") ??
      parsed.pathname.split("/").filter(Boolean).pop() ?? null;
  } catch {
    return null;
  }

  if (!videoId) {
    return null;
  }

  const candidates = await rt.deps.store.findVideosByVideoId(videoId);
  return candidates.find((candidate) => {
    try {
      return new URL(candidate.videoUrl).hostname.replace(/^www\./, "") ===
        host;
    } catch {
      return false;
    }
  }) ?? null;
}

/**
 * Every video of a multi-video X post, in order, for a post URL that names no
 * single video. Empty for anything else, including a single-video post.
 */
export async function resolvePostVideos(
  rt: BotRuntime,
  canonicalUrl: string,
): Promise<VideoRecord[]> {
  const statusId = xPostIdWithoutIndex(canonicalUrl);
  if (!statusId) return [];
  return await rt.deps.store.findXPostVideos(statusId);
}

/** True when the row claims a download and the media file is really there. */
export async function hasFileOnDisk(
  rt: BotRuntime,
  video: VideoRecord,
): Promise<boolean> {
  if (!video.downloadStatus || !video.fileName) {
    return false;
  }
  return await exists(
    join(rt.deps.saveLocation, video.saveDirectory || "", video.fileName),
  );
}

/** Human-readable size, for warnings. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

/**
 * The line a partial download earns, or null when nothing was left out.
 *
 * It rides along in the delivery message rather than going out on its own: a
 * second message saying "some extras are missing" is a thing to read after the
 * file has already arrived, and by then the user has usually moved on.
 */
export function partialNote(
  partial: boolean | undefined,
  // Named the way the user would write them, not the way the column stores
  // them: "subtitles, thumbnail".
  missing: readonly string[] | null | undefined,
  submissionId: string,
  reason: string | null | undefined,
): string | null {
  if (!partial) {
    return null;
  }
  const which = missing && missing.length > 0 ? missing.join(", ") : null;
  return [
    reason === "rate-limited"
      ? `Got the video, but YouTube rate-limited the extras${
        which ? ` (${which})` : ""
      }.`
      : `Got the video, but the extras didn't come through${
        which ? ` (${which})` : ""
      }.`,
    `\`/sync ${submissionId}\` fetches them later.`,
  ].join("\n");
}

/**
 * The clock a reaped file is on, in the units a person would use for it.
 *
 * Spelled out rather than left as a timestamp because the only useful reading
 * of an expiry is "how long have I got", and `BOT_RETENTION_HOURS` is allowed
 * to be a fraction — 0.25 is a quarter of an hour, which as "0.25 h" would
 * read as a bug. The `/keep <link>` beside it is what makes the sentence
 * actionable rather than a warning about something unavoidable.
 */
function expiryNote(expiresAt: Date, videoUrl: string): string {
  const hours = Math.max(0, (expiresAt.getTime() - Date.now()) / 3_600_000);
  const span = hours >= 1
    ? `${Math.round(hours)} h`
    : `${Math.max(1, Math.round(hours * 60))} min`;
  return `Expires in ${span} — \`/keep ${videoUrl}\` to keep it.`;
}

/**
 * Where a video is waiting, for the "queued for download — position N" ack.
 *
 * A job that is already running reports 0, because running is not a place in
 * line; the caller's own fallback from the enqueue is the better answer then.
 */
export function queuePositionFor(
  rt: BotRuntime,
  url: string,
  fallback: number,
): number {
  const snapshot = rt.deps.getQueueSnapshot();
  const position = snapshot.find((entry) => entry.url === url)?.queuePosition;
  return position && position > 0 ? position : fallback;
}

/**
 * The link that opens the video in the player, or the one that opens it on
 * its own when the lookup fails.
 *
 * The lookup is a nicety on top of a delivery that has already succeeded, so
 * it is allowed to fail quietly: the file is uploaded, and losing the playlist
 * page it sits on is a much smaller loss than marking that upload as failed
 * and telling the user to send it again.
 */
export async function buildPlayerLink(
  rt: BotRuntime,
  videoUrl: string,
): Promise<string> {
  let playlistUrl: string | null = null;
  let page: number | null = null;
  try {
    const location = await rt.deps.locateVideo(videoUrl);
    playlistUrl = location.playlistUrl;
    page = location.page;
  } catch (error) {
    logger.warn("Could not locate the video for its player link", {
      videoUrl,
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
  return rt.deps.delivery.buildPlayerUrl(videoUrl, playlistUrl, page);
}

export async function deliverVideo(
  rt: BotRuntime,
  entry: PendingSubmission,
  canonicalUrl: string,
  video: {
    /** The canonical URL, when the caller has one; `canonicalUrl` otherwise. */
    videoUrl?: string | null;
    title?: string | null;
    fileName?: string | null;
    saveDirectory?: string | null;
    /** Set when this run produced the video but not all of its sidecars. */
    partial?: boolean;
    missingExtras?: readonly string[] | null;
    reason?: string | null;
  },
  downloadedByBot: boolean,
) {
  // One line, computed once: it goes in the upload caption, in the link
  // message and in the /download receipt alike, so the user reads it wherever
  // the file itself landed. Null for every download that got what it asked
  // for, which is why the non-partial wording below is untouched.
  const videoUrl = video.videoUrl ?? canonicalUrl;

  // Only files the bot actually fetched are ever eligible for reaping, and
  // only when retention is ephemeral. A file pulled out of an unmonitored
  // playlist is on exactly the same clock as one nobody filed anywhere, so
  // the delivery has to say so — the reaper's rule stays where it is, and the
  // user is told the one thing that lets them opt out of it.
  const expiresAt = downloadedByBot && rt.deps.retentionMode === "ephemeral"
    ? new Date(Date.now() + rt.deps.retentionHours * 3600 * 1000)
    : null;

  const notes = [
    partialNote(
      video.partial,
      video.missingExtras,
      entry.submissionId,
      video.reason,
    ),
    expiresAt ? expiryNote(expiresAt, videoUrl) : null,
  ].filter((line): line is string => line !== null);
  const withNote = (text: string) =>
    notes.length > 0 ? `${text}\n\n${notes.join("\n\n")}` : text;

  if (!video.fileName) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      "Download finished but produced no file.",
    );
    return;
  }

  if (entry.mode === "store") {
    // /download puts the file in the library and stops there. It is recorded
    // as "downloaded" rather than "delivered", which is also what keeps the
    // reaper away from it: the reaper only ever looks at delivered
    // submissions, and expiresAt stays null to say the same thing twice.
    await settle(rt, entry, canonicalUrl, {
      status: "downloaded",
      deliveryMode: "none",
      downloadedByBot,
      retention: "persistent",
      expiresAt: null,
    });
    await editAck(
      entry,
      withNote(
        `Downloaded: ${
          video.title || video.fileName
        }\nIt's on the server — /get sends it here.`,
      ),
    );
    return;
  }

  try {
    const outcome = await rt.deps.delivery.deliver({
      adapter: entry.adapter,
      to: entry.target,
      saveDirectory: video.saveDirectory || "",
      fileName: video.fileName,
      caption: withNote(video.title || video.fileName),
      forceLink: entry.mode === "link",
    });

    await settle(rt, entry, canonicalUrl, {
      status: "delivered",
      deliveryMode: outcome.mode,
      downloadedByBot,
      retention: rt.deps.retentionMode,
      expiresAt,
    });

    // Where the file can be watched, not just fetched. One lookup per
    // delivery: the same answer the web UI's own player link uses, so a
    // message and a manual click cannot open two different lists.
    // The file is already in the user's hands at this point. A lookup that
    // throws must not reach the outer catch, which would mark an uploaded
    // delivery as failed and invite a resend of work that succeeded. No
    // playlist means no player link, and that is a smaller loss.
    const playerUrl = await buildPlayerLink(rt, videoUrl);

    if (outcome.mode === "signed_url") {
      // Always say why a link came back instead of a file. The pre-download
      // estimate is frequently unavailable (yt-dlp reports -1 for x.com), so
      // this measured size is the only reliable warning the user ever gets.
      const size = outcome.sizeBytes > 0
        ? formatBytes(outcome.sizeBytes)
        : "unknown size";
      const why = outcome.reason === "too_large"
        ? `That's ${size} — too big to upload here (limit ${
          formatBytes(entry.adapter.maxUploadBytes)
        }), so here's a download link instead.`
        : outcome.reason === "upload_failed"
        ? `Upload failed, so here's a download link instead (${size}).`
        : `Download link (${size}).`;
      // A link is the result itself, like an uploaded file, so it goes out as
      // a new message that notifies. Editing the ack would deliver it without
      // a sound or a banner, and Telegram never notifies for edits.
      // The ack is closed out so it doesn't stay on "Downloading…"; if the new
      // message can't be sent, the link goes into the ack so it isn't lost.
      const text = withNote(`${why}\n${outcome.url}\n\nWatch it: ${playerUrl}`);
      const sent = await reply(entry.adapter, entry.target, text, {
        notify: true,
      });
      await editAck(
        entry,
        sent ? `${video.title || "Done"}: link below.` : text,
      );
    } else {
      await editAck(
        entry,
        withNote(`${video.title || "Done"}\n\nWatch it: ${playerUrl}`),
      );
    }
  } catch (error) {
    await fail(
      rt,
      entry,
      canonicalUrl,
      `Couldn't deliver that file: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }
}
