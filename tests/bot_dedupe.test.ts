import { assert, assertEquals, assertStringIncludes } from "std/assert/mod.ts";
import { createBotCore } from "../src/bot/core.ts";
import type { BotStore, VideoRecord } from "../src/bot/store.ts";
import type {
  BotAdapter,
  IncomingMessage,
  MessageRef,
} from "../src/bot/types.ts";
import { createEventBus } from "../src/events.ts";

const CHAT = "1391594622";
const URL = "https://www.youtube.com/watch?v=abc123";

interface Harness {
  handle: (text: string) => Promise<void>;
  calls: {
    listing: string[];
    enqueue: string[];
    delivered: { fileName: string; downloadedByBot: boolean }[];
  };
  submissionUpdates: Record<string, unknown>[];
  sent: string[];
  /** Every edit, in order: the ack's and the post list's alike. */
  edits: string[];
  events: ReturnType<typeof createEventBus>;
}

/**
 * Cores built by harness() inside the current withSaveDir block.
 *
 * Tests that leave a submission unresolved leave its watchdog timer armed, and
 * Deno's leak detector fails the test for it. unsubscribe() is what the service
 * calls on shutdown and is what clears them, so every core is torn down that
 * same way once its test is done.
 */
const liveCores: { unsubscribe: () => void }[] = [];

/**
 * Builds a core with a fake store, so the dedupe tiers can be asserted without
 * a database.
 *
 * @param video - The row the store should report, or null for "not indexed"
 * @param saveLocation - Where hasFileOnDisk will look
 */
function harness(
  video: VideoRecord | null,
  saveLocation: string,
  postVideos: VideoRecord[] = [],
  /** Set when `video` is a whole post stored as one row (pre-split). */
  collapsed = false,
): Harness {
  const calls: Harness["calls"] = { listing: [], enqueue: [], delivered: [] };
  // The per-video rows of a multi-video X post exist once it has been listed.
  const indexedPost = () => (calls.listing.length > 0 ? postVideos : []);
  const submissionUpdates: Record<string, unknown>[] = [];
  const sent: string[] = [];
  const edits: string[] = [];
  const events = createEventBus();

  const ref: MessageRef = {
    platform: "telegram",
    chatId: CHAT,
    messageId: "1",
  };
  const adapter: BotAdapter = {
    platform: "telegram",
    maxUploadBytes: 50_000_000,
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    sendText: (_to, text) => {
      sent.push(text);
      return Promise.resolve(ref);
    },
    editText: (_ref, text) => {
      edits.push(text);
      return Promise.resolve();
    },
    sendFile: () => Promise.resolve(ref),
  };

  const store: BotStore = {
    createSubmission: () => Promise.resolve({ id: "sub-1" }),
    updateSubmission: (_id, fields) => {
      submissionUpdates.push(fields);
      return Promise.resolve();
    },
    findVideoByUrl: (videoUrl) =>
      Promise.resolve(
        video && video.videoUrl === videoUrl
          ? video
          : indexedPost().find((v) => v.videoUrl === videoUrl) ?? null,
      ),
    findVideosByVideoId: () => Promise.resolve([]),
    findXPostVideos: () => Promise.resolve(indexedPost()),
    isCollapsedPostRow: (videoUrl) =>
      Promise.resolve(collapsed && video?.videoUrl === videoUrl),
    listSubmissions: () => Promise.resolve([]),
    searchVideos: () => Promise.resolve([]),
    findPlaylistByUrl: () => Promise.resolve(null),
    listPlaylists: () => Promise.resolve([]),
    listPlaylistVideos: () => Promise.resolve({ total: 0, items: [] }),
    findSubmissionByPrefix: () => Promise.resolve(null),
    findSubmissionByUrl: () => Promise.resolve(null),
    purgeVideoFiles: () => Promise.resolve(true),
    listUnsettledSubmissions: () => Promise.resolve([]),
    listActiveChatsSince: () => Promise.resolve([]),
    getLastSeenAt: () => Promise.resolve(null),
    touchLastSeenAt: () => Promise.resolve(),
    keepSubmissionsByUrl: () => Promise.resolve(0),
    markSubmissionsReapedByUrl: () => Promise.resolve(0),
  };

  const core = createBotCore({
    adapters: [adapter],
    events,
    delivery: {
      deliver: (req: { fileName: string }) => {
        calls.delivered.push({
          fileName: req.fileName,
          downloadedByBot: false,
        });
        return Promise.resolve({ mode: "upload" as const });
      },
      buildSignedUrl: () => "https://example.test/f",
      buildPlayerUrl: (videoUrl: string) =>
        `https://example.test/watch?v=${videoUrl}`,
    } as unknown as Parameters<typeof createBotCore>[0]["delivery"],
    listItemsConcurrently: (items) => {
      calls.listing.push(items[0].url);
      return Promise.resolve([{ url: items[0].url, status: "completed" }]);
    },
    resolveAndEnqueue: (urls) => {
      calls.enqueue.push(...urls);
      return Promise.resolve({
        items: urls.map((url, index) => ({ url, queuePosition: index + 1 })),
        notIndexed: [],
      });
    },
    getQueueSnapshot: () => [],
    getListingQueueDepth: () => 0,
    setPlaylistMonitoring: () => Promise.resolve(),
    cancelDownload: () => "not-found" as const,
    cancelListing: () => "not-found" as const,
    locateVideo: () => Promise.resolve({ playlistUrl: null, page: null }),
    syncExtras: () =>
      Promise.resolve({
        url: "",
        status: "unchanged" as const,
        recovered: [],
        stillMissing: [],
        reason: null,
      }),
    store,
    normalizeUrl: (url: string) => url,
    isPlaylistUrl: () => false,
    allowedChatIds: [CHAT],
    maxPendingPerChat: 5,
    retentionMode: "ephemeral",
    retentionHours: 24,
    saveLocation,
    chunkSize: 10,
    largeFileWarnBytes: 104857600,
  });

  const message = (text: string): IncomingMessage => ({
    platform: "telegram",
    chatId: CHAT,
    messageId: "10",
    text,
  });

  liveCores.push(core);
  // What the service does at start; the post-list tests drive the bus.
  core.subscribe();

  return {
    handle: (text: string) => core.handleMessage(message(text)),
    calls,
    submissionUpdates,
    sent,
    edits,
    events,
  };
}

async function withSaveDir(
  fn: (saveLocation: string) => Promise<void>,
  withFile = false,
) {
  const dir = await Deno.makeTempDir();
  if (withFile) {
    await Deno.writeFile(`${dir}/video.mp4`, new Uint8Array(8));
  }
  try {
    await fn(dir);
  } finally {
    let core = liveCores.pop();
    while (core) {
      core.unsubscribe();
      core = liveCores.pop();
    }
    await Deno.remove(dir, { recursive: true });
  }
}

const downloadedVideo: VideoRecord = {
  videoUrl: URL,
  videoId: "abc123",
  title: "A video",
  downloadStatus: true,
  fileName: "video.mp4",
  saveDirectory: "",
  approximateSize: 1024,
};

Deno.test("dedupe tier 1 - downloaded and on disk skips listing and enqueue", async () => {
  await withSaveDir(async (saveLocation) => {
    const h = harness(downloadedVideo, saveLocation);
    await h.handle(URL);

    // The whole point: no yt-dlp process of any kind is spawned.
    assertEquals(h.calls.listing, []);
    assertEquals(h.calls.enqueue, []);
    assertEquals(h.calls.delivered.length, 1);
  }, true);
});

Deno.test("dedupe tier 1 - re-delivery records downloadedByBot=false", async () => {
  await withSaveDir(async (saveLocation) => {
    const h = harness(downloadedVideo, saveLocation);
    await h.handle(URL);

    const delivered = h.submissionUpdates.find((u) => u.status === "delivered");
    // The reaper must never delete a file the bot did not fetch.
    assertEquals(delivered?.downloadedByBot, false);
    assertEquals(delivered?.expiresAt, null);
  }, true);
});

Deno.test("dedupe tier 2 - indexed but not downloaded enqueues without listing", async () => {
  await withSaveDir(async (saveLocation) => {
    const h = harness(
      { ...downloadedVideo, downloadStatus: false, fileName: null },
      saveLocation,
    );
    await h.handle(URL);

    assertEquals(h.calls.listing, []);
    assertEquals(h.calls.enqueue, [URL]);
  });
});

Deno.test("dedupe tier 2 - a row whose file vanished is re-downloaded, not re-indexed", async () => {
  await withSaveDir(async (saveLocation) => {
    // downloadStatus is true but the file is missing from disk.
    const h = harness(downloadedVideo, saveLocation);
    await h.handle(URL);

    assertEquals(h.calls.listing, []);
    assertEquals(h.calls.enqueue, [URL]);
    assertEquals(h.calls.delivered, []);
  });
});

Deno.test("dedupe tier 3 - an unknown URL is indexed then enqueued", async () => {
  await withSaveDir(async (saveLocation) => {
    const h = harness(null, saveLocation);
    await h.handle(URL);

    assertEquals(h.calls.listing, [URL]);
    // No row is ever produced by the fake store, so it fails at re-resolve.
    assertEquals(h.calls.enqueue, []);
  });
});

Deno.test("dedupe tier 3 - listing that yields no row fails with a clear reason", async () => {
  await withSaveDir(async (saveLocation) => {
    const h = harness(null, saveLocation);
    await h.handle(URL);

    const failed = h.submissionUpdates.find((u) => u.status === "failed");
    assertEquals(
      failed?.errorMessage,
      "That link indexed but produced no video entry.",
    );
  });
});

Deno.test("dedupe - the same URL twice in flight is rejected once", async () => {
  await withSaveDir(async (saveLocation) => {
    const h = harness(
      { ...downloadedVideo, downloadStatus: false, fileName: null },
      saveLocation,
    );
    // The first submission stays pending (nothing resolves the download), so
    // the second must be turned away rather than double-queued.
    const first = h.handle(URL);
    await h.handle(URL);
    await first;

    assertEquals(h.calls.enqueue.length, 1);
    assertEquals(h.sent.includes("That one is already in progress."), true);
  });
});

Deno.test("multi-video X post - one message lists every video and all are queued", async () => {
  // A four-video post used to be stored as one row and fetched once; the bot
  // then sent that one file. Now it answers with the list instead.
  const post = "https://x.com/someone/status/2132038276970406214";
  const videos: VideoRecord[] = [1, 2, 3, 4].map((n) => ({
    videoUrl: `${post}/video/${n}`,
    videoId: `media-${n}`,
    title: `post #${n}`,
    downloadStatus: false,
    fileName: null,
    saveDirectory: "",
    approximateSize: 1024,
  }));
  await withSaveDir(async (saveLocation) => {
    const h = harness(null, saveLocation, videos);
    await h.handle(post);

    assertEquals(h.calls.listing, [post]);
    assertEquals(h.calls.enqueue, videos.map((v) => v.videoUrl));
    assertEquals(h.calls.delivered, []);
    const list = h.sent.find((text) =>
      text.startsWith("This post has 4 videos")
    );
    assert(list !== undefined, "the bot must send the list");
    for (const video of videos) {
      assertStringIncludes(
        list,
        `https://example.test/watch?v=${video.videoUrl}`,
      );
      assertStringIncludes(list, video.title);
    }
    const settled = h.submissionUpdates.find((u) => u.status === "downloaded");
    assertEquals(settled?.canonicalUrl, `${post}/video/1`);
  });
});

Deno.test("multi-video X post - a row stored before the split is indexed again, not sent", async () => {
  // What listing used to write: the whole post as one row, holding the last
  // video, with that video's file on disk.
  const post = "https://x.com/someone/status/2132038276970406214";
  const videos: VideoRecord[] = [1, 2, 3, 4].map((n) => ({
    videoUrl: `${post}/video/${n}`,
    videoId: `media-${n}`,
    title: `post #${n}`,
    downloadStatus: false,
    fileName: null,
    saveDirectory: "",
    approximateSize: 1024,
  }));
  const collapsedRow: VideoRecord = {
    ...downloadedVideo,
    videoUrl: post,
    title: "post #4",
  };
  await withSaveDir(async (saveLocation) => {
    const h = harness(collapsedRow, saveLocation, videos, true);
    await h.handle(post);

    assertEquals(h.calls.delivered, [], "the stale file must not be sent");
    assertEquals(h.calls.listing, [post]);
    assertEquals(h.calls.enqueue, videos.map((v) => v.videoUrl));
    assert(h.sent.some((text) => text.startsWith("This post has 4 videos")));
  }, true);
});

function postVideos(post: string, count: number): VideoRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    videoUrl: `${post}/video/${i + 1}`,
    videoId: `media-${i + 1}`,
    title: `post #${i + 1}`,
    downloadStatus: false,
    fileName: null,
    saveDirectory: "",
    approximateSize: 1024,
  }));
}

/** Lets the bus listeners' unawaited edits land. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

Deno.test("multi-video X post - the list is edited once every video is downloaded", async () => {
  const post = "https://x.com/someone/status/2132038276970406214";
  const videos = postVideos(post, 2);
  await withSaveDir(async (saveLocation) => {
    const h = harness(null, saveLocation, videos);
    await h.handle(post);
    const listEdits = () =>
      h.edits.filter((text) => text.startsWith("This post has"));
    assertEquals(listEdits(), [], "nothing finished yet, nothing to edit");
    assertStringIncludes(h.sent.at(-1)!, "This message updates as they finish");

    h.events.emit("download-done", {
      url: videos[0].videoUrl,
      saveDirectory: "",
    });
    await flush();
    const midway = listEdits().at(-1)!;
    assertStringIncludes(midway, "1. ✅ post #1");
    assertStringIncludes(midway, "2. ⏳ post #2");
    assertStringIncludes(
      midway,
      "1 of 2 on the server so far; 1 still downloading.",
    );

    h.events.emit("download-done", {
      url: videos[1].videoUrl,
      saveDirectory: "",
    });
    await flush();
    const final = listEdits().at(-1)!;
    assertStringIncludes(final, "2. ✅ post #2");
    assertStringIncludes(
      final,
      "All 2 are on the server; every link plays now.",
    );
    // The links survive the edit.
    for (const video of videos) {
      assertStringIncludes(
        final,
        `https://example.test/watch?v=${video.videoUrl}`,
      );
    }

    // Done: a late event for the same video edits nothing more.
    const count = h.edits.length;
    h.events.emit("download-done", {
      url: videos[1].videoUrl,
      saveDirectory: "",
    });
    await flush();
    assertEquals(h.edits.length, count);
  });
});

Deno.test("multi-video X post - a failed download is shown on the list with its reason", async () => {
  const post = "https://x.com/someone/status/2132038276970406214";
  const videos = postVideos(post, 3);
  await withSaveDir(async (saveLocation) => {
    const h = harness(null, saveLocation, videos);
    await h.handle(post);
    const listEdits = () =>
      h.edits.filter((text) => text.startsWith("This post has"));

    h.events.emit("download-failed", {
      url: videos[1].videoUrl,
      error: "Process exited with code 1",
    });
    await flush();
    const early = listEdits().at(-1)!;
    assertStringIncludes(
      early,
      "2. ❌ post #2\nFailed: Process exited with code 1",
    );
    assertStringIncludes(
      early,
      "0 of 3 on the server so far, 1 failed; 2 still downloading.",
    );

    h.events.emit("download-done", {
      url: videos[0].videoUrl,
      saveDirectory: "",
    });
    h.events.emit("download-done", {
      url: videos[2].videoUrl,
      saveDirectory: "",
    });
    await flush();
    const final = listEdits().at(-1)!;
    assertStringIncludes(final, "1. ✅ post #1");
    assertStringIncludes(final, "3. ✅ post #3");
    assertStringIncludes(
      final,
      "2 of 3 on the server, 1 failed. Send the post again to retry the 1 missing.",
    );
  });
});

Deno.test(
  "multi-video X post - a video already on the server is not waited on",
  async () => {
    const post = "https://x.com/someone/status/2132038276970406214";
    const videos = postVideos(post, 2);
    videos[0] = { ...videos[0], downloadStatus: true, fileName: "video.mp4" };
    await withSaveDir(async (saveLocation) => {
      const h = harness(null, saveLocation, videos);
      await h.handle(post);
      assertEquals(h.calls.enqueue, [videos[1].videoUrl]);
      assertStringIncludes(
        h.sent.at(-1)!,
        "Downloading the 1 not on the server yet",
      );

      h.events.emit("download-done", {
        url: videos[1].videoUrl,
        saveDirectory: "",
      });
      await flush();
      const lists = h.edits.filter((text) => text.startsWith("This post has"));
      const final = lists.at(-1)!;
      assertStringIncludes(final, "1. ✅ post #1");
      assertStringIncludes(final, "All 2 are on the server");
    }, true);
  },
);
