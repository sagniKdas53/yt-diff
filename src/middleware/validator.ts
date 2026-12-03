import { z } from "zod";
import type { HttpResponseLike } from "../transport/http.ts";
import { json } from "../utils/http.ts";
import { toHttpUrl } from "../utils/url.ts";
import { logger } from "../logger.ts";

type BodyHandler<T> = (data: T, res: HttpResponseLike) => unknown;

export function validateBody<T>(
  schema: z.ZodType<T>,
  handler: BodyHandler<T>,
) {
  return (data: unknown, res: HttpResponseLike) => {
    const result = schema.safeParse(data);
    if (!result.success) {
      logger.warn("Payload validation failed", {
        errors: JSON.stringify(result.error.format()),
        data: JSON.stringify(data),
      });
      return json(res, 400, {
        status: "error",
        message: "Invalid payload",
        errors: result.error.issues,
      });
    }
    return handler(result.data, res);
  };
}

// Shared field schemas

/**
 * A URL that the pipeline may hand to `yt-dlp` as a positional argument.
 *
 * yt-dlp parses any argument starting with `-` as an option, so a plain
 * `z.string()` here let a body like `{"urlList":["--config-location=/tmp/x"]}`
 * reach the subprocess argv as a flag. The argv builders now also pass `--`
 * before the URL; this is the other half of that fix.
 *
 * This parses rather than merely validates: scheme-less input is accepted and
 * comes out with a scheme attached, so `youtube.com/watch?v=…` still works
 * while the value reaching argv is always a serialized http(s) URL. See
 * `toHttpUrl` for what stays rejected and why.
 */
const HttpUrlSchema = z.string().transform((value, ctx) => {
  const normalized = toHttpUrl(value);
  if (normalized === null) {
    ctx.addIssue({
      code: "custom",
      message: "Must be an http(s) URL",
    });
    return z.NEVER;
  }
  return normalized;
});

/**
 * A playlist key: either a real URL or one of the `None`/`init`
 * pseudo-playlists, which is why this is a non-empty string rather than a URL.
 */
const PlaylistKeySchema = z.string().min(1, "Playlist URL is required");

/**
 * A single path segment naming a file inside the save root.
 *
 * Deliberately permissive about the name itself: yt-dlp writes spaces,
 * unicode, emoji and multi-dot extensions, and every one of those has to keep
 * resolving. What is excluded is only what cannot name a file here — path
 * separators, control characters (which would also forge log lines), and the
 * two path-segment references, which `basename` preserves. The handlers still
 * stat the result with `isFile`, since a plain directory name passes all of
 * this and must not be servable either.
 */
const FileNameSchema = z.string()
  .regex(
    /^[^\\/\p{Cc}]+$/u,
    "File name must not contain path separators or control characters",
  )
  .refine(
    (name) => name !== "." && name !== "..",
    "File name must not be a path-segment reference",
  );

// Specific Schemas

export const ListingRequestBodySchema = z.object({
  urlList: z.array(HttpUrlSchema),
  chunkSize: z.union([z.string(), z.number()]).optional(),
  sleep: z.boolean().optional(),
  monitoringType: z.string().optional(),
});

export const DownloadRequestBodySchema = z.object({
  urlList: z.array(HttpUrlSchema),
  playListUrl: PlaylistKeySchema.optional(),
});

export const UpdatePlaylistMonitoringRequestSchema = z.object({
  url: PlaylistKeySchema,
  watch: z.string().min(1, "Monitoring type is required"),
});

export const PlaylistDisplayRequestSchema = z.object({
  start: z.number().optional(),
  stop: z.number().optional(),
  sort: z.string().optional(),
  order: z.string().optional(),
  query: z.string().optional(),
  // Which list: the user's playlists, or channels (theirs and the filing
  // job's). Absent keeps today's behaviour.
  kind: z.enum(["playlist", "channel"]).optional(),
  // Whose rows: "auto" is only the filing job's channels, for the Unlisted
  // left panel, most videos first. Absent keeps today's behaviour.
  origin: z.enum(["user", "auto"]).optional(),
});

/**
 * Starts monitoring a channel the filing job created. The key may be an
 * `auto:` one, which is why this is a plain playlist key and not a URL.
 */
export const MonitorChannelRequestSchema = z.object({
  playlistUrl: PlaylistKeySchema,
  monitoringType: z.enum(["Start", "End", "Full", "Refresh"]),
});

export const DeletePlaylistRequestBodySchema = z.object({
  playListUrl: PlaylistKeySchema,
  deleteAllVideosInPlaylist: z.boolean().optional(),
  deletePlaylist: z.boolean().optional(),
  cleanUp: z.boolean().optional(),
});

/**
 * Unlisted views and the filters every list takes. A filter value ends up in a
 * query, so each one is bounded here: strings by the column width, numbers to
 * a calendar, and anything unrecognised is refused rather than ignored.
 */
export const LibraryViewSchema = z.enum(["inbox", "bot", "clips", "archive"]);

export const LengthBandSchema = z.enum([
  "clip",
  "short",
  "medium",
  "long",
  "unknown",
]);

export const LibraryFilterSchema = z.object({
  saved: z.boolean().optional(),
  site: z.string().min(1).max(255).optional(),
  year: z.number().int().min(1970).max(2100).optional(),
  month: z.number().int().min(1).max(12).optional(),
  channel: z.string().min(1).max(255).optional(),
  length: LengthBandSchema.optional(),
  // Which date `year` and `month` read: when the link was added (the default),
  // or the video's own upload date. Alone it filters nothing.
  dateField: z.enum(["added", "uploaded"]).optional(),
}).strict().refine(
  (filter) => filter.month === undefined || filter.year !== undefined,
  { message: "A month needs a year" },
);

/** Counts for the rail take no input. */
export const LibrarySummaryRequestSchema = z.object({});

/** Counts for the filter bar, under the view and filter being shown. */
export const CreatorQuerySchema = z.string().min(1).max(100);

export const LibraryFacetsRequestSchema = z.object({
  view: LibraryViewSchema.optional(),
  filter: LibraryFilterSchema.optional(),
  // Narrows the creators list only, to names or keys containing this text.
  creatorQuery: CreatorQuerySchema.optional(),
});

export const SubListRequestSchema = z.object({
  url: z.string().optional(),
  start: z.number().optional(),
  stop: z.number().optional(),
  query: z.string().optional(),
  sortDownloaded: z.boolean().optional(),
  view: LibraryViewSchema.optional(),
  filter: LibraryFilterSchema.optional(),
});

export const DeleteVideosRequestBodySchema = z.object({
  playListUrl: PlaylistKeySchema,
  mappingIds: z.array(z.string()).optional(),
  videoUrls: z.array(z.string()).optional(),
  cleanUp: z.boolean().optional(),
  deleteVideoMappings: z.boolean().optional(),
  deleteVideosInDB: z.boolean().optional(),
});

export const ReindexAllRequestBodySchema = z.object({
  start: z.union([z.string(), z.number()]).optional(),
  stop: z.union([z.string(), z.number()]).optional(),
  siteFilter: z.string().optional(),
  chunkSize: z.union([z.string(), z.number()]).optional(),
});

export const SignedFileRequestBodySchema = z.object({
  saveDirectory: z.string().optional(),
  fileName: FileNameSchema,
});

export const RefreshSignedUrlRequestBodySchema = z.object({
  fileId: z.string().min(1, "File id is required"),
});

export const BulkRefreshSignedUrlsRequestBodySchema = z.object({
  fileIds: z.array(z.string()),
});

export const BulkSignedFilesRequestBodySchema = z.object({
  // The bulk endpoint is partial-success by design — its response already
  // carries a null per entry it could not resolve — and the caller batches one
  // entry per row on screen, including videos it has not downloaded yet and so
  // cannot name. Requiring `fileName` per entry would fail a whole batch over
  // one such row, so unnamed entries stay skippable. The name rules are
  // shared, so the two endpoints cannot drift.
  files: z.array(z.object({
    saveDirectory: z.string().optional(),
    fileName: FileNameSchema.optional(),
  })),
});

export const UserAuthSchema = z.object({
  username: z.string().min(1, "Username is required"),
  password: z.string().min(1, "Password is required").max(
    72,
    "Password too long",
  ),
  // No expiry_time. The client used to be able to name its own token lifetime
  // and nothing bounded it, so a caller could ask for a year. The server picks
  // it now, from config.auth.tokenExpiry.
});

export const IsRegistrationAllowedSchema = z.object({
  sendStats: z.boolean().optional(),
});

export const DedupRequestBodySchema = z.object({
  dryRun: z.boolean().optional().default(true),
  siteFilter: z.string().optional(),
});

export const QueueStatusRequestBodySchema = z.object({});

export const SyncExtrasRequestBodySchema = z.object({
  // Same URL rules as every other route that reaches the pipeline: this value
  // is handed to yt-dlp.
  videoUrl: HttpUrlSchema,
});

export const KeepFileRequestBodySchema = z.object({
  // The row's own `videoUrl`, which is already the canonical form — the UI is
  // handing back a value this server wrote, not something a user typed.
  videoUrl: HttpUrlSchema,
});

export const CancelRequestBodySchema = z.object({
  // Same URL rules as every other route that reaches the pipeline: this value
  // is what gets looked up in the in-flight maps.
  url: HttpUrlSchema,
  /** What to stop: a queued or running download, or a playlist listing. */
  kind: z.enum(["download", "list"]),
});

export const JobActionRequestBodySchema = z.object({
  // Opaque, and the only handle a caller has on a job: the drawer reads it
  // off `/queuestatus` and sends it straight back. Only pause-all and
  // resume-all, which act on every download, go without one.
  id: z.string().min(1, "Job id is required").optional(),
  /**
   * Pause, resume or cancel one job; move a queued download up, down, to the
   * top or to the bottom of the line; or pause or resume every download.
   */
  action: z.enum([
    "pause",
    "resume",
    "cancel",
    "move-up",
    "move-down",
    "move-top",
    "move-bottom",
    "pause-all",
    "resume-all",
  ]),
}).refine(
  (body) =>
    body.id !== undefined ||
    body.action === "pause-all" || body.action === "resume-all",
  { message: "Job id is required", path: ["id"] },
);

export const LocateRequestBodySchema = z.object({
  videoUrl: HttpUrlSchema,
  // The page size the caller is paging `/getsub` with; the handler falls back
  // to the server default, which is the same one `/getsub` defaults to.
  pageSize: z.number().int().positive().optional(),
  sortDownloaded: z.boolean().optional(),
  // The same view and filter the list is being shown under: the answer is a
  // page of that list, not of wherever the video lives.
  view: LibraryViewSchema.optional(),
  filter: LibraryFilterSchema.optional(),
});
