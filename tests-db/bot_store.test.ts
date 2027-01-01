/**
 * What the chat bot reads and writes, against a real Postgres.
 *
 * The unit tests give the bot a store held in memory, so only this file finds
 * a query Postgres itself refuses. Needs Docker; see support.ts.
 */
import { assertEquals } from "std/assert/mod.ts";
import { closeTest, count, dbTest, END_PLAYLIST, rows } from "./support.ts";

const { config } = await import("../src/config.ts");
const { BotSubmission, VideoMetadata } = await import("../src/db/models.ts");
const { createSequelizeBotStore } = await import("../src/bot/store.ts");

const store = createSequelizeBotStore();
const VIDEO = "https://match.example/v/m1";

async function submit(fields: Record<string, unknown> = {}) {
  const at = new Date();
  const row = await BotSubmission.create({
    platform: "telegram",
    chatId: "chat-a",
    messageId: "1",
    requestedUrl: VIDEO,
    canonicalUrl: VIDEO,
    kind: "video",
    status: "delivered",
    retention: "ephemeral",
    expiresAt: at,
    createdAt: at,
    updatedAt: at,
    ...fields,
    // deno-lint-ignore no-explicit-any
  } as any, { silent: true });
  return row.id;
}

const reset = () => BotSubmission.destroy({ where: {} });

dbTest(
  "bot store - a submission is found by the start of its id, in its own chat",
  async () => {
    await reset();
    const [one, two, other] = ["a", "b", "b"].map((c, i) =>
      `${c.repeat(7)}${i}-0000-4000-8000-000000000000`
    );
    await submit({ id: one });
    await submit({ id: two });
    await submit({ id: other, status: "failed" });

    const find = async (chat: string, prefix: string) =>
      (await store.findSubmissionByPrefix(chat, prefix))?.id ?? null;
    assertEquals(await find("chat-a", "aaaa"), one);
    assertEquals(await find("chat-a", two.slice(0, 8)), two);
    // Two match, so it names neither.
    assertEquals(await find("chat-a", "bbbb"), null);
    assertEquals(await find("chat-b", "aaaa"), null);
    assertEquals(await find("chat-a", "ffff"), null);
  },
);

dbTest(
  "bot store - unfinished work comes back oldest first, page by page",
  async () => {
    await reset();
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    const late = await submit({ status: "downloading", createdAt: at(9) });
    const first = await submit({ status: "pending", createdAt: at(1) });
    // Three at one moment: a page that ends among them must not drop the rest.
    const tied = [];
    for (const status of ["indexing", "pending", "pending"]) {
      tied.push(await submit({ status, createdAt: at(5) }));
    }
    for (const status of ["delivered", "failed", "reaped"]) {
      await submit({ status, createdAt: at(2) });
    }

    const seen: string[] = [];
    let after = null;
    for (;;) {
      const page = await store.listUnsettledSubmissions(2, after);
      if (page.length === 0) break;
      seen.push(...page.map((row) => row.id));
      after = page.at(-1)!;
    }
    assertEquals(seen, [first, ...tied.sort(), late]);
  },
);

dbTest("bot store - chats active since a moment, latest first", async () => {
  await reset();
  const at = (day: number) => new Date(Date.UTC(2026, 0, day));
  await submit({ chatId: "old", createdAt: at(1) });
  await submit({ chatId: "quiet", createdAt: at(10) });
  await submit({ chatId: "busy", createdAt: at(9) });
  await submit({ chatId: "busy", createdAt: at(12) });

  assertEquals(
    (await store.listActiveChatsSince(at(5))).map((chat) => chat.chatId),
    ["busy", "quiet"],
  );
});

dbTest("bot store - keep and remove touch one chat's rows only", async () => {
  await reset();
  await submit();
  await submit();
  await submit({ chatId: "chat-b" });
  await submit({ canonicalUrl: "https://match.example/v/m2" });
  const tally = () =>
    rows(`SELECT "chatId" AS chat, retention, status, count(*)::int AS n,
            bool_or("expiresAt" IS NULL) AS kept
          FROM bot_submissions WHERE "canonicalUrl" = '${VIDEO}'
          GROUP BY 1, 2, 3 ORDER BY 1`);

  assertEquals(await store.keepSubmissionsByUrl(VIDEO, "chat-a"), 2);
  assertEquals(await tally(), [
    {
      chat: "chat-a",
      retention: "persistent",
      status: "delivered",
      n: 2,
      kept: true,
    },
    {
      chat: "chat-b",
      retention: "ephemeral",
      status: "delivered",
      n: 1,
      kept: false,
    },
  ]);

  assertEquals(await store.markSubmissionsReapedByUrl(VIDEO, "chat-b"), 1);
  assertEquals((await tally()).map((row) => row.status), [
    "delivered",
    "reaped",
  ]);
  assertEquals(await store.keepSubmissionsByUrl(VIDEO), 3);

  assertEquals(
    (await store.findSubmissionByUrl("chat-b", VIDEO))?.status,
    "reaped",
  );
  assertEquals(await store.findSubmissionByUrl("chat-c", VIDEO), null);
});

dbTest(
  "bot store - the heartbeat is one row, however often it is stamped",
  async () => {
    const times = [
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-02T00:00:00Z"),
    ];
    for (const time of times) await store.touchLastSeenAt(time);
    assertEquals(await store.getLastSeenAt(), times[1]);
    assertEquals(await count("SELECT count(*) AS n FROM bot_heartbeats"), 1);
  },
);

dbTest("bot store - playlists and their pages", async () => {
  const playlist = await store.findPlaylistByUrl(END_PLAYLIST);
  assertEquals([playlist?.monitoringType, playlist?.videoCount], ["End", 3]);
  assertEquals(await store.findPlaylistByUrl("https://none.example"), null);

  const page = await store.listPlaylistVideos(END_PLAYLIST, 1, 1);
  assertEquals(page.total, 3);
  assertEquals(page.items, [{
    position: 2,
    title: "Monitored 2",
    videoUrl: "https://match.example/v/m2",
    downloadStatus: false,
  }]);

  const listed = await store.listPlaylists(1000);
  assertEquals(listed.some((p) => p.playlistUrl === "None"), false);
  assertEquals((await store.listPlaylists(2)).length, 2);
});

dbTest("bot store - search finds a title in any case, and a link", async () => {
  const urls = async (query: string) =>
    (await store.searchVideos(query, 10)).map((video) => video.videoUrl);
  assertEquals(await urls("mOnItOrEd 1"), [VIDEO]);
  assertEquals(await urls("match.example/v/m1"), [VIDEO]);
  assertEquals(await urls("no such thing"), []);
});

dbTest("bot store - purging deletes the file and forgets it", async () => {
  const saved = config.saveLocation;
  const dir = await Deno.makeTempDir();
  config.saveLocation = dir;
  try {
    await Deno.writeTextFile(`${dir}/v.mp4`, "x");
    await VideoMetadata.update(
      { downloadStatus: true, fileName: "v.mp4", saveDirectory: "" },
      { where: { videoUrl: VIDEO } },
    );

    assertEquals(await store.purgeVideoFiles(VIDEO), true);
    assertEquals(Array.from(Deno.readDirSync(dir)), []);
    const video = await store.findVideoByUrl(VIDEO);
    assertEquals([video?.downloadStatus, video?.fileName], [false, null]);

    assertEquals(await store.purgeVideoFiles("https://none.example"), false);
  } finally {
    config.saveLocation = saved;
    await Deno.remove(dir, { recursive: true });
  }
});

closeTest("close the bot store test connection");
