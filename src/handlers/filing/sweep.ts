import { logger } from "../../logger.ts";
import { filedPosition } from "./positions.ts";
import {
  channelFromUploader,
  isChannelLike,
  type KnownPlaylist,
  type Placement,
  type PlacementKind,
  placeVideos,
  type UnlistedRow,
} from "./place.ts";
import { AUTO_PREFIX, RULES_VERSION } from "./rules.ts";
import { createDbFilingStore } from "./store.ts";

/** How many clip/archive rows one transaction writes. */
const SIMPLE_WRITE_CHUNK = 500;

export interface AutoChannelRecord {
  playlistUrl: string;
  title: string;
  kind: "channel";
  origin: "auto";
  sortOrder: -1;
  monitoringType: "N/A";
  saveDirectory: "";
  channelKey: string;
}

export interface FilingItem {
  videoUrl: string;
  placement: PlacementKind;
  locked: boolean;
  /** Where the filed mapping goes: negative, from `filedPosition`. */
  position: number;
  /** False when the video is already in the playlist for real. */
  createMapping: boolean;
}

/** Everything one transaction writes. A null playlist is filing rows only. */
export interface FilingGroup {
  playlistUrl: string | null;
  createPlaylist?: AutoChannelRecord;
  items: FilingItem[];
  rulesVersion: number;
}

export interface UndoCandidates {
  /** Mappings at negative positions: the job's, by construction. */
  negativeMappings: Array<{ id: string; playlistUrl: string }>;
  /** Filing rows the job wrote, which undo deletes. */
  filingRows: number;
  /**
   * Filing rows that record something you did (you removed the video), which
   * undo keeps: deleting one would let the next sweep file the video again.
   */
  lockedFilingRows: number;
  playlists: Array<{
    playlistUrl: string;
    origin: "user" | "auto";
    /** The sweep flipped this user playlist to kind "channel". */
    kindSetByFiling: boolean;
    mappingCount: number;
  }>;
}

/**
 * One video of a job-made channel, enough to ask `channelFromUploader` whether
 * a real playlist for the same account exists now.
 */
export interface AutoChannelSample {
  playlistUrl: string;
  site: string;
  channelKey: string | null;
  channelHandle: string | null;
  channelId: string | null;
}

/** A job-made channel and the real playlist it folds into. */
export interface Fold {
  autoUrl: string;
  playlistUrl: string;
}

export interface UndoPlan {
  mappingIds: string[];
  removeAutoPlaylists: string[];
  resetKinds: string[];
}

/** Every read and write the sweep makes, injectable as `RetentionStore` is. */
export interface FilingStore {
  /** Unlisted rows whose facets haven't been filled in yet. */
  countWithoutFacets(): Promise<number>;
  loadUnlisted(): Promise<UnlistedRow[]>;
  /**
   * `owners` is `loadOwnerCounts`' result: a playlist of kind "playlist" is
   * channel-like when it passes `isChannelLike` over its counts.
   */
  loadPlaylists(
    owners: Map<string, Map<string, number>>,
  ): Promise<KnownPlaylist[]>;
  /** Videos per owner for each user playlist still of kind "playlist". */
  loadOwnerCounts(): Promise<Map<string, Map<string, number>>>;
  /** One sample video for each job-made channel that still has videos. */
  loadAutoChannelSamples(): Promise<AutoChannelSample[]>;
  /**
   * Moves a job-made channel's videos into a real playlist and removes the
   * job-made row, in one transaction inside the playlist create lock. A video
   * whose filing row is locked isn't moved. Returns how many videos moved.
   */
  foldChannel(fold: Fold): Promise<number>;
  writeGroup(group: FilingGroup): Promise<void>;
  loadUndoCandidates(): Promise<UndoCandidates>;
  applyUndo(plan: UndoPlan): Promise<void>;
}

export interface FilingSummary {
  considered: number;
  toPlaylist: number;
  toChannel: number;
  newChannels: number;
  toClips: number;
  toArchive: number;
  unchanged: number;
  /**
   * Your playlists that count as one account's videos, so an uploader can
   * match them. Only counted: the sweep no longer changes their kind.
   */
  channelLikePlaylists: number;
  /** Job-made channels folded into a real playlist for the same account. */
  folded: number;
  /** Groups whose transaction failed; their rows stay unswept for next time. */
  failedGroups: number;
  /** Unlisted rows skipped because `facets:backfill` hasn't reached them. */
  withoutFacets: number;
}

export interface UndoSummary {
  mappingsRemoved: number;
  /** Not counting the locked rows, which undo keeps. */
  filingRowsRemoved: number;
  /** Filing rows left in place because you removed that video. */
  lockedKept: number;
  channelsRemoved: number;
  kindsReset: number;
}

function isUnchanged(row: UnlistedRow, placement: Placement): boolean {
  const filing = row.filing;
  if (filing === null) return false;
  if (
    filing.placement !== placement.placement ||
    filing.playlistUrl !== placement.playlistUrl ||
    filing.locked !== placement.locked
  ) return false;
  // A filed row whose mapping has gone is a removal, which `placeVideos`
  // already turned into a locked archive row, so this only guards the rest.
  return placement.placement === "playlist" ||
      placement.placement === "channel"
    ? row.hasFiledMapping
    : true;
}

/**
 * Which job-made channels now have a real playlist for the same account: the
 * case where the job made `auto:<channel>` and you added that channel later.
 * The same match a new video gets (`channelFromUploader`), so a fold never
 * goes where a fresh sweep wouldn't send the video. Pure.
 */
export function planFolds(
  samples: AutoChannelSample[],
  playlists: KnownPlaylist[],
): Fold[] {
  const real = playlists.filter((p) => !p.playlistUrl.startsWith(AUTO_PREFIX));
  const folds: Fold[] = [];
  for (const sample of samples) {
    const playlistUrl = channelFromUploader({
      videoUrl: "",
      site: sample.site,
      channelKey: sample.channelKey,
      channelName: null,
      channelHandle: sample.channelHandle,
      channelId: sample.channelId,
      durationSeconds: null,
      addedAt: new Date(0),
      realPlaylistUrl: null,
      filing: null,
      hasFiledMapping: false,
    }, real);
    if (playlistUrl !== null) {
      folds.push({ autoUrl: sample.playlistUrl, playlistUrl });
    }
  }
  return folds;
}

function autoChannel(key: string, title: string): AutoChannelRecord {
  return {
    playlistUrl: `${AUTO_PREFIX}${key}`,
    title,
    kind: "channel",
    origin: "auto",
    sortOrder: -1,
    monitoringType: "N/A",
    saveDirectory: "",
    channelKey: key,
  };
}

/**
 * Files every Unlisted video: places it, then writes one transaction per
 * playlist or channel. A dry run (`apply: false`) returns the same summary and
 * writes nothing. Nothing here deletes, and nothing reads or writes expiry.
 */
export async function runFilingSweep(
  options: { apply: boolean },
  store: FilingStore = createDbFilingStore(),
): Promise<FilingSummary> {
  // Read before anything is placed: whether a playlist is one account's
  // videos decides which playlists an uploader can match, and it has to be
  // judged without the mappings this sweep is about to add.
  const owners = await store.loadOwnerCounts();
  const [loaded, samples] = await Promise.all([
    store.loadPlaylists(owners),
    store.loadAutoChannelSamples(),
  ]);
  let playlists = loaded;

  // Folds go first, so the videos they move are read back below as filed in
  // the real playlist, and nothing is placed into a channel about to go.
  const folds = planFolds(samples, playlists);
  let folded = 0;
  if (options.apply) {
    const gone = new Set<string>();
    for (const fold of folds) {
      try {
        const moved = await store.foldChannel(fold);
        gone.add(fold.autoUrl);
        folded++;
        logger.info("Folded a job-made channel", { ...fold, moved });
      } catch (error) {
        // The channel stays as it was, and the next sweep tries again.
        logger.error("Folding a channel failed", {
          ...fold,
          error: (error as Error).message,
        });
      }
    }
    playlists = playlists.filter((p) => !gone.has(p.playlistUrl));
  } else {
    folded = folds.length;
  }
  const [rows, withoutFacets] = await Promise.all([
    store.loadUnlisted(),
    store.countWithoutFacets(),
  ]);
  if (withoutFacets > 0) {
    logger.warn("Some Unlisted rows have no facets; run facets:backfill", {
      withoutFacets,
    });
  }

  const placements = placeVideos(rows, playlists);
  const summary: FilingSummary = {
    considered: rows.length,
    toPlaylist: 0,
    toChannel: 0,
    newChannels: 0,
    toClips: 0,
    toArchive: 0,
    unchanged: 0,
    channelLikePlaylists: [...owners.values()].filter(isChannelLike).length,
    folded,
    failedGroups: 0,
    withoutFacets,
  };

  const byPlaylist = new Map<string, FilingGroup>();
  const simple: FilingItem[] = [];

  rows.forEach((row, i) => {
    const placement = placements[i];
    if (isUnchanged(row, placement)) {
      summary.unchanged++;
      return;
    }
    const item: FilingItem = {
      videoUrl: row.videoUrl,
      placement: placement.placement,
      locked: placement.locked,
      position: filedPosition(row.addedAt),
      createMapping: placement.playlistUrl !== null &&
        placement.playlistUrl !== row.realPlaylistUrl,
    };
    if (placement.playlistUrl === null) {
      simple.push(item);
      return;
    }
    let group = byPlaylist.get(placement.playlistUrl);
    if (!group) {
      group = {
        playlistUrl: placement.playlistUrl,
        items: [],
        rulesVersion: RULES_VERSION,
      };
      byPlaylist.set(placement.playlistUrl, group);
    }
    if (placement.newChannel) {
      group.createPlaylist = autoChannel(
        placement.newChannel.key,
        placement.newChannel.title,
      );
    }
    group.items.push(item);
  });

  const groups: FilingGroup[] = [...byPlaylist.values()];
  for (let i = 0; i < simple.length; i += SIMPLE_WRITE_CHUNK) {
    groups.push({
      playlistUrl: null,
      items: simple.slice(i, i + SIMPLE_WRITE_CHUNK),
      rulesVersion: RULES_VERSION,
    });
  }

  for (const group of groups) {
    if (options.apply) {
      try {
        await store.writeGroup(group);
      } catch (error) {
        // One bad group must not stop the rest. Its rows get no filing row,
        // so the next run picks them up again.
        summary.failedGroups++;
        logger.error("Filing group failed", {
          playlistUrl: group.playlistUrl,
          error: (error as Error).message,
        });
        continue;
      }
    }
    for (const item of group.items) {
      if (item.placement === "playlist") summary.toPlaylist++;
      else if (item.placement === "channel") summary.toChannel++;
      else if (item.placement === "clip") summary.toClips++;
      else summary.toArchive++;
    }
    if (group.createPlaylist) summary.newChannels++;
  }

  logger.info("Filing sweep finished", { ...summary, apply: options.apply });
  return summary;
}

/**
 * Reverses the job and nothing else. It removes mappings at negative
 * positions (only the job writes those), the filing rows that aren't locked,
 * the auto channels left empty, and the `kind` an earlier sweep changed
 * (sweeps before rules version 3 relabelled your playlists; none do now). A locked row
 * is a video you removed, and stays. It never goes through
 * `/delplay`, which would renumber every other playlist.
 */
export async function undoFiling(
  options: { apply: boolean },
  store: FilingStore = createDbFilingStore(),
): Promise<UndoSummary> {
  const found = await store.loadUndoCandidates();

  const removedFrom = new Map<string, number>();
  for (const { playlistUrl } of found.negativeMappings) {
    removedFrom.set(playlistUrl, (removedFrom.get(playlistUrl) ?? 0) + 1);
  }

  // Only a playlist the job made, and only when nothing real is left in it.
  // A promoted channel has origin "user" by now, so it is never touched.
  const removeAutoPlaylists = found.playlists
    .filter((p) =>
      p.origin === "auto" &&
      p.mappingCount - (removedFrom.get(p.playlistUrl) ?? 0) <= 0
    )
    .map((p) => p.playlistUrl);
  const resetKinds = found.playlists
    .filter((p) => p.origin === "user" && p.kindSetByFiling)
    .map((p) => p.playlistUrl);

  const plan: UndoPlan = {
    mappingIds: found.negativeMappings.map((m) => m.id),
    removeAutoPlaylists,
    resetKinds,
  };
  if (options.apply) await store.applyUndo(plan);

  const summary: UndoSummary = {
    mappingsRemoved: plan.mappingIds.length,
    filingRowsRemoved: found.filingRows,
    lockedKept: found.lockedFilingRows,
    channelsRemoved: removeAutoPlaylists.length,
    kindsReset: resetKinds.length,
  };
  logger.info("Filing undo finished", { ...summary, apply: options.apply });
  return summary;
}
