import { assertEquals } from "std/assert/mod.ts";
import {
  CHANNEL_LIKE_MIN,
  CHANNEL_MIN_VIDEOS,
  CHANNEL_SHARE,
  CLIP_MAX_SECONDS,
  INBOX_DAYS,
  URL_WORDS,
} from "../src/handlers/filing/rules.ts";
import {
  channelFromUploader,
  isChannelLike,
  type KnownPlaylist,
  placeVideos,
  UNKNOWN_OWNER,
  type UnlistedRow,
} from "../src/handlers/filing/place.ts";

let counter = 0;

function row(overrides: Partial<UnlistedRow> = {}): UnlistedRow {
  counter++;
  return {
    videoUrl: `https://a.example/v/${counter}`,
    site: "a.example",
    channelKey: null,
    channelName: null,
    channelHandle: null,
    channelId: null,
    durationSeconds: 600,
    addedAt: new Date("2026-01-01T00:00:00Z"),
    realPlaylistUrl: null,
    filing: null,
    hasFiledMapping: false,
    ...overrides,
  };
}

function playlist(overrides: Partial<KnownPlaylist> = {}): KnownPlaylist {
  return {
    playlistUrl: "https://a.example/@some/videos",
    site: "a.example",
    urlSegments: ["@some", "videos"],
    monitored: false,
    createdAt: new Date("2025-01-01T00:00:00Z"),
    channelLike: true,
    ...overrides,
  };
}

function place(rows: UnlistedRow[], playlists: KnownPlaylist[] = []) {
  return placeVideos(rows, playlists);
}

Deno.test("filing rules - the numbers live in one place", () => {
  assertEquals(CLIP_MAX_SECONDS, 120);
  assertEquals(CHANNEL_MIN_VIDEOS, 5);
  assertEquals(CHANNEL_LIKE_MIN, 3);
  assertEquals(CHANNEL_SHARE, 0.8);
  assertEquals(INBOX_DAYS, 30);
});

Deno.test("filing place - a real playlist wins, even for a clip", () => {
  const [result] = place([
    row({ realPlaylistUrl: "https://a.example/p/1", durationSeconds: 10 }),
  ]);
  assertEquals(result.placement, "playlist");
  assertEquals(result.playlistUrl, "https://a.example/p/1");
  assertEquals(result.locked, false);
});

Deno.test("filing place - a handle matches a playlist URL on the same site only", () => {
  const known = [playlist({
    playlistUrl: "https://match.example/@match-me/videos",
    site: "match.example",
    urlSegments: ["@match-me", "videos"],
  })];
  const hit = row({ site: "match.example", channelHandle: "match-me" });
  const otherSite = row({ site: "other.example", channelHandle: "match-me" });
  assertEquals(
    channelFromUploader(hit, known),
    "https://match.example/@match-me/videos",
  );
  assertEquals(channelFromUploader(otherSite, known), null);
  const [placed] = place([hit], known);
  assertEquals(placed.placement, "playlist");
  assertEquals(placed.playlistUrl, "https://match.example/@match-me/videos");
});

Deno.test("filing place - a handle that is a URL word matches nothing", () => {
  const known = [playlist({
    site: "match.example",
    urlSegments: ["@x", "videos"],
  })];
  // The same words check.sql refuses, since Task 6 compares against it.
  for (
    const word of [
      "videos",
      "playlist",
      "profile",
      "channel",
      "user",
      "shorts",
    ]
  ) {
    assertEquals(
      channelFromUploader(
        row({ site: "match.example", channelHandle: word }),
        known,
      ),
      null,
    );
  }
});

Deno.test("filing place - with two matches a monitored playlist wins, then the oldest", () => {
  const old = playlist({
    playlistUrl: "https://a.example/@dup/old",
    urlSegments: ["@dup"],
    createdAt: new Date("2024-01-01"),
  });
  const newer = playlist({
    playlistUrl: "https://a.example/@dup/new",
    urlSegments: ["@dup"],
    createdAt: new Date("2025-01-01"),
  });
  const monitored = playlist({
    playlistUrl: "https://a.example/@dup/monitored",
    urlSegments: ["@dup"],
    createdAt: new Date("2026-01-01"),
    monitored: true,
  });
  const r = row({ channelHandle: "dup" });
  assertEquals(
    channelFromUploader(r, [newer, old]),
    "https://a.example/@dup/old",
  );
  assertEquals(
    channelFromUploader(r, [newer, monitored, old]),
    "https://a.example/@dup/monitored",
  );
});

Deno.test("filing place - under two minutes is a clip, exactly two minutes or unknown is not", () => {
  const [short, edge, unknown] = place([
    row({ durationSeconds: 119.9 }),
    row({ durationSeconds: 120 }),
    row({ durationSeconds: null }),
  ]);
  assertEquals(short.placement, "clip");
  assertEquals(edge.placement, "archive");
  assertEquals(unknown.placement, "archive");
});

Deno.test("filing place - three clips from one account make clips and no channel", () => {
  const results = place(
    [1, 2, 3].map(() =>
      row({ channelKey: "a.example:acct", durationSeconds: 30 })
    ),
  );
  assertEquals(results.map((r) => r.placement), ["clip", "clip", "clip"]);
  assertEquals(results.some((r) => r.newChannel), false);
});

Deno.test("filing - four videos from one channel go to Archive", () => {
  const results = place(
    [1, 2, 3, 4].map(() => row({ channelKey: "a.example:acct" })),
  );
  assertEquals(results.map((r) => r.placement), [
    "archive",
    "archive",
    "archive",
    "archive",
  ]);
  assertEquals(results.some((r) => r.newChannel), false);
});

Deno.test("filing - five make a channel", () => {
  const results = place(
    [1, 2, 3, 4, 5].map(() =>
      row({
        channelKey: "a.example:acct",
        channelName: "The Account",
        channelHandle: "acct",
      })
    ),
  );
  assertEquals(results.map((r) => r.placement), [
    "channel",
    "channel",
    "channel",
    "channel",
    "channel",
  ]);
  assertEquals(
    new Set(results.map((r) => r.playlistUrl)),
    new Set(["auto:a.example:acct"]),
  );
  const created = results.filter((r) => r.newChannel);
  assertEquals(created.length, 1);
  assertEquals(created[0].newChannel, {
    key: "a.example:acct",
    title: "The Account",
  });
});

Deno.test("filing - an existing channel still takes one more video", () => {
  // A channel made under the old three-video rule keeps growing: the rule
  // only decides when a new one is made.
  const existing = playlist({
    playlistUrl: "auto:a.example:acct",
    urlSegments: [],
  });
  const results = place(
    [1, 2].map(() => row({ channelKey: "a.example:acct" })),
    [existing],
  );
  assertEquals(results.map((r) => r.placement), ["channel", "channel"]);
  assertEquals(results.some((r) => r.newChannel), false);
});

Deno.test("filing - a playlist with 3 of one owner is still channel-like", () => {
  // Its own number, so raising CHANNEL_MIN_VIDEOS can't change which of your
  // playlists an uploader can match.
  assertEquals(isChannelLike(new Map([["a", 3]])), true);
  assertEquals(isChannelLike(new Map([["a", 2]])), false);
});

Deno.test("filing place - two long videos and a clip leave the channel short", () => {
  const results = place([
    row({ channelKey: "a.example:acct" }),
    row({ channelKey: "a.example:acct" }),
    row({ channelKey: "a.example:acct", durationSeconds: 20 }),
  ]);
  assertEquals(results.map((r) => r.placement), ["archive", "archive", "clip"]);
});

Deno.test("filing place - a channel title falls back to the handle", () => {
  const results = place(
    [1, 2, 3, 4, 5].map(() =>
      row({ channelKey: "a.example:acct", channelHandle: "acct" })
    ),
  );
  assertEquals(results.find((r) => r.newChannel)?.newChannel?.title, "acct");
});

Deno.test("filing place - an existing auto channel is joined by a lone video", () => {
  const existing = playlist({
    playlistUrl: "auto:a.example:acct",
    urlSegments: [],
  });
  const [placed] = place([row({ channelKey: "a.example:acct" })], [existing]);
  assertEquals(placed.placement, "channel");
  assertEquals(placed.playlistUrl, "auto:a.example:acct");
  assertEquals(placed.newChannel, undefined);
});

Deno.test("filing place - a null channel never forms a group", () => {
  const results = place([1, 2, 3, 4].map(() => row({ channelKey: null })));
  assertEquals(results.map((r) => r.placement), [
    "archive",
    "archive",
    "archive",
    "archive",
  ]);
});

Deno.test("filing place - a clip or archive row is reconsidered, a playlist or channel row stays put", () => {
  const archived = row({
    durationSeconds: 10,
    filing: { placement: "archive", playlistUrl: null, locked: false },
  });
  const clipped = row({
    realPlaylistUrl: "https://a.example/p/1",
    filing: { placement: "clip", playlistUrl: null, locked: false },
  });
  const filed = row({
    realPlaylistUrl: "https://a.example/p/other",
    durationSeconds: 10,
    hasFiledMapping: true,
    filing: {
      placement: "channel",
      playlistUrl: "auto:a.example:acct",
      locked: false,
    },
  });
  const [a, c, f] = place([archived, clipped, filed]);
  assertEquals(a.placement, "clip");
  assertEquals(c.placement, "playlist");
  assertEquals(f.placement, "channel");
  assertEquals(f.playlistUrl, "auto:a.example:acct");
});

Deno.test("filing place - a locked row is returned unchanged", () => {
  const locked = row({
    durationSeconds: 10,
    realPlaylistUrl: "https://a.example/p/1",
    filing: { placement: "archive", playlistUrl: null, locked: true },
  });
  const [placed] = place([locked]);
  assertEquals(placed, {
    videoUrl: locked.videoUrl,
    placement: "archive",
    playlistUrl: null,
    locked: true,
  });
});

Deno.test("filing place - a filed video you removed becomes a locked archive row", () => {
  const noPlaylist = row({
    filing: { placement: "playlist", playlistUrl: null, locked: false },
  });
  const noMapping = row({
    hasFiledMapping: false,
    filing: {
      placement: "channel",
      playlistUrl: "auto:a.example:acct",
      locked: false,
    },
  });
  for (const placed of place([noPlaylist, noMapping])) {
    assertEquals(placed.placement, "archive");
    assertEquals(placed.playlistUrl, null);
    assertEquals(placed.locked, true);
  }
});

Deno.test("filing place - channel-like needs a big enough, dominant owner", () => {
  assertEquals(isChannelLike(new Map([["a", 8], ["b", 2]])), true);
  assertEquals(isChannelLike(new Map([["a", 2]])), false);
  assertEquals(isChannelLike(new Map([["a", 7], ["b", 3]])), false);
  assertEquals(isChannelLike(new Map()), false);
});

Deno.test("filing place - a handle match beats a clip", () => {
  // Rule 1 comes before the clip rule, so a short post from a known account
  // joins that account's playlist instead of the Clips shelf.
  const known = [playlist({
    playlistUrl: "https://match.example/@match-me/videos",
    site: "match.example",
    urlSegments: ["@match-me", "videos"],
  })];
  const [placed] = place(
    [row({
      site: "match.example",
      channelHandle: "match-me",
      durationSeconds: 30,
    })],
    known,
  );
  assertEquals(placed.placement, "playlist");
});

Deno.test("filing place - rows already in a playlist do not count toward a channel", () => {
  const results = place([
    row({
      channelKey: "a.example:acct",
      realPlaylistUrl: "https://a.example/p/1",
    }),
    row({ channelKey: "a.example:acct" }),
    row({ channelKey: "a.example:acct" }),
  ]);
  assertEquals(results.map((r) => r.placement), [
    "playlist",
    "archive",
    "archive",
  ]);
  assertEquals(results.some((r) => r.newChannel), false);
});

Deno.test("filing place - the URL side is compared without case or @", () => {
  const known = [playlist({
    playlistUrl: "https://a.example/@Match-Me/videos",
    urlSegments: ["@Match-Me", "videos"],
  })];
  assertEquals(
    channelFromUploader(row({ channelHandle: "match-me" }), known),
    "https://a.example/@Match-Me/videos",
  );
  const bare = [playlist({
    playlistUrl: "https://a.example/MATCH-ME",
    urlSegments: ["MATCH-ME"],
  })];
  assertEquals(
    channelFromUploader(row({ channelHandle: "match-me" }), bare),
    "https://a.example/MATCH-ME",
  );
});

Deno.test("filing place - videos with no known owner never make a channel", () => {
  // 10 unknown videos are not "one account": the unknown bucket counts toward
  // the total and can never be the dominant owner.
  assertEquals(isChannelLike(new Map([[UNKNOWN_OWNER, 10]])), false);
  assertEquals(
    isChannelLike(new Map([[UNKNOWN_OWNER, 2], ["a", 8]])),
    true,
  );
  assertEquals(
    isChannelLike(new Map([[UNKNOWN_OWNER, 3], ["a", 7]])),
    false,
  );
});

// ---------------------------------------------------------------------------
// 05c Task 1: an uploader only ever lands in one account's own playlist
// ---------------------------------------------------------------------------

Deno.test("filing place - a handle matching a playlist that is not channel-like matches nothing", () => {
  const curated = playlist({
    playlistUrl: "https://a.example/@acct/playlists/best-of",
    urlSegments: ["@acct", "playlists", "best-of"],
    channelLike: false,
  });
  const r = row({ channelHandle: "acct", durationSeconds: 30 });
  assertEquals(channelFromUploader(r, [curated]), null);
  // It goes on to the clip rule instead.
  assertEquals(place([r], [curated])[0].placement, "clip");

  const long = row({ channelHandle: "acct", durationSeconds: 600 });
  assertEquals(place([long], [curated])[0].placement, "archive");
});

Deno.test("filing place - a handle that matches both a channel-like and a curated playlist picks the channel-like one", () => {
  const curated = playlist({
    playlistUrl: "https://a.example/@acct/curated",
    urlSegments: ["@acct", "curated"],
    channelLike: false,
    monitored: true,
    createdAt: new Date("2020-01-01"),
  });
  const own = playlist({
    playlistUrl: "https://a.example/@acct/videos",
    urlSegments: ["@acct", "videos"],
    channelLike: true,
    createdAt: new Date("2025-01-01"),
  });
  assertEquals(
    channelFromUploader(row({ channelHandle: "acct" }), [curated, own]),
    "https://a.example/@acct/videos",
  );
});

Deno.test("filing place - with no handle match, a channel id equal to a URL segment matches on the same site only", () => {
  const known = [playlist({
    playlistUrl: "https://match.example/channel/UCAbC123/videos",
    site: "match.example",
    urlSegments: ["channel", "UCAbC123", "videos"],
  })];
  const hit = row({ site: "match.example", channelId: "ucabc123" });
  const otherSite = row({ site: "other.example", channelId: "ucabc123" });
  assertEquals(
    channelFromUploader(hit, known),
    "https://match.example/channel/UCAbC123/videos",
  );
  assertEquals(channelFromUploader(otherSite, known), null);
  assertEquals(place([hit], known)[0].placement, "playlist");
});

Deno.test("filing place - a channel id only matches a channel-like playlist", () => {
  const known = [playlist({
    playlistUrl: "https://a.example/channel/UCx/playlists",
    urlSegments: ["channel", "UCx", "playlists"],
    channelLike: false,
  })];
  assertEquals(channelFromUploader(row({ channelId: "ucx" }), known), null);
});

Deno.test("filing place - a channel id that is a URL word matches nothing", () => {
  const known = [playlist({
    site: "match.example",
    urlSegments: ["@x", "videos", "channel", "user", "playlist"],
  })];
  for (const word of URL_WORDS) {
    assertEquals(
      channelFromUploader(
        row({ site: "match.example", channelId: word }),
        known,
      ),
      null,
    );
  }
});

Deno.test("filing place - a handle match wins over a channel id match when they differ", () => {
  const byHandle = playlist({
    playlistUrl: "https://a.example/@handle/videos",
    urlSegments: ["@handle", "videos"],
    createdAt: new Date("2025-06-01"),
  });
  const byId = playlist({
    playlistUrl: "https://a.example/channel/ucid",
    urlSegments: ["channel", "ucid"],
    createdAt: new Date("2020-01-01"),
    monitored: true,
  });
  assertEquals(
    channelFromUploader(
      row({ channelHandle: "handle", channelId: "ucid" }),
      [byId, byHandle],
    ),
    "https://a.example/@handle/videos",
  );
  // With no handle match, the id match is used.
  assertEquals(
    channelFromUploader(
      row({ channelHandle: "elsewhere", channelId: "ucid" }),
      [byId, byHandle],
    ),
    "https://a.example/channel/ucid",
  );
});

Deno.test("filing place - the id match keeps the tie-break: monitored first, then the oldest", () => {
  const old = playlist({
    playlistUrl: "https://a.example/channel/ucid/old",
    urlSegments: ["channel", "ucid", "old"],
    createdAt: new Date("2024-01-01"),
  });
  const newer = playlist({
    playlistUrl: "https://a.example/channel/ucid/new",
    urlSegments: ["channel", "ucid", "new"],
    createdAt: new Date("2025-01-01"),
  });
  const monitored = playlist({
    playlistUrl: "https://a.example/channel/ucid/live",
    urlSegments: ["channel", "ucid", "live"],
    createdAt: new Date("2026-01-01"),
    monitored: true,
  });
  const r = row({ channelId: "ucid" });
  assertEquals(
    channelFromUploader(r, [newer, old]),
    "https://a.example/channel/ucid/old",
  );
  assertEquals(
    channelFromUploader(r, [newer, monitored, old]),
    "https://a.example/channel/ucid/live",
  );
});

Deno.test("filing place - a row already placed in a playlist under the old rule stays put", () => {
  // The playlist is no longer channel-like, but the filing row was written
  // under the older rule. Only new and reconsidered rows see the new one.
  const curated = playlist({
    playlistUrl: "https://a.example/@acct/curated",
    urlSegments: ["@acct", "curated"],
    channelLike: false,
  });
  const filed = row({
    channelHandle: "acct",
    hasFiledMapping: true,
    filing: {
      placement: "playlist",
      playlistUrl: "https://a.example/@acct/curated",
      locked: false,
    },
  });
  const [placed] = place([filed], [curated]);
  assertEquals(placed.placement, "playlist");
  assertEquals(placed.playlistUrl, "https://a.example/@acct/curated");
  assertEquals(placed.locked, false);
});

Deno.test("filing place - a monitored channel keeps its videos by channel key, whatever its URL", () => {
  // Monitor channel renamed `auto:a.example:acct-id` to the channel's scraped
  // URL, which names neither the handle nor the id and sits on another host.
  // Only the key the job made it for still ties the account to it.
  const promoted = playlist({
    playlistUrl: "https://channels.a.example/u/12345",
    site: "channels.a.example",
    urlSegments: ["u", "12345"],
    monitored: true,
    channelKey: "a.example:acct-id",
  });
  const video = row({
    channelKey: "a.example:acct-id",
    channelHandle: "renamed-handle",
    channelId: "acct-id",
  });

  assertEquals(
    channelFromUploader(video, [promoted]),
    "https://channels.a.example/u/12345",
  );
  // One new video is filed there, not sent to Archive...
  assertEquals(place([video], [promoted])[0], {
    videoUrl: video.videoUrl,
    placement: "playlist",
    playlistUrl: "https://channels.a.example/u/12345",
    locked: false,
  });
  // ...and five don't make a second auto channel beside it.
  const five = Array.from(
    { length: 5 },
    () =>
      row({ channelKey: "a.example:acct-id", channelHandle: "renamed-handle" }),
  );
  for (const result of place(five, [promoted])) {
    assertEquals(result.placement, "playlist");
    assertEquals(result.playlistUrl, "https://channels.a.example/u/12345");
    assertEquals(result.newChannel, undefined);
  }
});

Deno.test("filing place - a channel key match skips the job's own auto rows and prefers a monitored one", () => {
  const video = row({ channelKey: "a.example:acct-id" });
  const auto = playlist({
    playlistUrl: "auto:a.example:acct-id",
    site: "",
    urlSegments: [],
    channelKey: "a.example:acct-id",
  });
  // An auto row is joined as a channel placement, not matched as a playlist.
  assertEquals(channelFromUploader(video, [auto]), null);
  assertEquals(place([video], [auto])[0].placement, "channel");

  const older = playlist({
    playlistUrl: "https://a.example/older",
    channelKey: "a.example:acct-id",
    createdAt: new Date("2024-01-01T00:00:00Z"),
  });
  const watched = playlist({
    playlistUrl: "https://a.example/watched",
    channelKey: "a.example:acct-id",
    monitored: true,
  });
  assertEquals(
    channelFromUploader(video, [older, watched]),
    "https://a.example/watched",
  );
  // A playlist that took the key in a fold and is now curated or mixed
  // doesn't collect the uploader's videos.
  assertEquals(
    channelFromUploader(video, [
      playlist({ channelKey: "a.example:acct-id", channelLike: false }),
    ]),
    null,
  );
  // Another account's key never matches.
  assertEquals(
    channelFromUploader(row({ channelKey: "a.example:other" }), [watched]),
    null,
  );
});
