import { assertEquals, assertRejects } from "std/assert/mod.ts";
import { config } from "../src/config.ts";
import {
  extractPlaylistId,
  fetchPlaylistItemsChunked,
  isChannelUrl,
  isYouTubeUrl,
  resolveChannelUploadsPlaylistId,
} from "../src/handlers/youtube-api.ts";

/** Answers each request with the next response, and records what was asked. */
async function withApi(
  responses: Array<{ status?: number; body: unknown }>,
  fn: (requests: URL[]) => Promise<void>,
) {
  const realFetch = globalThis.fetch;
  const realApi = config.youtubeApi;
  const requests: URL[] = [];
  config.youtubeApi = { mode: "apikey", apiKey: "test-key" };
  globalThis.fetch = (input) => {
    requests.push(new URL(String(input)));
    const next = responses.shift();
    if (!next) throw new Error("one request more than expected");
    return Promise.resolve(Response.json(next.body, { status: next.status }));
  };
  try {
    await fn(requests);
  } finally {
    globalThis.fetch = realFetch;
    config.youtubeApi = realApi;
  }
}

const page = (from: number, count: number, total: number, next?: string) => ({
  body: {
    nextPageToken: next,
    pageInfo: { totalResults: total, resultsPerPage: 50 },
    items: Array.from({ length: count }, (_, i) => ({
      snippet: {
        resourceId: { videoId: `v${from + i}` },
        title: `Video ${from + i}`,
        position: from + i,
        thumbnails: { default: { url: "small" }, high: { url: "large" } },
      },
      status: { privacyStatus: from + i === 1 ? "private" : "public" },
    })),
  },
});

Deno.test("youtube api - chunks run across pages without losing a video", async () => {
  await withApi([page(0, 3, 5, "next"), page(3, 2, 5)], async (requests) => {
    const chunks = [];
    for await (const chunk of fetchPlaylistItemsChunked("PL1", 2)) {
      chunks.push(chunk);
    }

    assertEquals(chunks.map((c) => c.chunkStartIndex), [1, 3, 5]);
    assertEquals(chunks.map((c) => c.totalExpected), [5, 5, 5]);
    const items = chunks.flatMap((c) => c.items).map((i) => JSON.parse(i));
    assertEquals(items.map((i) => i.id), ["v0", "v1", "v2", "v3", "v4"]);
    assertEquals(items.map((i) => i.playlist_index), [1, 2, 3, 4, 5]);
    assertEquals(items[0].thumbnail, "large");
    // A private video keeps its place, so later positions don't shift.
    assertEquals(items[1].title, "[Private video]");

    assertEquals(requests[0].searchParams.get("key"), "test-key");
    assertEquals(requests[0].searchParams.get("pageToken"), null);
    assertEquals(requests[1].searchParams.get("pageToken"), "next");
  });
});

Deno.test("youtube api - a refused request fails the listing", async () => {
  await withApi([{ status: 403, body: { error: "quota" } }], async () => {
    await assertRejects(
      () => fetchPlaylistItemsChunked("PL1", 2).next(),
      Error,
      "403",
    );
  });
});

Deno.test("youtube api - a channel id needs no request", async () => {
  await withApi([], async (requests) => {
    assertEquals(
      await resolveChannelUploadsPlaylistId(
        "https://www.youtube.com/channel/UCabc_-1/videos",
      ),
      "UUabc_-1",
    );
    assertEquals(requests.length, 0);
  });
});

Deno.test("youtube api - a handle is looked up, and a miss is null", async () => {
  const found = {
    body: {
      items: [{
        id: "UC1",
        contentDetails: { relatedPlaylists: { uploads: "UU1" } },
      }],
    },
  };
  const responses = [found, { body: {} }, { status: 500, body: {} }];
  await withApi(responses, async (requests) => {
    const resolve = () =>
      resolveChannelUploadsPlaylistId("https://www.youtube.com/@some/videos");
    assertEquals(await resolve(), "UU1");
    assertEquals(requests[0].searchParams.get("forHandle"), "some");
    assertEquals(await resolve(), null);
    assertEquals(await resolve(), null);
  });
});

Deno.test("youtube api - which links it can serve", () => {
  const id = (path: string) => extractPlaylistId(`https://youtube.com${path}`);
  assertEquals(id("/playlist?list=PLx"), "PLx");
  assertEquals(id("/watch?v=a&list=PLx"), "PLx");
  // Google closed these two to the API; yt-dlp has to fetch them.
  assertEquals(id("/playlist?list=WL"), null);
  assertEquals(id("/playlist?list=LL"), null);
  assertEquals(id("/watch?v=a"), null);
  assertEquals(extractPlaylistId("not a link"), null);

  assertEquals(isChannelUrl("https://youtube.com/@some"), true);
  assertEquals(isChannelUrl("https://youtube.com/c/some/videos"), true);
  assertEquals(isChannelUrl("https://youtube.com/watch?v=a"), false);
  assertEquals(isChannelUrl("not a link"), false);

  assertEquals(isYouTubeUrl("https://music.youtube.com/x"), true);
  assertEquals(isYouTubeUrl("https://youtu.be/a"), true);
  assertEquals(isYouTubeUrl("https://notyoutube.com/x"), false);
  assertEquals(isYouTubeUrl("https://youtube.com.evil.example/x"), false);
});
