/**
 * What a submitted link turns into, and the job that tidies up videos no
 * playlist holds, against a real Postgres.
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
  PlaylistVideoMapping,
  quote,
  rows,
} from "./support.ts";

const { VideoMetadata } = await import("../src/db/models.ts");
const { processListingRequest } = await import(
  "../src/handlers/pipeline/listing-requests.ts"
);
const { createJobs } = await import("../src/jobs/index.ts");

const M1 = "https://match.example/v/m1";

async function submit(urlList: string[], monitoringType = "N/A") {
  // deno-lint-ignore no-explicit-any
  const events: Array<{ event: string; payload: any }> = [];
  // deno-lint-ignore no-explicit-any
  let queued: any[] = [];
  const { status, body } = await call(
    (request, response) =>
      processListingRequest(
        {
          safeEmit: (event, payload) => events.push({ event, payload }),
          enqueue: (items) => {
            queued = items;
            return Promise.resolve([]);
          },
          queueDepth: () => 4,
        },
        request,
        response,
      ),
    { urlList, monitoringType },
  );
  return { status, body, events, queued };
}

const unlisted = (videoUrl: string) =>
  rows<{ position: number }>(
    `SELECT "positionInPlaylist" AS position FROM playlist_video_mappings
     WHERE "playlistUrl" = 'None' AND "videoUrl" = ${quote(videoUrl)}`,
  );
const lastUnlisted = () =>
  count(
    `SELECT max("positionInPlaylist") AS n FROM playlist_video_mappings
     WHERE "playlistUrl" = 'None'`,
  );

dbTest(
  "submit - a new link is listed once, however often it is sent",
  async () => {
    const url = "https://new.example/v/1";
    const { status, body, queued } = await submit([url, url]);
    assertEquals([status, body.queueDepthBefore], [200, 4]);
    assertEquals(queued.map((item) => [item.url, item.type]), [
      [url, "undetermined"],
    ]);
  },
);

dbTest(
  "submit - a known playlist is listed only when its monitoring changes",
  async () => {
    const same = await submit([END_PLAYLIST], "End");
    assertEquals(same.queued, []);
    assertEquals(
      same.events[0].event,
      "listing-playlist-skipped-because-same-monitoring",
    );

    const changed = await submit([END_PLAYLIST], "Full");
    assertEquals(
      changed.queued.map((item) => [
        item.type,
        item.previousMonitoringType,
        item.currentMonitoringType,
      ]),
      [["playlist", "End", "Full"]],
    );
  },
);

dbTest(
  "submit - a known video goes to the end of Unlisted without a listing",
  async () => {
    const end = await lastUnlisted();
    const first = await submit([M1]);

    assertEquals(first.queued, []);
    assertEquals(await unlisted(M1), [{ position: end + 1 }]);
    const { payload } = first.events[0];
    assertEquals([payload.alreadyExisted, payload.seekSubListTo], [
      false,
      end + 1,
    ]);
    assertEquals(payload.sourcePlaylist.playlistUrl, END_PLAYLIST);

    const again = await submit([M1]);
    assertEquals(again.events[0].payload.alreadyExisted, true);
    assertEquals((await unlisted(M1)).length, 1);
  },
);

dbTest(
  "submit - the playlists already holding a video come in list order",
  async () => {
    await PlaylistVideoMapping.create({
      videoUrl: M1,
      playlistUrl: MIXED_PLAYLIST,
      positionInPlaylist: 9,
      // deno-lint-ignore no-explicit-any
    } as any);
    const { events } = await submit([M1]);
    assertEquals(
      events[0].payload.existingPlaylists.map(
        (p: { playlistUrl: string }) => p.playlistUrl,
      ),
      [END_PLAYLIST, MIXED_PLAYLIST],
    );
  },
);

dbTest(
  "submit - another spelling of a known link finds the same video",
  async () => {
    const { events, queued } = await submit(["https://www.match.example/w/m1"]);
    assertEquals(queued, []);
    assertEquals(events[0].payload.url, M1);

    // The same id on another site is another video.
    assertEquals((await submit(["https://new.example/v/m1"])).queued.length, 1);
  },
);

dbTest(
  "prune - keeps saved videos nothing holds, and forgets the rest",
  async () => {
    const [SAVED, LINK] = [
      "https://match.example/v/x1",
      "https://match.example/v/x2",
    ];
    await PlaylistVideoMapping.destroy({ where: { videoUrl: [SAVED, LINK] } });
    await VideoMetadata.update({ downloadStatus: true }, {
      where: { videoUrl: SAVED },
    });
    const [end, total] = [
      await lastUnlisted(),
      await count("SELECT count(*) AS n FROM video_metadata"),
    ];
    const orphans = () =>
      count(
        `SELECT count(*) AS n FROM video_metadata v WHERE NOT EXISTS (
         SELECT 1 FROM playlist_video_mappings m
         WHERE m."videoUrl" = v."videoUrl")`,
      );
    assertEquals(await orphans(), 2);

    const jobs = createJobs({
      cleanupStaleProcesses: () => 0,
      downloadProcesses: new Map(),
      listProcesses: new Map(),
      listItemsConcurrently: () => Promise.resolve([]),
      // deno-lint-ignore no-explicit-any
      syncExtras: () => Promise.resolve({} as any),
    });
    try {
      await jobs.prune.fireOnTick();
      for (let i = 0; i < 100 && await orphans() > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      for (const job of Object.values(jobs)) job.stop();
    }

    assertEquals(await orphans(), 0);
    assertEquals(await unlisted(SAVED), [{ position: end + 1 }]);
    assertEquals(await VideoMetadata.findByPk(LINK), null);
    assertEquals(
      await count("SELECT count(*) AS n FROM video_metadata"),
      total - 1,
    );
  },
);

closeTest("close the listing requests test connection");
