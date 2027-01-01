import { z } from "zod";

import { API_ENDPOINTS } from "./endpoints.ts";
import {
  IsRegistrationAllowedSchema,
  UserAuthSchema,
} from "../middleware/validator.ts";

/**
 * The response half of the API contract.
 *
 * The request half lives in the endpoint records (`endpoints.ts`, one zod
 * schema per route, applied before every handler). Until now the response
 * half existed nowhere at all — every handler built its body inline, and the
 * types stopped dead at the network boundary, which is how a Sequelize
 * association name reached the frontend as an undocumented field name.
 *
 * One schema per success body here, keyed by path. They are documentation
 * that can be checked: `tests/api_codegen.test.ts` pins both generated
 * artifacts against this module, so a handler whose shape drifts from its
 * entry here is caught when the artifacts are regenerated.
 *
 * Error bodies are deliberately not enumerated per route. A refused request
 * answers either `{status: "error", message}` or `{error}`, depending on
 * which of the two response eras wrote the handler, and the frontend client
 * already reads both — see `ApiError` in `frontend/src/api/client.js`.
 */

const ListingItemSchema = z.object({
  url: z.string(),
  type: z.string(),
  currentMonitoringType: z.string().optional(),
  previousMonitoringType: z.string().optional(),
  reason: z.string(),
});

/** What `/getsub` rows carry: the mapping, plus the video behind it. */
export const SubListVideoRowSchema = z.object({
  id: z.string(),
  positionInPlaylist: z.number(),
  playlistUrl: z.string(),
  video_metadatum: z.object({
    title: z.string().optional(),
    videoId: z.string().optional(),
    videoUrl: z.string().optional(),
    downloadStatus: z.boolean().optional(),
    isAvailable: z.boolean().optional(),
    fileName: z.string().nullable().optional(),
    thumbNailFile: z.string().nullable().optional(),
    onlineThumbnail: z.string().nullable().optional(),
    subTitleFile: z.string().nullable().optional(),
    commentsFile: z.string().nullable().optional(),
    chapters: z
      .array(
        z.object({
          start: z.number(),
          end: z.number(),
          title: z.string(),
        }),
      )
      .nullable()
      .optional(),
    descriptionFile: z.string().nullable().optional(),
    isMetaDataSynced: z.boolean().optional(),
    saveDirectory: z.string().nullable().optional(),
    missingExtras: z.array(z.string()).nullable().optional(),
    lastDownloadError: z.string().nullable().optional(),
    // When the reaper will take this file, if it will. A `Date` on the way
    // out of the handler and an ISO string once JSON has had it.
    botExpiresAt: z.string().nullable().optional(),
  }),
});

export const PlaylistDisplayRowSchema = z.object({
  id: z.number(),
  playlistUrl: z.string(),
  title: z.string(),
  monitoringType: z.string(),
  sortOrder: z.number(),
  saveDirectory: z.string().nullable().optional(),
  lastUpdatedByScheduler: z.union([z.string(), z.null()]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  /** "playlist", or "channel" for a channel (the filing job's or a monitored one). */
  kind: z.enum(["playlist", "channel"]),
  /** "auto" for a channel the filing job created and nobody has monitored. */
  origin: z.enum(["user", "auto"]),
  kindSetByFiling: z.boolean(),
  videoCount: z.number(),
  /** The newest video in it, by when the archive got it. Null when empty. */
  latestAddedAt: z.string().nullable(),
  /** What Monitor channel would key it by. Null on a playlist, or if unknown. */
  channelUrl: z.string().nullable(),
});

const TransferProgressSchema = z.object({
  downloadedBytes: z.number(),
  totalBytes: z.number().nullable(),
  bytesPerSecond: z.number().nullable(),
  etaSeconds: z.number().nullable(),
});

/**
 * One job as `/queuestatus` reports it.
 *
 * `state` is the whole of availability: a client offers pause on a running
 * job, resume on a paused one and a free cancel on a queued one, so a
 * `pausable` flag here would be a second thing to keep in step with it.
 */
const JobViewSchema = z.object({
  id: z.string(),
  kind: z.enum(["download", "listing"]),
  url: z.string(),
  title: z.string(),
  state: z.enum(["queued", "running", "paused"]),
  queuePosition: z.number(),
  progress: TransferProgressSchema.nullable(),
  itemsIndexed: z.number().nullable(),
  startedAt: z.number(),
  // A queued download you paused: it keeps its place in line.
  held: z.boolean().optional(),
});

const TokenResponseSchema = z.object({
  status: z.literal("success"),
  token: z.string(),
  expiresAt: z.number(),
});

const BulkFilesResponseSchema = z.object({
  status: z.literal("success"),
  files: z.record(
    z.string(),
    z.object({
      signedUrlId: z.string().optional(),
      expiry: z.number().optional(),
    }).nullable(),
  ),
});

/**
 * Request bodies for the endpoints whose record carries no schema.
 *
 * The three public handlers read the raw request because they run before
 * authentication, and `/refresh` reads only the verified identity — so no
 * zod schema sits in any of their endpoint records. Their bodies are still
 * part of the contract, so they are named here.
 *
 * `/refresh` takes an empty object rather than nothing at all: the server's
 * `parseRequestJson` refuses a request with no body before the handler runs,
 * so a client that posted literally nothing would get a 400. Describing it as
 * bodyless was the one place the generated contract disagreed with the
 * running server, and it typed the correct call — `post("/refresh", {})` —
 * as the error.
 */
export const UnrecordedRequestSchemas: Record<string, z.ZodType | undefined> = {
  "/login": UserAuthSchema,
  "/register": UserAuthSchema,
  "/isregallowed": IsRegistrationAllowedSchema,
  "/refresh": z.object({}),
};

/**
 * The request schema for one endpoint, wherever it is declared.
 *
 * Most endpoints carry theirs in the record, because the router applies it
 * before the handler. The rest are in `UnrecordedRequestSchemas`. Both
 * generators resolve through here so the OpenAPI document and the frontend
 * typedefs cannot disagree about which routes take a body.
 */
function requestSchemaFor(
  endpoint: typeof API_ENDPOINTS[number],
): z.ZodType | undefined {
  const recorded = "schema" in endpoint ? endpoint.schema : undefined;
  return recorded ?? UnrecordedRequestSchemas[endpoint.path];
}

export const ResponseSchemas: Record<string, z.ZodType> = {
  "/list": z.object({
    status: z.literal("success"),
    message: z.literal("Listing initiated"),
    items: z.array(ListingItemSchema),
    queueDepthBefore: z.number(),
  }),
  "/download": z.object({
    status: z.literal("success"),
    message: z.literal("Downloads initiated"),
    items: z.array(z.object({
      url: z.string(),
      title: z.string(),
      saveDirectory: z.string(),
      videoId: z.string(),
      // Minted on acceptance, and what the drawer addresses this job's
      // actions by before it has polled for it.
      id: z.string(),
    })),
  }),
  "/watch": z.object({
    status: z.literal("success"),
    message: z.string(),
  }),
  "/getplay": z.object({
    count: z.number(),
    rows: z.array(PlaylistDisplayRowSchema),
  }),
  "/delplay": z.object({
    status: z.literal("success"),
    message: z.string(),
    cleanUp: z.boolean(),
    deletePlaylist: z.boolean(),
    deleteAllVideosInPlaylist: z.boolean(),
  }),
  "/getsub": z.object({
    count: z.number(),
    rows: z.array(SubListVideoRowSchema),
    saveDirectory: z.string(),
    playlistTitle: z.string().nullable(),
  }),
  "/channels/monitor": z.object({
    // The channel's URL, which is now its key: open it directly.
    playlistUrl: z.string(),
  }),
  "/library/summary": z.object({
    inbox: z.number(),
    bot: z.number(),
    clips: z.number(),
    archive: z.number(),
    archiveSaved: z.number(),
    archiveLinks: z.number(),
    all: z.number(),
    notSwept: z.number(),
  }),
  "/library/facets": z.object({
    saved: z.object({ saved: z.number(), links: z.number() }),
    sites: z.array(
      z.object({ site: z.string(), name: z.string(), count: z.number() }),
    ),
    years: z.array(z.object({ year: z.number(), count: z.number() })),
    months: z.array(z.object({ month: z.number(), count: z.number() })),
    lengths: z.array(
      z.object({
        band: z.enum(["clip", "short", "medium", "long", "unknown"]),
        count: z.number(),
      }),
    ),
    creators: z.array(
      z.object({ key: z.string(), name: z.string(), count: z.number() }),
    ),
  }),
  "/delsub": z.object({
    message: z.string(),
    deleted: z.array(z.string()),
    failed: z.array(z.string()),
    cleanUp: z.boolean(),
    deleteVideoMappings: z.boolean(),
    deleteVideosInDB: z.boolean(),
  }),
  "/getfile": z.object({
    status: z.literal("success"),
    signedUrlId: z.string(),
    expiry: z.number(),
  }),
  "/refreshfile": z.object({
    status: z.literal("success"),
    expiry: z.number(),
  }),
  "/refreshfiles": BulkFilesResponseSchema,
  "/getfiles": BulkFilesResponseSchema,
  "/reindexall": z.object({
    status: z.literal("success"),
    message: z.string(),
    queued: z.number(),
    total: z.number(),
    start: z.number().optional(),
    stop: z.number().optional(),
    siteFilter: z.string().optional(),
    chunkSize: z.number().optional(),
    batchId: z.string().nullable().optional(),
  }),
  "/dedup-unlisted": z.object({
    status: z.literal("success"),
    dryRun: z.boolean().optional(),
    siteFilter: z.string().optional(),
    videoDuplicatesFound: z.number(),
    videoMergedCount: z.number(),
    videoDetails: z.array(z.record(z.string(), z.unknown())),
    playlistDuplicatesFound: z.number().optional(),
    playlistMergedCount: z.number().optional(),
    playlistDetails: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  "/dedup-playlists": z.object({
    status: z.literal("success"),
    dryRun: z.boolean().optional(),
    siteFilter: z.string().optional(),
    videoDuplicatesFound: z.number().optional(),
    videoMergedCount: z.number().optional(),
    videoDetails: z.array(z.record(z.string(), z.unknown())).optional(),
    playlistDuplicatesFound: z.number(),
    playlistMergedCount: z.number(),
    playlistDetails: z.array(z.record(z.string(), z.unknown())),
  }),
  "/queuestatus": z.object({
    status: z.literal("success"),
    generation: z.union([z.string(), z.number()]),
    // `queue` stays the downloads: the E2E suite asserts on it, and it was
    // always that list.
    queue: z.array(JobViewSchema),
    listings: z.array(JobViewSchema),
  }),
  "/syncextras": z.object({
    url: z.string(),
    status: z.enum(["recovered", "unchanged", "failed"]),
    recovered: z.array(z.string()),
    stillMissing: z.array(z.string()),
    reason: z.string().nullable(),
  }),
  "/keepfile": z.object({
    status: z.literal("success"),
    kept: z.number(),
  }),
  "/cancel": z.object({
    status: z.literal("success"),
    url: z.string(),
    kind: z.enum(["download", "list"]),
    outcome: z.enum(["killed", "queued", "not-found"]),
  }),
  "/jobaction": z.object({
    status: z.literal("success"),
    id: z.string(),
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
    // `not-allowed` is an answer, not an error: the UI offers pause only on a
    // running job, so reaching it means the poll it acted on was stale.
    outcome: z.enum([
      "paused",
      "resumed",
      "cancelled",
      "moved",
      "not-allowed",
      "not-found",
    ]),
    partialDeleted: z.boolean().nullable(),
    detail: z.string().optional(),
    // pause-all and resume-all: how many downloads it changed.
    count: z.number().optional(),
  }),
  "/locate": z.object({
    videoUrl: z.string(),
    playlistUrl: z.string().nullable(),
    page: z.number().nullable(),
  }),
  "/refresh": TokenResponseSchema,
  "/login": TokenResponseSchema,
  "/register": z.object({
    status: z.literal("success"),
    message: z.string(),
  }),
  "/isregallowed": z.object({
    registrationAllowed: z.boolean(),
    currentUsers: z.number().optional(),
    maxUsers: z.number().optional(),
  }),
};

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  // `io: "input"` describes what a caller must send, which is the contract
  // worth documenting: HttpUrlSchema parses scheme-less input into a URL,
  // and both sides of that transform are strings anyway.
  return z.toJSONSchema(schema, { io: "input", reused: "inline" }) as Record<
    string,
    unknown
  >;
}

/** Status each endpoint answers with on success. */
function successStatus(path: string): number {
  return path === "/register" ? 201 : 200;
}

/**
 * Builds the OpenAPI document for the whole HTTP surface.
 *
 * Every path comes from `API_ENDPOINTS`; nothing here names an endpoint a
 * second time except the public bodies and the response schemas above, which
 * are the parts the endpoint records never held.
 */
export function buildOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, unknown> = {};

  for (const endpoint of API_ENDPOINTS) {
    const requestSchema = requestSchemaFor(endpoint);
    const responseSchema = ResponseSchemas[endpoint.path];

    const operation: Record<string, unknown> = {
      operationId: endpoint.handler,
      summary: endpoint.summary,
      responses: {
        [String(successStatus(endpoint.path))]: {
          description: "Success",
          ...(responseSchema
            ? {
              content: {
                "application/json": { schema: jsonSchema(responseSchema) },
              },
            }
            : {}),
        },
        "4XX": {
          description:
            "Refused — invalid payload, failed admission, or dead session",
          content: {
            "application/json": {
              schema: jsonSchema(
                z.object({
                  status: z.literal("error").optional(),
                  message: z.string().optional(),
                  error: z.string().optional(),
                }),
              ),
            },
          },
        },
      },
    };

    if (requestSchema) {
      operation.requestBody = {
        required: true,
        content: {
          "application/json": { schema: jsonSchema(requestSchema) },
        },
      };
    }

    if (endpoint.kind === "authenticated") {
      operation.security = [{ bearerAuth: [] }];
    } else {
      operation.security = [];
    }

    paths[endpoint.path] = { post: operation };
  }

  return {
    openapi: "3.0.3",
    info: {
      title: "yt-diff API",
      version: "1.0.0",
      description:
        "Every HTTP endpoint the server exposes. Generated from the one" +
        " endpoint table in src/routes/endpoints.ts — regenerate with" +
        " `deno task gen:api` rather than editing by hand.",
    },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
        },
      },
    },
    paths,
  };
}

// ---------------------------------------------------------------------------
// Frontend type emission
//
// The generated artifact is plain JS with JSDoc typedefs, consumed through
// `checkJs` — the frontend stays JavaScript, but `post("/getsub", …)` now
// has real request and response types at the call site.
// ---------------------------------------------------------------------------

/**
 * PascalCase type-name stem for a route path: "/dedup-unlisted" ->
 * "DedupUnlisted", "/library/summary" -> "LibrarySummary". Any run of
 * characters that can't be in an identifier is a word break.
 */
function typeNameStem(path: string): string {
  return path
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part !== "")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Renders one JSON Schema (as produced by `jsonSchema` above) as a
 * TypeScript type expression usable inside a JSDoc typedef.
 *
 * Deliberately small: the contract uses objects, arrays, primitives,
 * literals, unions, nullability and records, and nothing else. Unions are
 * wrapped in parentheses unconditionally so they stay correct wherever an
 * expression can be embedded (`Array<…>`, a property position).
 */
function renderTsType(schema: unknown, indent: string): string {
  if (typeof schema !== "object" || schema === null) return "unknown";
  const s = schema as Record<string, unknown>;

  if (typeof s.const === "string") return JSON.stringify(s.const);
  if (Array.isArray(s.enum)) {
    return `(${s.enum.map((v) => JSON.stringify(v)).join(" | ")})`;
  }
  if (Array.isArray(s.anyOf)) {
    return `(${
      (s.anyOf as unknown[]).map((branch) => renderTsType(branch, indent))
        .join(" | ")
    })`;
  }
  if (typeof s.$ref === "string") return "unknown"; // reused:"inline" keeps these away
  // zod 4.6 writes a union of primitives as `type: ["string", "null"]` where it
  // used to write an `anyOf`. Both mean the same thing and render the same way.
  if (Array.isArray(s.type)) {
    return `(${
      (s.type as unknown[]).map((type) => renderTsType({ ...s, type }, indent))
        .join(" | ")
    })`;
  }

  switch (s.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const items = renderTsType(s.items, indent);
      return `Array<${items}>`;
    }
    case "object": {
      const properties = (s.properties ?? {}) as Record<string, unknown>;
      const required = new Set((s.required ?? []) as string[]);
      const entries = Object.entries(properties);

      const additional = s.additionalProperties;
      if (entries.length === 0) {
        return additional && typeof additional === "object"
          ? `{ [key: string]: ${renderTsType(additional, indent)} }`
          : "Record<string, never>";
      }

      const nested = indent + "  ";
      const lines = entries.map(([name, prop]) => {
        const opt = required.has(name) ? "" : "?";
        return `${nested}${JSON.stringify(name)}${opt}: ${
          renderTsType(prop, nested)
        },`;
      });
      const extra = additional && typeof additional === "object"
        ? [`${nested}[key: string]: ${renderTsType(additional, nested)},`]
        : [];
      return ["{", ...lines, ...extra, `${indent}}`].join("\n");
    }
    default:
      return "unknown";
  }
}

/** One `@typedef` block carrying a full type-literal expression. */
function typedef(name: string, schema: unknown): string {
  return `/**
 * @typedef {${renderTsType(schema, "")}} ${name}
 */`;
}

/** One `@typedef` naming the request/response pair shape for one route. */
function routeTypedef(
  path: string,
  hasRequest: boolean,
  hasResponse: boolean,
): string {
  const stem = typeNameStem(path);
  // `request` is present-but-optional rather than absent on bodyless routes,
  // so indexing the pair by path stays well-formed for every member of the
  // union.
  const requestPart = hasRequest
    ? `request: ${stem}Request, `
    : "request?: undefined, ";
  const responsePart = hasResponse
    ? `response: ${stem}Response`
    : `response: ({status: "error", message?: string} | Record<string, never>)`;
  return `/** @typedef {{path: "${path}", ${requestPart}${responsePart}}} ${stem}Route */`;
}

/**
 * Produces the contents of `frontend/src/api/generated/apiTypes.js`.
 *
 * Pure text generation from the same schemas `buildOpenApiDocument`
 * renders, so the OpenAPI file and the frontend types can never disagree
 * about a shape.
 */
export function emitFrontendTypes(): string {
  const header = `/**
 * GENERATED FILE — do not edit.
 *
 * Regenerate from the backend repository with \`deno task gen:api\`. The source
 * of truth is the endpoint table in \`src/routes/endpoints.ts\` plus the
 * response schemas in \`src/routes/openapi.ts\`; \`openapi.json\` at that repo's
 * root is emitted alongside this file and describes the same shapes.
 *
 * Consumed from plain JavaScript through \`checkJs\`: \`post("/getsub", body)\`
 * in \`src/api/client.js\` is typed by the route union below, so both the
 * request body and the parsed response have real types at every call site.
 */

`;

  const blocks: string[] = [];

  for (const endpoint of API_ENDPOINTS) {
    const stem = typeNameStem(endpoint.path);
    const requestSchema = requestSchemaFor(endpoint);
    const responseSchema = ResponseSchemas[endpoint.path];

    if (requestSchema) {
      blocks.push(typedef(`${stem}Request`, jsonSchema(requestSchema)));
    }
    if (responseSchema) {
      blocks.push(typedef(`${stem}Response`, jsonSchema(responseSchema)));
    }
  }

  const routes = API_ENDPOINTS.map((endpoint) =>
    routeTypedef(
      endpoint.path,
      Boolean(requestSchemaFor(endpoint)),
      Boolean(ResponseSchemas[endpoint.path]),
    )
  );

  // The union has to start on the same line as `@typedef {`. TypeScript does
  // not parse a JSDoc type expression that begins on a later line — it takes
  // the typedef as `any` and says nothing, which is what `ApiRoute` silently
  // was: every `post()` accepted every path and returned `any`, so none of
  // this typed anything. Continuation lines are fine; only the first matters.
  const routeNames = API_ENDPOINTS.map((e) => `${typeNameStem(e.path)}Route`);
  const union = routeNames[0] +
    routeNames.slice(1).map((name) => `\n *   | ${name}`).join("");

  // The trailing export marks this as an ES module, which is what lets
  // `import("./generated/apiTypes.js")` type expressions resolve under
  // checkJs despite the file carrying types only.
  return header +
    blocks.join("\n\n") +
    "\n\n" +
    routes.join("\n") +
    `\n\n/**
 * Every route, as a discriminated union on \`path\`.
 *
 * @typedef {${union}} ApiRoute
 */

export {};
`;
}
