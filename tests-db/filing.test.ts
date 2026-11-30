/**
 * Filing against a real Postgres, loaded from the test data pack.
 *
 * Needs Docker; see support.ts. Run with `deno task test:db`.
 */
import { assert, assertEquals, assertNotEquals } from "std/assert/mod.ts";
import {
  closeTest,
  count,
  dbTest,
  END_PLAYLIST,
  MIXED_PLAYLIST,
  Op,
  PlaylistVideoMapping,
  quote,
  rows,
  sequelize,
} from "./support.ts";

const { runFilingSweep, undoFiling } = await import(
  "../src/handlers/filing/sweep.ts"
);
const { clearMappingsForReindex, resolveStartIndex } = await import(
  "../src/handlers/pipeline/listing.ts"
);
const { processStreamingVideoInformation } = await import(
  "../src/handlers/pipeline/ingest-chunk.ts"
);
const { locateVideo } = await import("../src/handlers/pipeline/locate.ts");

/** The counts undo has to restore. */
async function shape() {
  return {
    mappings: await count(`SELECT COUNT(*) n FROM playlist_video_mappings`),
    none: await count(
      `SELECT COUNT(*) n FROM playlist_video_mappings WHERE "playlistUrl" = 'None'`,
    ),
    playlists: await count(`SELECT COUNT(*) n FROM playlist_metadata`),
    videos: await count(`SELECT COUNT(*) n FROM video_metadata`),
    kinds: await rows(
      `SELECT "playlistUrl", kind, "sortOrder" FROM playlist_metadata ORDER BY "playlistUrl"`,
    ),
  };
}

/** Where a video was filed, in the words of the plan's table. */
async function placementOf(url: string): Promise<string> {
  const [row] = await rows<
    { placement: string; playlistUrl: string | null; saved: boolean }
  >(
    `SELECT f.placement, f."playlistUrl", v."downloadStatus" AS saved
     FROM video_filing f JOIN video_metadata v USING ("videoUrl")
     WHERE f."videoUrl" = '${url.replaceAll("'", "''")}'`,
  );
  if (!row) return "unfiled";
  if (row.placement === "playlist") return `playlist ${row.playlistUrl}`;
  if (row.placement === "channel") return "channel";
  if (row.placement === "clip") return "clip";
  return row.saved ? "archive saved" : "archive links";
}

const apply = () => runFilingSweep({ apply: true });

dbTest(
  "filing db - the pack and edge cases land on the expected totals",
  async () => {
    const summary = await apply();
    assertEquals(summary.considered, 583);
    assertEquals(summary.failedGroups, 0);
    assertEquals(summary.withoutFacets, 0);

    const [t] = await rows<Record<string, string>>(`
    SELECT
      COUNT(*) FILTER (WHERE f.placement = 'playlist') AS in_playlist,
      COUNT(*) FILTER (WHERE f.placement = 'clip') AS clips,
      COUNT(*) FILTER (WHERE f.placement = 'channel') AS in_channels,
      COUNT(DISTINCT f."playlistUrl") FILTER (WHERE f.placement = 'channel') AS channels,
      COUNT(*) FILTER (WHERE f.placement = 'archive' AND v."downloadStatus") AS saved,
      COUNT(*) FILTER (WHERE f.placement = 'archive' AND NOT v."downloadStatus") AS links,
      COUNT(*) AS total
    FROM video_filing f JOIN video_metadata v USING ("videoUrl")`);
    assertEquals(
      Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Number(v)])),
      {
        // One pack video used to match a playlist by handle. That playlist
        // holds only videos with no known owner, so it isn't one account's
        // videos (05c), and the 49 second video is a clip instead.
        in_playlist: 43,
        clips: 149,
        // A new channel needs five videos (05d): the pack makes two, the
        // edge cases one.
        in_channels: 15,
        channels: 3,
        saved: 47,
        links: 329,
        total: 583,
      },
    );
  },
);

dbTest("filing db - every edge row is placed where the plan says", async () => {
  await apply();
  const expectations: Array<[string, string]> = [
    ...[1, 2, 3, 4, 5, 6, 7].map((n): [string, string] => [
      `https://clips.example/${
        ["a", "b", "c", "n", "n", "n", "e"][n - 1]
      }/status/${n}`,
      "clip",
    ]),
    ["https://clips.example/f/status/8", "archive saved"],
    ["https://clips.example/g/status/9", "archive saved"],
    ["https://www.edge.example/v/1", "channel"],
    ["https://m.edge.example/v/2", "channel"],
    ["https://edge.example/v/3", "channel"],
    ["https://edge.example/v/4", "channel"],
    ["https://www.edge.example/v/5", "channel"],
    ["https://other.example/v/1", "archive links"],
    ["https://other.example/v/2", "archive links"],
    ["https://match.example/v/1", `playlist ${END_PLAYLIST}`],
    ["https://match.example/v/2", "archive links"],
    ["https://nodata.example/v/1", "archive links"],
    ["https://nodata.example/v/2", "archive links"],
    ["https://nodata.example/v/3", "archive saved"],
    ["https://nodata.example/v/4", "archive saved"],
    ["https://nodata.example/tie/1", "archive links"],
    ["https://nodata.example/tie/2", "archive links"],
  ];
  for (const [url, expected] of expectations) {
    assertEquals(await placementOf(url), expected, url);
  }

  const kinds = Object.fromEntries(
    (await rows<{ playlistUrl: string; kind: string }>(
      `SELECT "playlistUrl", kind FROM playlist_metadata
       WHERE "playlistUrl" IN ('${END_PLAYLIST}', '${MIXED_PLAYLIST}')`,
    )).map((r) => [r.playlistUrl, r.kind]),
  );
  // One account's videos, and still kind "playlist": the sweep leaves the
  // kind of your playlists alone.
  assertEquals(kinds[END_PLAYLIST], "playlist");
  assertEquals(kinds[MIXED_PLAYLIST], "playlist");
});

dbTest(
  "filing db - every Unlisted row has one filing row, and nothing is deleted",
  async () => {
    const before = await shape();
    await apply();
    const after = await shape();

    assertEquals(after.none, before.none);
    assertEquals(after.videos, before.videos);
    assertEquals(
      await count(`
      SELECT COUNT(*) n FROM playlist_video_mappings m
      WHERE m."playlistUrl" = 'None'
        AND (SELECT COUNT(*) FROM video_filing f WHERE f."videoUrl" = m."videoUrl") <> 1`),
      0,
    );
    assertEquals(await count(`SELECT COUNT(*) n FROM video_filing`), 583);
  },
);

dbTest("filing db - a second sweep reports everything unchanged", async () => {
  await apply();
  const second = await apply();
  assertEquals(second.unchanged, 583);
  assertEquals(
    second.toPlaylist + second.toChannel + second.toClips + second.toArchive,
    0,
  );
  assertEquals(second.newChannels, 0);
  // Counted again, not relabelled: the End playlist stays kind "playlist".
  assertEquals(second.channelLikePlaylists, 1);
  assertEquals(second.folded, 0);
});

dbTest(
  "filing db - undo restores the counts, the kinds and the sort orders",
  async () => {
    const before = await shape();
    await apply();
    assertNotEquals((await shape()).mappings, before.mappings);

    const undone = await undoFiling({ apply: true });
    assert(undone.mappingsRemoved > 0);
    assertEquals(await shape(), before);
    assertEquals(await count(`SELECT COUNT(*) n FROM video_filing`), 0);
  },
);

dbTest(
  "filing db - bot submissions are untouched, expiry included",
  async () => {
    const snapshot = () =>
      rows(`SELECT * FROM bot_submissions ORDER BY id`).then(JSON.stringify);
    const before = await snapshot();
    await apply();
    assertEquals(await snapshot(), before);
    await undoFiling({ apply: true });
    assertEquals(await snapshot(), before);
  },
);

dbTest(
  "filing db - the hostile key becomes one channel and nothing is dropped",
  async () => {
    await apply();
    const channels = await rows<{ playlistUrl: string; site: string }>(`
    SELECT DISTINCT f."playlistUrl", v.site
    FROM video_filing f JOIN video_metadata v USING ("videoUrl")
    WHERE v.site = 'edge.example' AND f.placement = 'channel'`);
    assertEquals(channels.length, 1);
    assert(channels[0].playlistUrl.startsWith("auto:edge.example:"));
    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM video_metadata WHERE site = 'edge.example'`,
      ),
      5,
    );
    // The same id on another site is another channel, and two videos aren't enough.
    assertEquals(
      await placementOf("https://other.example/v/1"),
      "archive links",
    );
  },
);

dbTest(
  "filing db - the End playlist starts its tail scan from the same place",
  async () => {
    const before = await resolveStartIndex(END_PLAYLIST, 2, "End");
    await apply();
    assertEquals(await resolveStartIndex(END_PLAYLIST, 2, "End"), before);
  },
);

dbTest(
  "filing db - a listing moves a filed video to its real position",
  async () => {
    await apply();
    const url = "https://match.example/v/1";
    const [filed] = await rows<{ positionInPlaylist: number }>(
      `SELECT "positionInPlaylist" FROM playlist_video_mappings
     WHERE "videoUrl" = '${url}' AND "playlistUrl" = '${END_PLAYLIST}'`,
    );
    assert(filed.positionInPlaylist < 0, "the mapping starts out filed");

    await processStreamingVideoInformation(
      [JSON.stringify({
        webpage_url: url,
        id: "1",
        title: "Matches monitored",
        filesize_approx: "NA",
        playlist_index: 4,
        uploader_id: "@Match-Me",
        duration: 500,
      })],
      END_PLAYLIST,
      4,
      true,
      "End",
    );

    const after = await rows<{ positionInPlaylist: number }>(
      `SELECT "positionInPlaylist" FROM playlist_video_mappings
     WHERE "videoUrl" = '${url}' AND "playlistUrl" = '${END_PLAYLIST}'`,
    );
    assertEquals(after.length, 1, "no second row");
    assertEquals(after[0].positionInPlaylist, 4);
  },
);

for (const sortDownloaded of [false, true]) {
  dbTest(
    `filing db - /locate agrees with the list order (sortDownloaded ${sortDownloaded})`,
    async () => {
      await apply();

      // Spelled out in SQL rather than through listOrder, so this checks the
      // direction as well as the agreement: Unlisted runs newest first, a real
      // playlist or channel oldest position first.
      const indexIn = async (playlistUrl: string, videoUrl: string) => {
        const direction = playlistUrl === "None" ? "DESC" : "ASC";
        const lead = sortDownloaded ? `v."downloadStatus" DESC, ` : "";
        const ordered = await rows<{ videoUrl: string }>(`
          SELECT m."videoUrl" FROM playlist_video_mappings m
          JOIN video_metadata v USING ("videoUrl")
          WHERE m."playlistUrl" = '${playlistUrl.replaceAll("'", "''")}'
          ORDER BY ${lead}m."positionInPlaylist" ${direction}, m.id ${direction}`);
        return ordered.findIndex((m) => m.videoUrl === videoUrl);
      };

      // A video in an auto channel: the link opens the channel, not Unlisted.
      const inChannel = "https://m.edge.example/v/2";
      const channel = await locateVideo(inChannel, {
        pageSize: 1,
        sortDownloaded,
      });
      assert(channel.playlistUrl?.startsWith("auto:edge.example:"));
      assertEquals(
        channel.page,
        await indexIn(channel.playlistUrl!, inChannel),
      );

      // Two videos tied on one position: each page is where /getsub puts it.
      const pages = new Set<number | null>();
      for (const tied of [1, 2]) {
        const url = `https://nodata.example/tie/${tied}`;
        const located = await locateVideo(url, { pageSize: 1, sortDownloaded });
        assertEquals(located.page, await indexIn("None", url));
        pages.add(located.page);
      }
      assertEquals(pages.size, 2, "tied rows must not share a page");
    },
  );
}

dbTest("filing db - a Full re-index keeps the filed video", async () => {
  await apply();
  const url = "https://match.example/v/1";
  await clearMappingsForReindex(END_PLAYLIST, "Full", false);
  const left = await rows<{ videoUrl: string }>(
    `SELECT "videoUrl" FROM playlist_video_mappings WHERE "playlistUrl" = '${END_PLAYLIST}'`,
  );
  assertEquals(left.map((r) => r.videoUrl), [url]);
});

dbTest("filing db - a filed video you removed stays in Archive", async () => {
  await apply();
  const url = "https://match.example/v/1";
  await PlaylistVideoMapping.destroy({
    where: {
      videoUrl: url,
      playlistUrl: END_PLAYLIST,
      positionInPlaylist: { [Op.lt]: 0 },
    },
  });
  await apply();
  const [row] = await rows<{ placement: string; locked: boolean }>(
    `SELECT placement, locked FROM video_filing WHERE "videoUrl" = '${url}'`,
  );
  assertEquals(row, { placement: "archive", locked: true });
  // And the next sweep leaves it there.
  const again = await apply();
  assertEquals(again.toPlaylist, 0);
  assertEquals(await placementOf(url), "archive links");
});

/** A playlist of three videos by one account, on a made-up host. */
async function insertOwnPlaylist(playlistUrl: string, ownerKey: string) {
  await sequelize.query(
    `INSERT INTO playlist_metadata ("playlistUrl", title, "sortOrder", "monitoringType",
       "saveDirectory", "createdAt", "updatedAt", "lastUpdatedByScheduler")
     VALUES (${quote(playlistUrl)}, 'Own', 2000, 'N/A', 'own',
       '2026-01-01', '2026-01-01', '2026-01-01')`,
  );
  for (const n of [1, 2, 3]) {
    const url = `https://id.example/own/${n}`;
    await sequelize.query(
      `INSERT INTO video_metadata ("videoUrl", "videoId", title, "approximateSize",
         "downloadStatus", "isAvailable", "isMetaDataSynced", site, "channelKey",
         "durationSeconds", "createdAt", "updatedAt")
       VALUES (${quote(url)}, 'own${n}', 'Own ${n}', 1, false, true, false,
         'id.example', ${quote(ownerKey)}, 500, '2026-01-01', '2026-01-01');
       INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
         "positionInPlaylist", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), ${quote(url)}, ${quote(playlistUrl)}, ${n},
         '2026-01-01', '2026-01-01')`,
    );
  }
}

/** A lone Unlisted video on the same host, with the given handle and id. */
async function insertUnlisted(
  url: string,
  channelKey: string,
  handle: string,
) {
  await sequelize.query(
    `INSERT INTO video_metadata ("videoUrl", "videoId", title, "approximateSize",
       "downloadStatus", "isAvailable", "isMetaDataSynced", site, "channelKey",
       "channelHandle", "durationSeconds", "createdAt", "updatedAt")
     VALUES (${quote(url)}, md5(${quote(url)}), 'Lone', 1, false, true, false,
       'id.example', ${quote(channelKey)}, ${quote(handle)}, 500,
       '2026-02-01', '2026-02-01');
     INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
       "positionInPlaylist", "createdAt", "updatedAt")
     VALUES (gen_random_uuid(), ${quote(url)}, 'None',
       (SELECT max("positionInPlaylist") + 1 FROM playlist_video_mappings
        WHERE "playlistUrl" = 'None'), '2026-02-01', '2026-02-01')`,
  );
}

dbTest(
  "filing db - a channel id in a playlist URL files the uploader's video there",
  async () => {
    const own = "https://id.example/channel/UCOwn1/videos";
    await insertOwnPlaylist(own, "id.example:ucown1");
    // The handle matches nothing, so only the id can find the playlist.
    await insertUnlisted(
      "https://id.example/lone/1",
      "id.example:ucown1",
      "no-such-handle",
    );
    await apply();
    assertEquals(
      await placementOf("https://id.example/lone/1"),
      `playlist ${own}`,
    );
  },
);

dbTest(
  "filing db - a curated playlist under an account's path is not a target for its uploads",
  async () => {
    // Three owners, so it is not one account's videos, though its URL names one.
    const curated = "https://id.example/@someone/playlists/best-of";
    await sequelize.query(
      `INSERT INTO playlist_metadata ("playlistUrl", title, "sortOrder", "monitoringType",
         "saveDirectory", "createdAt", "updatedAt", "lastUpdatedByScheduler")
       VALUES (${quote(curated)}, 'Best of', 2001, 'N/A', 'best',
         '2026-01-01', '2026-01-01', '2026-01-01')`,
    );
    for (const n of [1, 2, 3]) {
      const url = `https://id.example/curated/${n}`;
      await sequelize.query(
        `INSERT INTO video_metadata ("videoUrl", "videoId", title, "approximateSize",
           "downloadStatus", "isAvailable", "isMetaDataSynced", site, "channelKey",
           "durationSeconds", "createdAt", "updatedAt")
         VALUES (${quote(url)}, 'cur${n}', 'Cur ${n}', 1, false, true, false,
           'id.example', 'id.example:other${n}', 500, '2026-01-01', '2026-01-01');
         INSERT INTO playlist_video_mappings (id, "videoUrl", "playlistUrl",
           "positionInPlaylist", "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), ${quote(url)}, ${quote(curated)}, ${n},
           '2026-01-01', '2026-01-01')`,
      );
    }
    await insertUnlisted(
      "https://id.example/lone/2",
      "id.example:someone",
      "someone",
    );
    await apply();
    assertEquals(
      await placementOf("https://id.example/lone/2"),
      "archive links",
    );
    const [kind] = await rows<{ kind: string }>(
      `SELECT kind FROM playlist_metadata WHERE "playlistUrl" = ${
        quote(curated)
      }`,
    );
    assertEquals(kind.kind, "playlist");
  },
);

// ---------------------------------------------------------------------------
// 05c Task 3: undo keeps your removals
// ---------------------------------------------------------------------------

/** Files everything, then removes one filed video from its playlist and sweeps. */
async function removeFiledVideo(url: string) {
  await apply();
  await PlaylistVideoMapping.destroy({
    where: {
      videoUrl: url,
      playlistUrl: END_PLAYLIST,
      positionInPlaylist: { [Op.lt]: 0 },
    },
  });
  await apply();
}

dbTest(
  "filing db - undo keeps the video you removed, and a sweep after it leaves it in Archive",
  async () => {
    const url = "https://match.example/v/1";
    const before = await shape();
    await removeFiledVideo(url);

    const undone = await undoFiling({ apply: true });
    assertEquals(undone.lockedKept, 1);
    assertEquals(undone.filingRowsRemoved, 582);

    // Everything else is gone, and the counts are back where they started.
    const kept = await rows<
      {
        videoUrl: string;
        placement: string;
        playlistUrl: string | null;
        locked: boolean;
      }
    >(
      `SELECT "videoUrl", placement, "playlistUrl", locked FROM video_filing`,
    );
    assertEquals(kept, [{
      videoUrl: url,
      placement: "archive",
      playlistUrl: null,
      locked: true,
    }]);
    assertEquals(await shape(), before);

    // The sweep that follows doesn't take the video back to where it was.
    await apply();
    assertEquals(await placementOf(url), "archive links");
    const [row] = await rows<{ locked: boolean }>(
      `SELECT locked FROM video_filing WHERE "videoUrl" = ${quote(url)}`,
    );
    assertEquals(row.locked, true);
    assertEquals(
      await count(
        `SELECT COUNT(*) n FROM playlist_video_mappings
         WHERE "videoUrl" = ${quote(url)} AND "playlistUrl" = ${
          quote(END_PLAYLIST)
        }`,
      ),
      0,
      "no mapping in the playlist it was taken out of",
    );
  },
);

dbTest(
  "filing db - a locked row that still points at a playlist is parked in Archive by undo",
  async () => {
    await apply();
    // Not a state the sweep writes, but undo is about to remove the mapping,
    // so the row must not be left pointing at it.
    await sequelize.query(
      `UPDATE video_filing SET locked = true
       WHERE "videoUrl" = 'https://match.example/v/1'`,
    );
    await undoFiling({ apply: true });
    assertEquals(
      await rows(
        `SELECT placement, "playlistUrl", locked FROM video_filing`,
      ),
      [{ placement: "archive", playlistUrl: null, locked: true }],
    );
  },
);

dbTest(
  "filing db - a dry run of undo reports the locked rows and changes nothing",
  async () => {
    await removeFiledVideo("https://match.example/v/1");
    const before = await shape();
    const dry = await undoFiling({ apply: false });
    assertEquals(dry.lockedKept, 1);
    assertEquals(dry.filingRowsRemoved, 582);
    assertEquals(await shape(), before);
    assertEquals(await count(`SELECT COUNT(*) n FROM video_filing`), 583);
  },
);

closeTest("filing db - close the connection");
