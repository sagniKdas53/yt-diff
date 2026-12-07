/**
 * The Channels list and Monitor channel, against a real Postgres.
 *
 * Needs Docker; see support.ts. Run with `deno task test:db`.
 */
import { assert, assertEquals } from "std/assert/mod.ts";
import {
  closeTest,
  count,
  dbTest,
  END_PLAYLIST,
  quote,
  rows,
  sequelize,
} from "./support.ts";

const { runFilingSweep, undoFiling } = await import(
  "../src/handlers/filing/sweep.ts"
);
const { createChannelHandlers } = await import(
  "../src/handlers/filing/channels.ts"
);
const { createQueryHandlers } = await import(
  "../src/handlers/playlists/queries.ts"
);
const { createPlaylistRecord } = await import(
  "../src/handlers/pipeline/playlist-records.ts"
);

const EDGE_CHANNEL_URL = "https://edge.example/u/oneil";

const sweep = () => runFilingSweep({ apply: true });

/** Calls a real handler against a response that records what it was sent. */
async function post<T>(
  handler: (body: never, response: never) => Promise<void>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  let status = 0;
  let text = "";
  await (handler as (b: unknown, r: unknown) => Promise<void>)(body, {
    headersSent: false,
    setHeader: () => {},
    writeHead: (s: number) => {
      status = s;
    },
    write: () => {},
    end: (chunk?: string | Uint8Array) => {
      text = typeof chunk === "string"
        ? chunk
        : new TextDecoder().decode(chunk);
    },
  });
  return { status, body: text ? JSON.parse(text) as T : (undefined as T) };
}

const listings: Array<Record<string, unknown>> = [];
const deps = {
  listItemsConcurrently: ((items: Array<Record<string, unknown>>) => {
    listings.push(...items);
    return Promise.resolve([]);
    // deno-lint-ignore no-explicit-any
  }) as any,
  safeEmit: () => {},
};
const channels = createChannelHandlers(deps);
const queries = createQueryHandlers(deps);

const monitor = (playlistUrl: string, monitoringType = "End") =>
  post<{ playlistUrl: string }>(channels.processMonitorChannelRequest, {
    playlistUrl,
    monitoringType,
  });

interface PlaylistRow {
  playlistUrl: string;
  kind: string;
  origin: string;
  sortOrder: number;
  videoCount: number;
  latestAddedAt: string | null;
  channelUrl: string | null;
}
const getplay = async (body: Record<string, unknown> = {}) =>
  (await post<{ count: number; rows: PlaylistRow[] }>(
    queries.getPlaylistsForDisplay,
    { start: 0, stop: 1000, ...body },
  )).body;

/** The auto channel the edge-case videos were filed into. */
async function edgeChannel(): Promise<string> {
  const [row] = await rows<{ playlistUrl: string }>(
    `SELECT DISTINCT "playlistUrl" FROM video_filing
     WHERE "videoUrl" = 'https://edge.example/v/3' AND placement = 'channel'`,
  );
  return row.playlistUrl;
}

/** Everything that must be true of the filed videos after a promotion. */
async function assertStillFiled(channelUrl: string) {
  const again = await sweep();
  assertEquals(again.toArchive, 0, "no filed video is treated as removed");
  assertEquals(again.unchanged, 583);
  assertEquals(
    await count(`SELECT COUNT(*) n FROM video_filing WHERE locked`),
    0,
  );
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM video_filing
       WHERE placement = 'channel' AND "playlistUrl" = ${quote(channelUrl)}`,
    ),
    5,
  );
}

dbTest(
  "channels db - every foreign key to a playlist cascades a rename",
  async () => {
    const fks = await rows<{ child: string; update: string; del: string }>(`
    SELECT conrelid::regclass::text AS child, confupdtype AS update,
           confdeltype AS del
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'playlist_metadata'::regclass`);
    assert(
      fks.length >= 2,
      "mappings and filing rows both reference playlists",
    );
    for (const fk of fks) {
      // 'c' is CASCADE. Renaming a playlist's key depends on it everywhere.
      assertEquals(fk.update, "c", `${fk.child} must cascade updates`);
    }
  },
);

dbTest(
  "channels db - Monitor renames the channel and everything pointing at it",
  async () => {
    await sweep();
    const auto = await edgeChannel();
    const before = await count(
      `SELECT COUNT(*) n FROM playlist_video_mappings WHERE "playlistUrl" = ${
        quote(auto)
      }`,
    );
    assertEquals(before, 5);
    const playlistsBefore = await count(
      `SELECT COUNT(*) n FROM playlist_metadata`,
    );
    const [{ next }] = await rows<{ next: number }>(
      `SELECT MAX("sortOrder") + 1 AS next FROM playlist_metadata`,
    );

    const answer = await monitor(auto, "End");
    assertEquals(answer.status, 200);
    assertEquals(answer.body, { playlistUrl: EDGE_CHANNEL_URL });

    // The mappings and the filing rows followed the key.
    const [row] = await rows<
      {
        origin: string;
        sortOrder: number;
        kind: string;
        monitoringType: string;
      }
    >(
      `SELECT origin, "sortOrder", kind, "monitoringType" FROM playlist_metadata
     WHERE "playlistUrl" = ${quote(EDGE_CHANNEL_URL)}`,
    );
    assertEquals(row.origin, "user");
    assertEquals(row.kind, "channel");
    assertEquals(row.sortOrder, next);
    // Left alone on purpose: the listing sets it, and a row that already holds
    // the requested type makes that listing return without indexing anything.
    assertEquals(row.monitoringType, "N/A");

    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_video_mappings WHERE "playlistUrl" = ${
          quote(EDGE_CHANNEL_URL)
        }`,
      ),
      5,
    );
    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_metadata WHERE "playlistUrl" = ${
          quote(auto)
        }`,
      ),
      0,
    );
    assertEquals(
      await count(`SELECT COUNT(*) n FROM playlist_metadata`),
      playlistsBefore,
    );
    await assertStillFiled(EDGE_CHANNEL_URL);

    // A listing was started for the new key, as a user-started run.
    const started = listings.at(-1);
    assertEquals(started?.url, EDGE_CHANNEL_URL);
    assertEquals(started?.currentMonitoringType, "End");
  },
);

dbTest(
  "channels db - Monitor into a playlist that already has the URL folds the channel in",
  async () => {
    await sweep();
    const auto = await edgeChannel();
    // The user already has this channel as a playlist, holding one of the videos.
    await sequelize.query(
      `INSERT INTO playlist_metadata ("playlistUrl", title, "sortOrder", "monitoringType",
       "saveDirectory", "createdAt", "updatedAt", "lastUpdatedByScheduler")
     VALUES (${
        quote(EDGE_CHANNEL_URL)
      }, 'Mine', 2000, 'End', 'mine', now(), now(), now())`,
    );
    await sequelize.query(
      `INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl", "positionInPlaylist",
       "createdAt", "updatedAt")
     VALUES (gen_random_uuid(), 'https://edge.example/v/3', ${
        quote(EDGE_CHANNEL_URL)
      }, 1, now(), now())`,
    );

    assertEquals((await monitor(auto, "End")).status, 200);

    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_metadata WHERE "playlistUrl" = ${
          quote(auto)
        }`,
      ),
      0,
      "the empty auto row is gone",
    );
    // v/3 was already there, so the duplicate filed mapping is dropped; the
    // other four moved in. Five videos, one mapping each.
    const mapped = await rows<{ videoUrl: string }>(
      `SELECT "videoUrl" FROM playlist_video_mappings
     WHERE "playlistUrl" = ${quote(EDGE_CHANNEL_URL)} ORDER BY "videoUrl"`,
    );
    assertEquals(mapped.map((r) => r.videoUrl), [
      "https://edge.example/v/3",
      "https://edge.example/v/4",
      "https://m.edge.example/v/2",
      "https://www.edge.example/v/1",
      "https://www.edge.example/v/5",
    ]);
    // The playlist the user had is theirs: not renumbered, not retyped.
    const [kept] = await rows<{ title: string; sortOrder: number }>(
      `SELECT title, "sortOrder" FROM playlist_metadata WHERE "playlistUrl" = ${
        quote(EDGE_CHANNEL_URL)
      }`,
    );
    assertEquals(kept, { title: "Mine", sortOrder: 2000 });
    await assertStillFiled(EDGE_CHANNEL_URL);
  },
);

/**
 * A new Unlisted video from the edge channel's uploader, copied from v/4 with
 * its facets, as if the bot had just saved it.
 */
async function addEdgeVideo(n: number) {
  const url = `https://edge.example/v/new-${n}`;
  await sequelize.query(`
    CREATE TEMP TABLE new_video ON COMMIT DROP AS
      SELECT * FROM video_metadata WHERE "videoUrl" = 'https://edge.example/v/4';
    UPDATE new_video SET "videoUrl" = ${quote(url)}, "videoId" = md5(${
    quote(url)
  }),
      "createdAt" = now(), "updatedAt" = now();
    INSERT INTO video_metadata SELECT * FROM new_video;
    INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
      "positionInPlaylist", "createdAt", "updatedAt")
    VALUES (gen_random_uuid(), ${quote(url)}, 'None', 0, now(), now());`);
  return url;
}

dbTest(
  "channels db - a monitored channel keeps its channel key, and the uploader's new videos join it",
  async () => {
    await sweep();
    const auto = await edgeChannel();
    const key = auto.slice("auto:".length);
    assertEquals(
      (await rows<{ channelKey: string }>(
        `SELECT "channelKey" FROM playlist_metadata
         WHERE "playlistUrl" = ${quote(auto)}`,
      ))[0].channelKey,
      key,
      "the job records the key it made the channel for",
    );

    assertEquals((await monitor(auto)).status, 200);
    assertEquals(
      (await rows<{ channelKey: string }>(
        `SELECT "channelKey" FROM playlist_metadata
         WHERE "playlistUrl" = ${quote(EDGE_CHANNEL_URL)}`,
      ))[0].channelKey,
      key,
      "the key survives the rename",
    );

    // The channel URL, /u/oneil, names neither the handle nor the id, so
    // only the key ties the uploader to it. One new video used to go to
    // Archive, and five made a second auto channel.
    const one = await addEdgeVideo(1);
    await sweep();
    const [filed] = await rows<{ placement: string; playlistUrl: string }>(
      `SELECT placement, "playlistUrl" FROM video_filing
       WHERE "videoUrl" = ${quote(one)}`,
    );
    assertEquals(filed, {
      placement: "playlist",
      playlistUrl: EDGE_CHANNEL_URL,
    });

    for (let n = 2; n <= 6; n++) await addEdgeVideo(n);
    const summary = await sweep();
    assertEquals(summary.newChannels, 0);
    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_metadata WHERE "playlistUrl" = ${
          quote(auto)
        }`,
      ),
      0,
      "no second auto channel",
    );
    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_video_mappings
         WHERE "playlistUrl" = ${quote(EDGE_CHANNEL_URL)}`,
      ),
      11,
    );
  },
);

dbTest(
  "channels db - a channel promoted before the key existed gets it back at startup",
  async () => {
    const { backfillPlaylistChannelKeys } = await import(
      "../src/db/models.ts"
    );
    await sweep();
    const auto = await edgeChannel();
    assertEquals((await monitor(auto)).status, 200);
    // As every row was before the column: no key on the job's channels, and
    // none on the one already promoted.
    await sequelize.query(`UPDATE playlist_metadata SET "channelKey" = NULL`);

    await backfillPlaylistChannelKeys();
    await backfillPlaylistChannelKeys(); // idempotent

    const keyed = await rows<{ playlistUrl: string; channelKey: string }>(
      `SELECT "playlistUrl", "channelKey" FROM playlist_metadata
       WHERE "channelKey" IS NOT NULL ORDER BY "playlistUrl"`,
    );
    const autos = await rows<{ playlistUrl: string }>(
      `SELECT "playlistUrl" FROM playlist_metadata WHERE origin = 'auto'`,
    );
    assertEquals(keyed.length, autos.length + 1, "only the job's channels");
    for (const row of keyed) {
      if (row.playlistUrl === EDGE_CHANNEL_URL) {
        assertEquals(row.channelKey, auto.slice("auto:".length));
      } else {
        assertEquals(`auto:${row.channelKey}`, row.playlistUrl);
      }
    }
  },
);

dbTest("channels db - Monitor needs a stored channel URL", async () => {
  await sweep();
  const auto = await edgeChannel();
  await sequelize.query(
    `UPDATE video_metadata SET "channelUrl" = NULL WHERE site = 'edge.example'`,
  );
  const answer = await monitor(auto);
  assertEquals(answer.status, 400);
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM playlist_metadata WHERE "playlistUrl" = ${
        quote(auto)
      }`,
    ),
    1,
    "nothing changed",
  );
});

dbTest("channels db - only the job's channels can be promoted", async () => {
  await sweep();
  assertEquals((await monitor(END_PLAYLIST)).status, 400);
  assertEquals((await monitor("auto:does:not:exist")).status, 404);
});

dbTest(
  "channels db - a playlist created while one is promoted gets its own sortOrder",
  async () => {
    await sweep();
    const auto = await edgeChannel();
    const [promoted] = await Promise.all([
      monitor(auto),
      createPlaylistRecord("https://new.example/list", "New", "N/A"),
    ]);
    assertEquals(promoted.status, 200);
    const orders = await rows<{ sortOrder: number }>(
      `SELECT "sortOrder" FROM playlist_metadata
     WHERE "playlistUrl" IN (${
        quote(EDGE_CHANNEL_URL)
      }, 'https://new.example/list')`,
    );
    assertEquals(orders.length, 2);
    assert(
      orders[0].sortOrder !== orders[1].sortOrder,
      "no two share a number",
    );
  },
);

dbTest(
  "channels db - /getplay lists each kind, and no kind keeps today's rows",
  async () => {
    await sweep();
    const todays = await count(
      `SELECT COUNT(*) n FROM playlist_metadata WHERE "sortOrder" >= 0`,
    );

    const all = await getplay();
    assertEquals(all.count, todays);
    assert(all.rows.every((r) => r.sortOrder >= 0));
    assert(!all.rows.some((r) => r.playlistUrl === "None"));
    assert(all.rows.every((r) => typeof r.videoCount === "number"));

    const playlists = await getplay({ kind: "playlist" });
    assert(
      playlists.rows.every((r) => r.kind === "playlist" && r.sortOrder >= 0),
    );
    assert(playlists.rows.every((r) => r.channelUrl === null));
    // The sweep no longer relabels your playlists (05d Task 4), so the End
    // playlist, one account's videos, is still listed as a playlist.
    assert(playlists.rows.some((r) => r.playlistUrl === END_PLAYLIST));

    const found = await getplay({ kind: "channel" });
    assert(found.rows.every((r) => r.kind === "channel"));
    assert(!found.rows.some((r) => r.playlistUrl === "None"));
    const autos = found.rows.filter((r) => r.origin === "auto");
    assertEquals(autos.length, 3);
    assert(
      autos.every((r) => r.sortOrder === -1),
      "listed despite sortOrder -1",
    );
    assert(!found.rows.some((r) => r.playlistUrl === END_PLAYLIST));
    // Every channel is in exactly one of the two lists.
    assertEquals(
      found.count + playlists.count,
      todays + autos.length,
    );
  },
);

dbTest(
  "channels db - channel rows carry counts, a channel URL and newest-first order",
  async () => {
    await sweep();
    const found = await getplay({ kind: "channel" });

    for (const channel of found.rows) {
      assertEquals(
        channel.videoCount,
        await count(
          `SELECT COUNT(*) n FROM playlist_video_mappings WHERE "playlistUrl" = ${
            quote(channel.playlistUrl)
          }`,
        ),
        channel.playlistUrl,
      );
      const [{ latest }] = await rows<{ latest: Date | null }>(
        `SELECT MAX(v."createdAt") AS latest FROM playlist_video_mappings m
       JOIN video_metadata v USING ("videoUrl")
       WHERE m."playlistUrl" = ${quote(channel.playlistUrl)}`,
      );
      assertEquals(
        channel.latestAddedAt === null
          ? null
          : new Date(channel.latestAddedAt).getTime(),
        latest === null ? null : new Date(latest).getTime(),
      );
    }

    // Newest activity first.
    const times = found.rows.map((r) =>
      r.latestAddedAt === null ? -Infinity : new Date(r.latestAddedAt).getTime()
    );
    assertEquals(times, [...times].sort((a, b) => b - a));

    // Activity is when the archive got the videos, not when the sweep filed
    // them: every filed mapping carries the sweep's timestamp, so counting that
    // would put every auto channel at "just now".
    const edge = found.rows.find((r) =>
      r.playlistUrl.startsWith("auto:edge.example:")
    );
    assert(edge !== undefined);
    assert(new Date(edge.latestAddedAt!).getFullYear() === 2026);
    assert(
      new Date(edge.latestAddedAt!).getTime() < Date.now() - 24 * 3600 * 1000,
    );

    // The URL Monitor channel would use, from the videos. The End playlist is
    // one account's videos but keeps kind "playlist" (05d Task 4), so it isn't
    // a channel row and carries no channel URL.
    assertEquals(edge.channelUrl, EDGE_CHANNEL_URL);
    assert(!found.rows.some((r) => r.playlistUrl === END_PLAYLIST));
  },
);

// ---------------------------------------------------------------------------
// 05d: folding, the origin filter, and a sweep that never indexes
// ---------------------------------------------------------------------------

/** A seed account the pack has five Unlisted videos of: one job-made channel. */
const YT_AUTO = "auto:youtube.com:uquzlit6l6qg";
const YT_OWNER = "youtube.com:uquzlit6l6qg";
const YT_REAL = "https://www.youtube.com/@xropn7n4tipl/videos";

/**
 * You add the account as a real playlist after the job made its channel: the
 * listing brings three videos of its own, enough to make it channel-like.
 */
async function addRealChannel() {
  await sequelize.query(
    `INSERT INTO playlist_metadata ("playlistUrl", title, "sortOrder", "monitoringType",
       "saveDirectory", "createdAt", "updatedAt", "lastUpdatedByScheduler")
     VALUES (${quote(YT_REAL)}, 'Real channel',
       (SELECT MAX("sortOrder") + 1 FROM playlist_metadata), 'End', 'real',
       now(), now(), now())`,
  );
  for (const n of [1, 2, 3]) {
    const url = `https://www.youtube.com/watch?v=realchan${n}`;
    await sequelize.query(
      `INSERT INTO video_metadata ("videoUrl", "videoId", title, "approximateSize",
         "downloadStatus", "isAvailable", "isMetaDataSynced", site, "channelKey",
         "channelHandle", "durationSeconds", "createdAt", "updatedAt")
       VALUES (${
        quote(url)
      }, 'realchan${n}', 'Real ${n}', 1, false, true, false,
         'youtube.com', ${quote(YT_OWNER)}, 'xropn7n4tipl', 500, now(), now());
       INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
         "positionInPlaylist", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), ${quote(url)}, ${quote(YT_REAL)}, ${n},
         now(), now())`,
    );
  }
}

const autoVideos = () =>
  rows<{ videoUrl: string }>(
    `SELECT "videoUrl" FROM playlist_video_mappings
     WHERE "playlistUrl" = ${quote(YT_AUTO)} ORDER BY "videoUrl"`,
  ).then((r) => r.map((x) => x.videoUrl));

dbTest(
  "filing - a job-made channel folds into a real playlist for the same uploader",
  async () => {
    await sweep();
    const filed = await autoVideos();
    assertEquals(filed.length, 5);

    await addRealChannel();
    const dry = await runFilingSweep({ apply: false });
    assertEquals(dry.folded, 1);
    assertEquals(await autoVideos(), filed, "a dry run moves nothing");

    const summary = await sweep();
    assertEquals(summary.folded, 1);
    assertEquals(summary.newChannels, 0);
    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_metadata WHERE "playlistUrl" = ${
          quote(YT_AUTO)
        }`,
      ),
      0,
      "the auto: row is gone",
    );
    // The mappings moved, still at filed (negative) positions.
    const moved = await rows<{ videoUrl: string; positionInPlaylist: number }>(
      `SELECT "videoUrl", "positionInPlaylist" FROM playlist_video_mappings
       WHERE "playlistUrl" = ${quote(YT_REAL)} AND "positionInPlaylist" < 0
       ORDER BY "videoUrl"`,
    );
    assertEquals(moved.map((r) => r.videoUrl), filed);
    // And the filing rows say so.
    const filing = await rows<{ placement: string; playlistUrl: string }>(
      `SELECT placement, "playlistUrl" FROM video_filing
       WHERE "videoUrl" IN (${filed.map(quote).join(", ")})`,
    );
    assertEquals(filing.length, 5);
    for (const row of filing) {
      assertEquals(row, { placement: "playlist", playlistUrl: YT_REAL });
    }

    const again = await sweep();
    assertEquals(again.folded, 0);
    assertEquals(again.toArchive + again.toChannel + again.toPlaylist, 0);
  },
);

dbTest("filing - a locked video isn't moved by a fold", async () => {
  await sweep();
  const [removed] = await autoVideos();
  // You took one video out of the job's channel by hand.
  await sequelize.query(
    `DELETE FROM playlist_video_mappings
     WHERE "playlistUrl" = ${quote(YT_AUTO)} AND "videoUrl" = ${
      quote(removed)
    }`,
  );
  await sweep();
  const [locked] = await rows<{ locked: boolean; placement: string }>(
    `SELECT locked, placement FROM video_filing WHERE "videoUrl" = ${
      quote(removed)
    }`,
  );
  assertEquals(locked, { locked: true, placement: "archive" });

  await addRealChannel();
  const summary = await sweep();
  assertEquals(summary.folded, 1);
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM playlist_video_mappings
       WHERE "videoUrl" = ${quote(removed)} AND "playlistUrl" = ${
        quote(YT_REAL)
      }`,
    ),
    0,
    "the video you removed stays out",
  );
  const [still] = await rows<
    { locked: boolean; placement: string; playlistUrl: string | null }
  >(
    `SELECT locked, placement, "playlistUrl" FROM video_filing
     WHERE "videoUrl" = ${quote(removed)}`,
  );
  assertEquals(still, {
    locked: true,
    placement: "archive",
    playlistUrl: null,
  });
});

dbTest(
  "filing - a removal just before a fold is kept, even when the real playlist has the video",
  async () => {
    await sweep();
    const [removed] = await autoVideos();
    // You took a video out of the job's channel, and no sweep has run since:
    // its filing row is still unlocked and still points at the channel.
    await sequelize.query(
      `DELETE FROM playlist_video_mappings
       WHERE "playlistUrl" = ${quote(YT_AUTO)} AND "videoUrl" = ${
        quote(removed)
      }`,
    );
    await addRealChannel();
    // The real playlist already holds that video on its own.
    await sequelize.query(
      `INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
         "positionInPlaylist", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), ${quote(removed)}, ${quote(YT_REAL)}, 9,
         now(), now())`,
    );

    const summary = await sweep();
    assertEquals(summary.folded, 1);
    const [row] = await rows<
      { locked: boolean; placement: string; playlistUrl: string | null }
    >(
      `SELECT locked, placement, "playlistUrl" FROM video_filing
       WHERE "videoUrl" = ${quote(removed)}`,
    );
    // Locked into Archive, as the sweep would have, and not quietly filed
    // into the real playlist where the existing mapping would hide it.
    assertEquals(row, {
      locked: true,
      placement: "archive",
      playlistUrl: null,
    });
  },
);

dbTest("filing - undo after a fold removes the moved mappings", async () => {
  await sweep();
  await addRealChannel();
  await sweep();
  const undone = await undoFiling({ apply: true });
  assert(undone.mappingsRemoved > 0);
  // Only the three real mappings the listing made are left in the playlist.
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM playlist_video_mappings WHERE "playlistUrl" = ${
        quote(YT_REAL)
      }`,
    ),
    3,
  );
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM playlist_video_mappings WHERE "positionInPlaylist" < 0`,
    ),
    0,
  );
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM playlist_metadata WHERE origin = 'auto'`,
    ),
    0,
  );
  assertEquals(await count(`SELECT COUNT(*) n FROM video_filing`), 0);
});

dbTest(
  "playlists - origin auto lists only job-made channels",
  async () => {
    await sweep();
    // One more video into one channel, so "most videos first" has an order
    // to show.
    await sequelize.query(
      `INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
         "positionInPlaylist", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), "videoUrl", ${quote(YT_AUTO)}, -1, now(), now()
       FROM video_metadata WHERE "videoUrl" = 'https://edge.example/v/3'`,
    );
    const found = await getplay({ origin: "auto" });
    assertEquals(found.count, 3);
    assert(found.rows.every((r) => r.origin === "auto"));
    assert(found.rows.every((r) => r.playlistUrl.startsWith("auto:")));
    assertEquals(found.rows[0].playlistUrl, YT_AUTO);
    assertEquals(found.rows[0].videoCount, 6);
    const counts = found.rows.map((r) => r.videoCount);
    assertEquals(counts, [...counts].sort((a, b) => b - a));

    // No origin is today's list, unchanged: no job-made row in it.
    const todays = await getplay();
    assert(!todays.rows.some((r) => r.origin === "auto"));
    // And origin user narrows it to the same rows.
    assertEquals((await getplay({ origin: "user" })).count, todays.count);
  },
);

dbTest("filing - a sweep starts no listing", async () => {
  const before = listings.length;
  const stamps = () =>
    rows(
      `SELECT "playlistUrl", "monitoringType", "lastUpdatedByScheduler"
       FROM playlist_metadata WHERE origin = 'user' ORDER BY "playlistUrl"`,
    ).then(JSON.stringify);
  const stampsBefore = await stamps();
  await sweep();
  await addRealChannel();
  const afterAdd = await stamps();
  await sweep();
  // Nothing was handed to the listing queue, and no playlist was touched the
  // way a listing touches one. Only Watch, set by you, indexes a channel.
  assertEquals(listings.length, before);
  assertEquals(await stamps(), afterAdd);
  assert(stampsBefore !== afterAdd, "the added playlist shows up");
  assertEquals(
    await count(
      `SELECT COUNT(*) n FROM playlist_metadata
       WHERE origin = 'auto' AND "monitoringType" <> 'N/A'`,
    ),
    0,
  );
  // And the sweep's code has no way to start one.
  for (const file of ["sweep.ts", "store.ts", "place.ts"]) {
    const source = await Deno.readTextFile(
      new URL(`../src/handlers/filing/${file}`, import.meta.url),
    );
    assert(!source.includes("listItemsConcurrently"), file);
    assert(!source.includes("pipeline/listing"), file);
  }
});

closeTest("channels db - close the connection");
