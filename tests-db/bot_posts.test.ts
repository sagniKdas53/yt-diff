/**
 * The bot's lookups for multi-video X posts, against a real Postgres.
 *
 * Needs Docker; see support.ts.
 */
import { assertEquals } from "std/assert/mod.ts";
import { closeTest, dbTest } from "./support.ts";

const { VideoMetadata } = await import("../src/db/models.ts");
const { createSequelizeBotStore } = await import("../src/bot/store.ts");

const POST = "https://x.com/some_one/status/2132038276970406214";

async function addVideo(videoUrl: string, raw: Record<string, unknown> = {}) {
  const now = new Date();
  await VideoMetadata.unscoped().create(
    {
      videoUrl,
      videoId: videoUrl.split("/").pop(),
      title: `video at ${videoUrl}`,
      approximateSize: -1,
      downloadStatus: false,
      isAvailable: true,
      raw_metadata: raw,
      createdAt: now,
      updatedAt: now,
    } as never,
  );
}

dbTest(
  "bot posts db - findXPostVideos returns the post's videos in order",
  async () => {
    // Inserted out of order, and past 9 so a text sort would get it wrong.
    for (const n of [10, 2, 1, 3]) {
      await addVideo(`${POST}/video/${n}`);
    }
    // Not videos of this post: another post whose id starts the same way, a
    // photo link, and the bare post.
    await addVideo(
      "https://x.com/some_one/status/21320382769704062149/video/1",
    );
    await addVideo(`${POST}/photo/1`);
    await addVideo(POST);

    const store = createSequelizeBotStore();
    const videos = await store.findXPostVideos("2132038276970406214");
    assertEquals(
      videos.map((video) => video.videoUrl),
      [1, 2, 3, 10].map((n) => `${POST}/video/${n}`),
    );
    assertEquals(await store.findXPostVideos("1111111111111111111"), []);
  },
);

dbTest(
  "bot posts db - isCollapsedPostRow tells a pre-split post from a video",
  async () => {
    // What listing wrote before the split: the post's URL, holding the last
    // entry's line.
    await addVideo(POST, {
      webpage_url: POST,
      playlist_index: 4,
      n_entries: 4,
      playlist_count: 4,
    });
    // A post with one video: the same URL shape, no playlist fields.
    const single = "https://x.com/some_one/status/1";
    await addVideo(single, { webpage_url: single });
    // One video of a split post.
    await addVideo(`${POST}/video/2`, {
      webpage_url: POST,
      playlist_index: 2,
      n_entries: 4,
    });

    const store = createSequelizeBotStore();
    assertEquals(await store.isCollapsedPostRow(POST), true);
    assertEquals(await store.isCollapsedPostRow(single), false);
    assertEquals(await store.isCollapsedPostRow(`${POST}/video/2`), false);
    assertEquals(
      await store.isCollapsedPostRow("https://x.com/nobody/status/9"),
      false,
    );
  },
);

closeTest("bot posts db - close the connection");
