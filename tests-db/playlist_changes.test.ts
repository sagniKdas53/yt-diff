/**
 * Deleting, unlinking and re-indexing playlists, against a real Postgres and a
 * real folder. These are the requests that can lose somebody's files.
 *
 * Needs Docker; see support.ts.
 */
import { assertEquals } from "std/assert/mod.ts";
import {
  call,
  closeTest,
  count,
  dbTest,
  END_PLAYLIST,
  MIXED_PLAYLIST,
  quote,
  rows,
} from "./support.ts";

const { config } = await import("../src/config.ts");
const { PlaylistMetadata, VideoMetadata } = await import(
  "../src/db/models.ts"
);
const { createMutationHandlers } = await import(
  "../src/handlers/playlists/mutations.ts"
);
const { exists } = await import("../src/utils/fs.ts");

const [M1, M2] = [1, 2].map((n) => `https://match.example/v/m${n}`);

// deno-lint-ignore no-explicit-any
const emitted: Array<{ event: string; payload: any }> = [];
// deno-lint-ignore no-explicit-any
const listed: any[][] = [];
let listing: () => Promise<Array<{ status: string }>> = () =>
  Promise.resolve([]);

const handlers = createMutationHandlers({
  // deno-lint-ignore no-explicit-any
  listItemsConcurrently: ((...args: any[]) => {
    listed.push(args);
    return listing();
    // deno-lint-ignore no-explicit-any
  }) as any,
  // deno-lint-ignore no-explicit-any
  safeEmit: (event: string, payload: any) => emitted.push({ event, payload }),
});

const deletePlaylist = (playListUrl: string, flags = {}) =>
  call(handlers.processDeletePlaylistRequest, { playListUrl, ...flags });
const deleteVideos = (fields: Record<string, unknown>) =>
  call(handlers.processDeleteVideosRequest, {
    playListUrl: END_PLAYLIST,
    ...fields,
  });

const playlists = () => count("SELECT count(*) AS n FROM playlist_metadata");
const videos = () => count("SELECT count(*) AS n FROM video_metadata");
const mappings = (url = END_PLAYLIST) =>
  count(
    `SELECT count(*) AS n FROM playlist_video_mappings
     WHERE "playlistUrl" = ${quote(url)}`,
  );

/** Saves `m1` and `m2` into the End playlist's folder in a fresh library. */
async function withSavedVideos(fn: (root: string) => Promise<void>) {
  const saved = config.saveLocation;
  const root = await Deno.makeTempDir();
  config.saveLocation = root;
  try {
    await Deno.mkdir(`${root}/match-me`);
    await Deno.writeTextFile(`${root}/keep.txt`, "x");
    for (const [name, videoUrl] of [["m1.mp4", M1], ["m2.mp4", M2]]) {
      await Deno.writeTextFile(`${root}/match-me/${name}`, "x");
      await VideoMetadata.update(
        { downloadStatus: true, fileName: name, saveDirectory: "match-me" },
        { where: { videoUrl } },
      );
    }
    await fn(root);
  } finally {
    config.saveLocation = saved;
    await Deno.remove(root, { recursive: true });
  }
}

dbTest("delete playlist - the list closes up behind it", async () => {
  const order = () =>
    rows<{ url: string; at: number }>(
      `SELECT "playlistUrl" AS url, "sortOrder" AS at FROM playlist_metadata
       WHERE "sortOrder" >= 0 ORDER BY "sortOrder"`,
    );
  const before = await order();
  const gone = before[3];

  const { status } = await deletePlaylist(gone.url, { deletePlaylist: true });

  assertEquals(status, 200);
  assertEquals(
    await order(),
    before.filter((p) => p !== gone).map(({ url, at }) => ({
      url,
      at: at > gone.at ? at - 1 : at,
    })),
  );
});

dbTest("delete playlist - one the filing job made moves nothing", async () => {
  await PlaylistMetadata.update({ sortOrder: -1 }, {
    where: { playlistUrl: END_PLAYLIST },
  });
  const sum = () =>
    count(
      `SELECT sum("sortOrder") AS n FROM playlist_metadata
       WHERE "sortOrder" >= 0`,
    );
  const before = await sum();
  await deletePlaylist(END_PLAYLIST, { deletePlaylist: true });
  assertEquals(await sum(), before);
});

dbTest("delete playlist - what it refuses changes nothing", async () => {
  const before = await playlists();
  const all = {
    deletePlaylist: true,
    deleteAllVideosInPlaylist: true,
    cleanUp: true,
  };
  assertEquals((await deletePlaylist("None", all)).status, 400);
  assertEquals((await deletePlaylist("https://none.example", all)).status, 404);
  const nothing = await deletePlaylist(END_PLAYLIST);
  assertEquals([nothing.status, nothing.body.deletePlaylist], [200, false]);
  assertEquals([await playlists(), await mappings()], [before, 3]);
});

dbTest(
  "delete playlist - unlinking keeps the playlist and the videos",
  async () => {
    const before = await videos();
    await deletePlaylist(END_PLAYLIST, { deleteAllVideosInPlaylist: true });
    assertEquals([await mappings(), await videos()], [0, before]);
    assertEquals(
      await PlaylistMetadata.count({
        where: { playlistUrl: END_PLAYLIST },
      }),
      1,
    );
  },
);

dbTest(
  "delete playlist - cleaning up takes its folder and nothing beside it",
  async () => {
    await withSavedVideos(async (root) => {
      const { body } = await deletePlaylist(END_PLAYLIST, {
        deletePlaylist: true,
        cleanUp: true,
      });
      assertEquals(body.message.includes("marked 2 shared video(s)"), true);
      assertEquals(await exists(`${root}/match-me`), false);
      assertEquals(await exists(`${root}/keep.txt`), true);
      const video = await VideoMetadata.findByPk(M1);
      assertEquals([video!.downloadStatus, video!.fileName], [false, null]);
    });
  },
);

dbTest(
  "delete playlist - no folder name can reach the rest of the library",
  async () => {
    for (const saveDirectory of ["", ".", "..", "match-me/.."]) {
      await withSavedVideos(async (root) => {
        await PlaylistMetadata.update({ saveDirectory }, {
          where: { playlistUrl: END_PLAYLIST },
        });
        const { body } = await deletePlaylist(END_PLAYLIST, {
          deleteAllVideosInPlaylist: true,
          cleanUp: true,
        });
        assertEquals(body.message.includes("failed to clean up"), true);
        assertEquals(await exists(`${root}/match-me/m1.mp4`), true);
        assertEquals(await exists(`${root}/keep.txt`), true);
      });
    }
  },
);

dbTest("delete videos - each choice does that much and no more", async () => {
  await withSavedVideos(async (root) => {
    const file = `${root}/match-me/m1.mp4`;
    const total = await videos();

    // Nothing ticked: the file, the row and the link all stay.
    await deleteVideos({ videoUrls: [M1] });
    assertEquals([await exists(file), await mappings()], [true, 3]);

    await deleteVideos({ videoUrls: [M1], cleanUp: true });
    assertEquals([await exists(file), await mappings()], [false, 3]);
    assertEquals((await VideoMetadata.findByPk(M1))!.downloadStatus, false);

    await deleteVideos({ videoUrls: [M1], deleteVideoMappings: true });
    assertEquals([await mappings(), await videos()], [2, total]);

    await deleteVideos({ videoUrls: [M2], deleteVideosInDB: true });
    assertEquals(await videos(), total - 1);
    assertEquals(await exists(`${root}/match-me/m2.mp4`), true);
  });
});

dbTest(
  "delete videos - a file that won't go keeps its row and its link",
  async () => {
    await withSavedVideos(async (root) => {
      await Deno.remove(`${root}/match-me/m1.mp4`);
      await Deno.mkdir(`${root}/match-me/m1.mp4/inner`, { recursive: true });

      const { body } = await deleteVideos({
        videoUrls: [M1, M2, "https://none.example"],
        cleanUp: true,
        deleteVideoMappings: true,
        deleteVideosInDB: true,
      });

      assertEquals(body.deleted, [M2]);
      assertEquals(
        body.failed.map((f: { videoUrl: string }) => f.videoUrl),
        [M1, "https://none.example"],
      );
      assertEquals((await VideoMetadata.findByPk(M1))!.downloadStatus, true);
      assertEquals(await VideoMetadata.findByPk(M2), null);
    });
  },
);

dbTest(
  "delete videos - one of two links, and only from the named playlist",
  async () => {
    const [{ id }] = await rows<{ id: string }>(
      `SELECT id FROM playlist_video_mappings
     WHERE "playlistUrl" = ${quote(END_PLAYLIST)} AND "videoUrl" = ${
        quote(M1)
      }`,
    );
    const foreign = await deleteVideos({
      playListUrl: MIXED_PLAYLIST,
      mappingIds: [id],
      deleteVideoMappings: true,
    });
    assertEquals(foreign.body.failed[0].reason, "Playlist mapping not found");
    assertEquals(await mappings(), 3);

    await deleteVideos({ mappingIds: [id], deleteVideoMappings: true });
    assertEquals(await mappings(), 2);

    assertEquals((await deleteVideos({})).status, 400);
    const unknown = { playListUrl: "https://none.example", videoUrls: [M1] };
    assertEquals((await deleteVideos(unknown)).status, 404);
  },
);

dbTest(
  "monitoring - is saved, and an unknown playlist is an error",
  async () => {
    const set = (url: string) =>
      call(handlers.updatePlaylistMonitoring, { url, watch: "Start" });
    assertEquals((await set(MIXED_PLAYLIST)).status, 200);
    const row = await PlaylistMetadata.findByPk(MIXED_PLAYLIST);
    assertEquals(row!.monitoringType, "Start");
    assertEquals((await set("https://none.example")).status, 500);
  },
);

dbTest(
  "re-index - queues the chosen range and reports how it went",
  async () => {
    const run = async (body: Record<string, unknown>) => {
      emitted.length = 0;
      listed.length = 0;
      const answer = await call(handlers.processReindexAllRequest, body);
      // The batch runs after the answer is sent; let it settle.
      for (let i = 0; i < 50 && emitted.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return answer.body;
    };
    const inList = await playlists() - 1;

    listing = () =>
      Promise.resolve(
        ["completed", "paused", "failed"].map((status) => ({ status })),
      );
    const body = await run({ start: 2, stop: 5, chunkSize: 7 });
    assertEquals([body.queued, body.total], [3, inList]);
    const [items, chunkSize, scheduled] = listed[0];
    const expected = await rows<{ url: string }>(
      `SELECT "playlistUrl" AS url FROM playlist_metadata
     WHERE "sortOrder" >= 0 ORDER BY "sortOrder" OFFSET 2 LIMIT 3`,
    );
    assertEquals(
      items.map((item: { url: string }) => item.url),
      expected.map((p) => p.url),
    );
    assertEquals([chunkSize, scheduled], [7, true]);
    const { event, payload } = emitted[1];
    assertEquals(event, "reindex-batch-complete");
    assertEquals(
      [payload.completed, payload.paused, payload.failed],
      [1, 1, 1],
    );
    assertEquals(payload.batchId, body.batchId);

    listing = () => Promise.reject(new Error("no network"));
    await run({ siteFilter: "match.example" });
    assertEquals(listed[0][0].length, 2);
    assertEquals(emitted[1].event, "reindex-batch-failed");

    assertEquals((await run({ siteFilter: "no-such-site" })).queued, 0);
    assertEquals(listed.length, 0);
  },
);

closeTest("close the playlist changes test connection");
