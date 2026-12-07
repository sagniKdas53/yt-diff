import { assert, assertEquals, assertRejects } from "std/assert/mod.ts";
import { Op } from "sequelize";
import {
  PlaylistMetadata,
  PlaylistVideoMapping,
  sequelize,
  VideoFiling,
  VideoMetadata,
} from "../src/db/models.ts";
import { createDbFilingStore } from "../src/handlers/filing/store.ts";
import {
  type AutoChannelSample,
  type FilingGroup,
  type FilingStore,
  type Fold,
  planFolds,
  runFilingSweep,
  type UndoCandidates,
  undoFiling,
  type UndoPlan,
} from "../src/handlers/filing/sweep.ts";
import {
  filedPosition,
  nextRealPosition,
} from "../src/handlers/filing/positions.ts";
import { RULES_VERSION } from "../src/handlers/filing/rules.ts";
import type {
  KnownPlaylist,
  UnlistedRow,
} from "../src/handlers/filing/place.ts";
import { clearMappingsForReindex } from "../src/handlers/pipeline/listing.ts";
import {
  findDuplicatePlaylists,
  mergeVideoRecords,
} from "../src/handlers/pipeline/dedup.ts";
import { createMutationHandlers } from "../src/handlers/playlists/mutations.ts";

// ---------------------------------------------------------------------------
// A fake store: the sweep's decisions are tested without a database
// ---------------------------------------------------------------------------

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

function fakeStore(
  data: {
    rows?: UnlistedRow[];
    playlists?: KnownPlaylist[];
    owners?: Map<string, Map<string, number>>;
    undo?: UndoCandidates;
    withoutFacets?: number;
    failOn?: string;
    samples?: AutoChannelSample[];
    failFold?: boolean;
  } = {},
) {
  const calls = {
    order: [] as string[],
    ownersGiven: [] as Array<Map<string, Map<string, number>>>,
    groups: [] as FilingGroup[],
    folds: [] as Fold[],
    undone: [] as UndoPlan[],
  };
  const store: FilingStore = {
    countWithoutFacets: () => Promise.resolve(data.withoutFacets ?? 0),
    loadUnlisted: () => Promise.resolve(data.rows ?? []),
    loadPlaylists: (owners) => {
      calls.order.push("loadPlaylists");
      calls.ownersGiven.push(owners);
      return Promise.resolve(data.playlists ?? []);
    },
    loadOwnerCounts: () => {
      calls.order.push("loadOwnerCounts");
      return Promise.resolve(data.owners ?? new Map());
    },
    writeGroup: (group) => {
      calls.order.push("writeGroup");
      if (data.failOn !== undefined && group.playlistUrl === data.failOn) {
        return Promise.reject(new Error("boom"));
      }
      calls.groups.push(group);
      return Promise.resolve();
    },
    loadAutoChannelSamples: () => {
      calls.order.push("loadAutoChannelSamples");
      return Promise.resolve(data.samples ?? []);
    },
    foldChannel: (fold) => {
      calls.order.push("foldChannel");
      if (data.failFold) return Promise.reject(new Error("boom"));
      calls.folds.push(fold);
      return Promise.resolve(2);
    },
    loadUndoCandidates: () =>
      Promise.resolve(
        data.undo ??
          {
            negativeMappings: [],
            filingRows: 0,
            lockedFilingRows: 0,
            playlists: [],
          },
      ),
    applyUndo: (plan) => {
      calls.undone.push(plan);
      return Promise.resolve();
    },
  };
  return { store, calls };
}

const longVideos = (key: string, n: number) =>
  Array.from(
    { length: n },
    () => row({ channelKey: key, channelName: "Chan" }),
  );

Deno.test("filing sweep - a dry run returns the summary and writes nothing", async () => {
  const { store, calls } = fakeStore({
    rows: [
      row({ durationSeconds: 10 }),
      row(),
      ...longVideos("a.example:acct", 5),
    ],
    owners: new Map([["https://p", new Map([["a", 9], ["b", 1]])]]),
  });
  const summary = await runFilingSweep({ apply: false }, store);
  assertEquals(summary.considered, 7);
  assertEquals(summary.toClips, 1);
  assertEquals(summary.toArchive, 1);
  assertEquals(summary.toChannel, 5);
  assertEquals(summary.newChannels, 1);
  assertEquals(summary.channelLikePlaylists, 1);
  assertEquals(calls.groups.length, 0);
  assertEquals(calls.folds.length, 0);
});

Deno.test("filing sweep - owner counts are read before anything is placed or written, and shape the playlists", async () => {
  const owners = new Map([["https://p", new Map([["a", 9], ["b", 1]])]]);
  const { store, calls } = fakeStore({
    rows: [row({ durationSeconds: 10 })],
    owners,
  });
  await runFilingSweep({ apply: true }, store);
  // The counts decide which playlists an uploader can match, so they have to
  // come from before this sweep adds mappings of its own.
  assert(
    calls.order.indexOf("loadOwnerCounts") <
      calls.order.indexOf("loadPlaylists"),
  );
  assert(
    calls.order.indexOf("loadOwnerCounts") <
      calls.order.indexOf("writeGroup"),
  );
  assertEquals(calls.ownersGiven.length, 1);
  assertEquals(calls.ownersGiven[0], owners);
});

Deno.test("filing sweep - rows are stamped with the current rules version", async () => {
  const { store, calls } = fakeStore({ rows: [row({ durationSeconds: 10 })] });
  await runFilingSweep({ apply: true }, store);
  assertEquals(calls.groups[0].rulesVersion, RULES_VERSION);
  assertEquals(RULES_VERSION, 3);
});

Deno.test("filing sweep - a filed mapping's position is minus its added time in seconds, never positive", async () => {
  const added = new Date("2026-03-04T05:06:07.999Z");
  assertEquals(filedPosition(added), -Math.floor(added.getTime() / 1000));
  assert(filedPosition(new Date(0)) < 0, "even the epoch must be negative");
  assert(filedPosition(new Date(500)) < 0);

  const { store, calls } = fakeStore({
    rows: longVideos("a.example:acct", 5).map((r) => ({
      ...r,
      addedAt: added,
    })),
  });
  await runFilingSweep({ apply: true }, store);
  const items = calls.groups.flatMap((g) => g.items);
  assertEquals(items.length, 5);
  for (const item of items) {
    assertEquals(item.position, -Math.floor(added.getTime() / 1000));
  }
});

Deno.test("filing sweep - a video already in the playlist gets no second mapping", async () => {
  const known: KnownPlaylist = {
    playlistUrl: "https://a.example/p/1",
    site: "a.example",
    urlSegments: ["p", "1"],
    monitored: false,
    createdAt: new Date("2025-01-01"),
    channelLike: true,
  };
  const inPlaylist = row({ realPlaylistUrl: "https://a.example/p/1" });
  const byHandle = row({ channelHandle: "p" });
  const { store, calls } = fakeStore({
    rows: [inPlaylist, byHandle],
    playlists: [known],
  });
  await runFilingSweep({ apply: true }, store);
  const items = calls.groups.flatMap((g) => g.items);
  const byUrl = new Map(items.map((i) => [i.videoUrl, i]));
  assertEquals(byUrl.get(inPlaylist.videoUrl)?.createMapping, false);
  assertEquals(byUrl.get(byHandle.videoUrl)?.createMapping, true);
});

Deno.test("filing sweep - a new channel has the auto-channel values", async () => {
  const { store, calls } = fakeStore({ rows: longVideos("a.example:acct", 5) });
  await runFilingSweep({ apply: true }, store);
  const group = calls.groups.find((g) => g.playlistUrl !== null)!;
  assertEquals(group.playlistUrl, "auto:a.example:acct");
  assertEquals(group.createPlaylist, {
    playlistUrl: "auto:a.example:acct",
    title: "Chan",
    kind: "channel",
    origin: "auto",
    sortOrder: -1,
    monitoringType: "N/A",
    saveDirectory: "",
    // Kept on the row, so Monitor channel can rename the URL without losing
    // which account it is.
    channelKey: "a.example:acct",
  });
});

Deno.test("filing sweep - an existing auto playlist is reused, not created again", async () => {
  const existing: KnownPlaylist = {
    playlistUrl: "auto:a.example:acct",
    site: "",
    urlSegments: [],
    monitored: false,
    createdAt: new Date("2025-01-01"),
    channelLike: true,
  };
  const { store, calls } = fakeStore({
    rows: longVideos("a.example:acct", 3),
    playlists: [existing],
  });
  const summary = await runFilingSweep({ apply: true }, store);
  assertEquals(summary.newChannels, 0);
  assertEquals(calls.groups[0].createPlaylist, undefined);
});

Deno.test("filing sweep - one failing group is logged and the rest still run", async () => {
  const { store, calls } = fakeStore({
    rows: [
      ...longVideos("a.example:bad", 5),
      ...longVideos("a.example:good", 5),
      row({ durationSeconds: 5 }),
    ],
    failOn: "auto:a.example:bad",
  });
  const summary = await runFilingSweep({ apply: true }, store);
  assertEquals(summary.failedGroups, 1);
  // The failed group's rows are not counted as filed, so the next run retries.
  assertEquals(summary.toChannel, 5);
  assertEquals(summary.toClips, 1);
  assertEquals(
    calls.groups.map((g) => g.playlistUrl).sort(),
    [null, "auto:a.example:good"].sort(),
  );
});

Deno.test("filing sweep - a second run over filed rows changes nothing", async () => {
  const filed = longVideos("a.example:acct", 3).map((r) => ({
    ...r,
    hasFiledMapping: true,
    filing: {
      placement: "channel" as const,
      playlistUrl: "auto:a.example:acct",
      locked: false,
    },
  }));
  const clip = row({
    durationSeconds: 3,
    filing: { placement: "clip", playlistUrl: null, locked: false },
  });
  const { store, calls } = fakeStore({ rows: [...filed, clip] });
  const summary = await runFilingSweep({ apply: true }, store);
  assertEquals(summary.unchanged, 4);
  assertEquals(summary.toChannel + summary.toClips + summary.toArchive, 0);
  assertEquals(calls.groups.length, 0);
});

Deno.test("filing sweep - a sweep counts channel-like playlists without relabelling them, and reports rows it could not judge", async () => {
  const { store } = fakeStore({
    rows: [],
    owners: new Map([
      ["https://dominant", new Map([["a", 9], ["b", 1]])],
      ["https://mixed", new Map([["a", 5], ["b", 5]])],
    ]),
    withoutFacets: 7,
  });
  const summary = await runFilingSweep({ apply: true }, store);
  // The store has no way left to change a playlist's kind: the sweep only
  // reads it, for matching.
  assert(!("markChannelLike" in store));
  assertEquals(summary.channelLikePlaylists, 1);
  assertEquals(summary.withoutFacets, 7);
});

Deno.test("filing store - a playlist is channel-like by its kind, or by its videos while still of kind playlist", async () => {
  const rows = [
    ["https://a.example/own", "playlist", [9, 1]],
    ["https://a.example/mixed", "playlist", [5, 5]],
    ["https://a.example/flipped", "channel", [5, 5]],
  ].map(([playlistUrl, kind]) => ({
    playlistUrl,
    kind,
    monitoringType: "N/A",
    createdAt: new Date("2025-01-01"),
  }));
  const restore = stub(
    PlaylistMetadata,
    "findAll",
    () => Promise.resolve(rows),
  );
  try {
    const owners = new Map<string, Map<string, number>>([
      ["https://a.example/own", new Map([["a", 9], ["b", 1]])],
      ["https://a.example/mixed", new Map([["a", 5], ["b", 5]])],
      ["https://a.example/flipped", new Map([["a", 5], ["b", 5]])],
    ]);
    const playlists = await createDbFilingStore().loadPlaylists(owners);
    assertEquals(
      Object.fromEntries(playlists.map((p) => [p.playlistUrl, p.channelLike])),
      {
        "https://a.example/own": true,
        "https://a.example/mixed": false,
        "https://a.example/flipped": true,
      },
    );
  } finally {
    restore();
  }
});

Deno.test("filing undo - the filing rows you made by removing a video are kept, and not counted as removed", async () => {
  const undo: UndoCandidates = {
    negativeMappings: [],
    // Eight rows are the job's own; three record something you did.
    filingRows: 8,
    lockedFilingRows: 3,
    playlists: [],
  };
  const { store, calls } = fakeStore({ undo });
  const dry = await undoFiling({ apply: false }, store);
  assertEquals(calls.undone.length, 0);
  assertEquals(dry.filingRowsRemoved, 8);
  assertEquals(dry.lockedKept, 3);
  const applied = await undoFiling({ apply: true }, store);
  assertEquals(applied, dry);
});

Deno.test("filing store - undo deletes only the filing rows that aren't locked, and parks the rest in Archive", async () => {
  const destroyed: AnyRecord[] = [];
  const updated: Array<{ values: AnyRecord; where: AnyRecord }> = [];
  const counted: AnyRecord[] = [];
  const restores = [
    stub(
      sequelize,
      "transaction",
      (fn: (t: unknown) => Promise<void>) => fn({}),
    ),
    stub(PlaylistVideoMapping, "destroy", () => Promise.resolve(0)),
    stub(VideoFiling, "destroy", (opts: AnyRecord) => {
      destroyed.push(opts.where);
      return Promise.resolve(0);
    }),
    stub(VideoFiling, "update", (values: AnyRecord, opts: AnyRecord) => {
      updated.push({ values, where: opts.where });
      return Promise.resolve([0]);
    }),
    stub(VideoFiling, "count", (opts: AnyRecord) => {
      counted.push(opts.where);
      return Promise.resolve(0);
    }),
    stub(PlaylistVideoMapping, "findAll", () => Promise.resolve([])),
    stub(sequelize, "query", () => Promise.resolve([])),
  ];
  try {
    const store = createDbFilingStore();
    const found = await store.loadUndoCandidates();
    assertEquals(found.filingRows, 0);
    await store.applyUndo({
      mappingIds: [],
      removeAutoPlaylists: [],
      resetKinds: [],
    });
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
  assertEquals(counted, [{ locked: false }, { locked: true }]);
  // A locked row is something you did. Deleting it would let the next sweep
  // file the video again, so it stays, with nowhere to point to.
  assertEquals(destroyed, [{ locked: false }]);
  assertEquals(updated.length, 1);
  assertEquals(updated[0].values, { placement: "archive", playlistUrl: null });
  assertEquals(updated[0].where.locked, true);
});

Deno.test("filing undo - removes only negative mappings and only empty auto playlists", async () => {
  const undo: UndoCandidates = {
    negativeMappings: [
      { id: "m1", playlistUrl: "auto:emptied" },
      { id: "m2", playlistUrl: "auto:emptied" },
      { id: "m3", playlistUrl: "auto:kept" },
      { id: "m4", playlistUrl: "https://user" },
    ],
    filingRows: 9,
    lockedFilingRows: 0,
    playlists: [
      {
        playlistUrl: "auto:emptied",
        origin: "auto",
        kindSetByFiling: false,
        mappingCount: 2,
      },
      // Someone added a real mapping, so it is not left empty.
      {
        playlistUrl: "auto:kept",
        origin: "auto",
        kindSetByFiling: false,
        mappingCount: 2,
      },
      {
        playlistUrl: "https://user",
        origin: "user",
        kindSetByFiling: true,
        mappingCount: 1,
      },
    ],
  };
  const { store, calls } = fakeStore({ undo });

  const dry = await undoFiling({ apply: false }, store);
  assertEquals(calls.undone.length, 0);
  assertEquals(dry, {
    mappingsRemoved: 4,
    filingRowsRemoved: 9,
    channelsRemoved: 1,
    kindsReset: 1,
    lockedKept: 0,
  });

  await undoFiling({ apply: true }, store);
  assertEquals(calls.undone.length, 1);
  assertEquals(calls.undone[0].mappingIds.sort(), ["m1", "m2", "m3", "m4"]);
  assertEquals(calls.undone[0].removeAutoPlaylists, ["auto:emptied"]);
  assertEquals(calls.undone[0].resetKinds, ["https://user"]);
});

Deno.test("filing undo - keeps a promoted channel and a user playlist that was always a channel", async () => {
  const undo: UndoCandidates = {
    negativeMappings: [{ id: "m1", playlistUrl: "https://promoted" }],
    filingRows: 1,
    lockedFilingRows: 0,
    playlists: [
      // Promoted by Monitor channel: origin is user now, and the job did not
      // set its kind.
      {
        playlistUrl: "https://promoted",
        origin: "user",
        kindSetByFiling: false,
        mappingCount: 1,
      },
    ],
  };
  const { store, calls } = fakeStore({ undo });
  await undoFiling({ apply: true }, store);
  assertEquals(calls.undone[0].removeAutoPlaylists, []);
  assertEquals(calls.undone[0].resetKinds, []);
});

// ---------------------------------------------------------------------------
// Existing code that has to learn about filed rows
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
type AnyRecord = Record<string, any>;

/** Shadows an inherited static or instance property; the returned fn restores. */
function stub(target: object, name: string, impl: unknown): () => void {
  const own = Object.prototype.hasOwnProperty.call(target, name);
  const original = (target as AnyRecord)[name];
  (target as AnyRecord)[name] = impl;
  return () => {
    if (own) (target as AnyRecord)[name] = original;
    else delete (target as AnyRecord)[name];
  };
}

Deno.test("reindex - a Full re-index clears only real positions, not filed videos", async () => {
  let where: AnyRecord | null = null;
  const restore = stub(PlaylistVideoMapping, "destroy", (opts: AnyRecord) => {
    where = opts.where;
    return Promise.resolve(0);
  });
  try {
    await clearMappingsForReindex("https://x/playlist", "Full", false);
    assert(where !== null, "the mappings must be cleared");
    const cleared = where as AnyRecord;
    assertEquals(cleared.playlistUrl, "https://x/playlist");
    assertEquals(cleared.positionInPlaylist, { [Op.gte]: 0 });
  } finally {
    restore();
  }
});

function responseStub() {
  const out: { status?: number; body?: string } = {};
  return {
    out,
    response: {
      headersSent: false,
      setHeader: () => {},
      writeHead: (status: number) => {
        out.status = status;
      },
      write: () => {},
      end: (chunk?: string) => {
        out.body = chunk;
      },
    },
  };
}

async function deletePlaylistWith(sortOrder: number) {
  const decrements: AnyRecord[] = [];
  const restores = [
    stub(PlaylistMetadata, "findByPk", () =>
      Promise.resolve({
        title: "T",
        sortOrder,
        saveDirectory: "",
        destroy: () => Promise.resolve(),
      })),
    stub(sequelize, "transaction", () =>
      Promise.resolve({
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      })),
    stub(PlaylistMetadata, "decrement", (_f: string, opts: AnyRecord) => {
      decrements.push(opts);
      return Promise.resolve();
    }),
    stub(PlaylistVideoMapping, "destroy", () => Promise.resolve(0)),
  ];
  try {
    const handlers = createMutationHandlers({
      // deno-lint-ignore no-explicit-any
      listItemsConcurrently: (() => Promise.resolve()) as any,
      safeEmit: () => {},
    });
    const { response, out } = responseStub();
    await handlers.processDeletePlaylistRequest(
      {
        playListUrl: "auto:a.example:acct",
        deletePlaylist: true,
        deleteAllVideosInPlaylist: false,
        cleanUp: false,
      },
      response,
    );
    return { decrements, status: out.status };
  } finally {
    restores.reverse().forEach((r) => r());
  }
}

Deno.test("delplay - deleting an auto channel leaves every other sortOrder alone", async () => {
  const { decrements, status } = await deletePlaylistWith(-1);
  assertEquals(status, 200);
  assertEquals(decrements.length, 0);
});

Deno.test("delplay - deleting a listed playlist still closes the gap behind it", async () => {
  const { decrements } = await deletePlaylistWith(3);
  assertEquals(decrements.length, 1);
  assertEquals(decrements[0].where, { sortOrder: { [Op.gt]: 3 } });
});

async function mergeDuplicateAt(removedPosition: number) {
  const decrements: AnyRecord[] = [];
  const meta = (url: string) => ({
    getDataValue: (key: string) => (key === "videoUrl" ? url : null),
    update: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
  });
  const duplicateMapping = {
    getDataValue: (key: string) =>
      ({
        playlistUrl: "https://p/1",
        positionInPlaylist: removedPosition,
      })[key],
    destroy: () => Promise.resolve(),
    update: () => Promise.resolve(),
  };
  const restores = [
    stub(sequelize, "transaction", () =>
      Promise.resolve({
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      })),
    stub(
      VideoMetadata,
      "findOne",
      (opts: AnyRecord) => Promise.resolve(meta(opts.where.videoUrl)),
    ),
    stub(
      PlaylistVideoMapping,
      "findAll",
      () => Promise.resolve([duplicateMapping]),
    ),
    stub(
      PlaylistVideoMapping,
      "findOne",
      () => Promise.resolve({ getDataValue: () => 4 }),
    ),
    stub(PlaylistVideoMapping, "decrement", (_f: string, opts: AnyRecord) => {
      decrements.push(opts);
      return Promise.resolve();
    }),
  ];
  try {
    await mergeVideoRecords({
      videoId: "id",
      urls: ["canon", "dup"],
      canonicalUrl: "canon",
      canonicalReason: "test",
      canonicalPlaylists: [],
      duplicateUrls: ["dup"],
    });
    return decrements;
  } finally {
    restores.reverse().forEach((r) => r());
  }
}

Deno.test("dedup - merging a duplicate with a filed position decrements nothing", async () => {
  assertEquals((await mergeDuplicateAt(-1700000000)).length, 0);
});

Deno.test("dedup - merging a duplicate at a real position closes the gap", async () => {
  const decrements = await mergeDuplicateAt(2);
  assertEquals(decrements.length, 1);
  assertEquals(decrements[0].where.positionInPlaylist, { [Op.gt]: 2 });
});

Deno.test("dedup - auto channels are never offered as duplicate playlists", async () => {
  const playlistRow = (url: string) => ({
    getDataValue: (key: string) =>
      ({
        playlistUrl: url,
        saveDirectory: "",
        updatedAt: new Date("2026-01-01"),
      })[key],
  });
  // A key built from a channel URL can carry a tracking parameter, and the
  // canonicalizer strips those: these two distinct channels would look like
  // one playlist, and the merge would fold one into the other.
  const restore = stub(PlaylistMetadata, "findAll", () =>
    Promise.resolve([
      playlistRow("auto:a.example:https://a.example/u/x"),
      playlistRow("auto:a.example:https://a.example/u/x?utm_source=feed"),
    ]));
  try {
    assertEquals(await findDuplicatePlaylists(), []);
  } finally {
    restore();
  }
});

Deno.test("listing - the next position after a filed-only playlist is 1", () => {
  assertEquals(nextRealPosition(null), 1);
  assertEquals(nextRealPosition(undefined), 1);
  assertEquals(nextRealPosition(-1700000000), 1);
  assertEquals(nextRealPosition(0), 1);
  assertEquals(nextRealPosition(41), 42);
});

Deno.test("filing sweep - a failing read surfaces to the caller", async () => {
  const { store } = fakeStore();
  store.loadUnlisted = () => Promise.reject(new Error("db down"));
  await assertRejects(
    () => runFilingSweep({ apply: false }, store),
    Error,
    "db down",
  );
});

// ---------------------------------------------------------------------------
// 05d Task 2: a job-made channel folds into the real one
// ---------------------------------------------------------------------------

const realChannel = (over: Partial<KnownPlaylist> = {}): KnownPlaylist => ({
  playlistUrl: "https://a.example/@acct/videos",
  site: "a.example",
  urlSegments: ["@acct", "videos"],
  monitored: true,
  createdAt: new Date("2025-01-01"),
  channelLike: true,
  ...over,
});

const autoRow = (over: Partial<KnownPlaylist> = {}): KnownPlaylist => ({
  playlistUrl: "auto:a.example:acct-id",
  site: "",
  urlSegments: [],
  monitored: false,
  createdAt: new Date("2026-01-01"),
  channelLike: true,
  ...over,
});

const sample = (over: Partial<AutoChannelSample> = {}): AutoChannelSample => ({
  playlistUrl: "auto:a.example:acct-id",
  site: "a.example",
  channelKey: "a.example:acct-id",
  channelHandle: "acct",
  channelId: "acct-id",
  ...over,
});

Deno.test("filing fold - a job-made channel folds into a channel-like playlist for the same uploader", () => {
  assertEquals(planFolds([sample()], [realChannel(), autoRow()]), [{
    autoUrl: "auto:a.example:acct-id",
    playlistUrl: "https://a.example/@acct/videos",
  }]);
});

Deno.test("filing fold - nothing folds into a curated playlist, another site, or another auto channel", () => {
  assertEquals(
    planFolds([sample()], [realChannel({ channelLike: false }), autoRow()]),
    [],
  );
  assertEquals(
    planFolds([sample()], [realChannel({ site: "b.example" })]),
    [],
  );
  assertEquals(
    planFolds([sample()], [autoRow({
      playlistUrl: "auto:a.example:other",
      site: "a.example",
      urlSegments: ["acct"],
    })]),
    [],
  );
});

Deno.test("filing fold - a channel id matches when the handle doesn't", () => {
  const byId = realChannel({
    playlistUrl: "https://a.example/channel/acct-id",
    urlSegments: ["channel", "acct-id"],
  });
  assertEquals(
    planFolds([sample({ channelHandle: null })], [byId]),
    [{
      autoUrl: "auto:a.example:acct-id",
      playlistUrl: "https://a.example/channel/acct-id",
    }],
  );
});

Deno.test("filing fold - an auto channel left beside a monitored one folds into it by key", () => {
  // Before the key was kept, new videos from a monitored channel whose URL
  // didn't name the uploader made a second auto channel. The next sweep
  // folds that one back in.
  const promoted = realChannel({
    playlistUrl: "https://a.example/u/12345",
    urlSegments: ["u", "12345"],
    channelKey: "a.example:acct-id",
  });
  assertEquals(planFolds([sample({ channelHandle: "renamed" })], [promoted]), [
    {
      autoUrl: "auto:a.example:acct-id",
      playlistUrl: "https://a.example/u/12345",
    },
  ]);
});

Deno.test("filing sweep - folds run before the videos are read, and a dry run only counts them", async () => {
  const dry = fakeStore({ samples: [sample()], playlists: [realChannel()] });
  const drySummary = await runFilingSweep({ apply: false }, dry.store);
  assertEquals(drySummary.folded, 1);
  assertEquals(dry.calls.folds, []);

  const wet = fakeStore({
    samples: [sample()],
    playlists: [realChannel(), autoRow()],
    rows: [row({ channelKey: "a.example:acct-id" })],
  });
  const summary = await runFilingSweep({ apply: true }, wet.store);
  assertEquals(summary.folded, 1);
  assertEquals(wet.calls.folds, [{
    autoUrl: "auto:a.example:acct-id",
    playlistUrl: "https://a.example/@acct/videos",
  }]);
  assert(
    wet.calls.order.indexOf("foldChannel") <
      wet.calls.order.indexOf("writeGroup"),
  );
  // The folded channel is gone, so a lone video from the account isn't
  // placed back into it.
  assert(
    wet.calls.groups.every((g) => g.playlistUrl !== "auto:a.example:acct-id"),
  );
});

Deno.test("filing sweep - a fold that fails is logged and the sweep goes on", async () => {
  const { store, calls } = fakeStore({
    samples: [sample()],
    playlists: [realChannel(), autoRow()],
    rows: [row({ durationSeconds: 10 })],
    failFold: true,
  });
  const summary = await runFilingSweep({ apply: true }, store);
  assertEquals(summary.folded, 0);
  assertEquals(summary.toClips, 1);
  assertEquals(calls.groups.length, 1);
});
