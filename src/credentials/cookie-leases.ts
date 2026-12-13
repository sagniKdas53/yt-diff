/**
 * Cookie leases: yt-dlp never sees the stored cookie file.
 *
 * `--cookies FILE` makes yt-dlp load FILE *and save the whole jar back to it*
 * when it exits (`YoutubeDL.close()` → `save_cookies()`). With the stored file
 * passed straight in, one run against a logged-out session saved a jar without
 * `auth_token`/`ct0` and the login was gone for every later run. That is the
 * 2026-12-12 X cookie RCA.
 *
 * So each yt-dlp launch that needs cookies gets its own throwaway copy (a
 * "lease") in a tmpfs directory, holding only the cookies for that site. When
 * the process exits, what it changed is merged back into the source, and the
 * copy is wiped. The merge only ever adds or refreshes; it never deletes, so a
 * logged-out run cannot empty the source.
 *
 * Plan: `docs/plans/credential-leases.md`.
 */
import { logger } from "../logger.ts";
import { isSiteXDotCom, isSiteYouTube } from "../utils/url.ts";

/** The part of a spawned process a lease needs: a way to stop it, and its exit. */
export interface LeasedProcess {
  readonly pid?: number;
  readonly status: Promise<unknown>;
  kill(signal?: Deno.Signal): boolean;
}

/** A site whose cookies can be leased. */
export interface CookieSite {
  /** Short name used in logs and env vars (`x`, `youtube`). */
  name: string;
  /** Registrable domains whose cookies belong to the site. */
  domains: string[];
  /** Whether a URL is for this site. */
  matches(url: string): boolean;
}

export const COOKIE_SITES: Record<string, CookieSite> = {
  x: {
    name: "x",
    domains: ["x.com", "twitter.com"],
    matches: isSiteXDotCom,
  },
  youtube: {
    name: "youtube",
    domains: ["youtube.com", "google.com", "youtu.be"],
    matches: isSiteYouTube,
  },
};

/** Where one site's cookies live. */
export interface CookieSourceConfig {
  site: CookieSite;
  /** The source of truth. Only this module reads or writes it. */
  path: string;
  /**
   * Optional read-only seed (a Docker secret). When its content differs from
   * the seed last applied, it replaces the source: that is how a fresh export
   * gets in after a session has died.
   */
  seedPath?: string;
}

export interface CookieLeaseOptions {
  /** Directory for lease files. Meant to be a tmpfs. */
  dir: string;
  sources: CookieSourceConfig[];
  /** A lease older than this has its process stopped and is wiped. */
  ttlMs: number;
  /** How long a stopped process gets after SIGTERM, and again after SIGKILL. */
  killGraceMs?: number;
  /** How often overdue leases are looked for. */
  sweepIntervalMs?: number;
  now?: () => number;
}

/** One throwaway copy of one site's cookies. */
export interface CookieLease {
  readonly id: string;
  readonly site: string;
  /** What to hand yt-dlp as `--cookies`. */
  readonly path: string;
  /** Ties the lease to a process: when it exits, the lease is released. */
  attach(process: LeasedProcess): void;
  /** Merges what changed back into the source (unless `merge` is false), then wipes. */
  release(options?: { merge?: boolean }): Promise<void>;
}

/** One cookie line from a Netscape cookie file. */
interface CookieEntry {
  key: string;
  domain: string;
  name: string;
  value: string;
  expires: number;
  raw: string;
}

const NETSCAPE_HEADER = "# Netscape HTTP Cookie File\n";
const HTTPONLY_PREFIX = "#HttpOnly_";
const REDACTED = "<redacted>";

/** Flags that print raw requests or responses, cookies included. */
const TRAFFIC_DUMP_FLAGS = ["--print-traffic", "--dump-pages", "--write-pages"];

/**
 * Cookie names whose values are a login, masked wherever they show up as
 * `name=value` even if the value itself was never leased here.
 */
const SESSION_COOKIE_PATTERN =
  /\b(auth_token|ct0|twid|kdt|SID|HSID|SSID|APISID|SAPISID|LOGIN_INFO|__Secure-[0-9A-Za-z-]*PSID[0-9A-Za-z-]*)=([^;\s"'&]+)/g;

/** Values shorter than this are too likely to match ordinary text. */
const MIN_SCRUB_VALUE_LENGTH = 8;
/** Bound on remembered values, oldest dropped first. */
const MAX_SCRUB_VALUES = 500;

export function parseNetscapeCookies(text: string): CookieEntry[] {
  const entries: CookieEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let domainField: string;
    let rest: string[];
    const fields = line.split("\t");
    if (line.startsWith(HTTPONLY_PREFIX)) {
      domainField = fields[0].slice(HTTPONLY_PREFIX.length);
      rest = fields.slice(1);
    } else if (line.startsWith("#")) {
      continue;
    } else {
      domainField = fields[0];
      rest = fields.slice(1);
    }
    if (rest.length < 6) continue;
    const [, path, , expiresField, name, ...valueParts] = rest;
    const expires = Number(expiresField) || 0;
    const domain = domainField.toLowerCase();
    entries.push({
      key: `${domain}\t${path}\t${name}`,
      domain,
      name,
      value: valueParts.join("\t"),
      expires,
      raw: line,
    });
  }
  return entries;
}

function belongsTo(domain: string, site: CookieSite): boolean {
  const bare = domain.replace(/^\./, "");
  return site.domains.some((d) => bare === d || bare.endsWith(`.${d}`));
}

function serialise(entries: CookieEntry[]): string {
  return NETSCAPE_HEADER + entries.map((e) => `${e.raw}\n`).join("");
}

function readTextIfExists(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** Writes `text` to `path` with mode 0600, via a rename so a reader never sees half a file. */
function writePrivateAtomic(path: string, text: string) {
  const tmp = `${path}.tmp-${crypto.randomUUID()}`;
  Deno.writeTextFileSync(tmp, text, { mode: 0o600 });
  Deno.renameSync(tmp, path);
}

/** Overwrites then unlinks. On tmpfs the overwrite is belt and braces. */
function wipe(path: string) {
  try {
    const size = Deno.statSync(path).size;
    if (size > 0) Deno.writeFileSync(path, new Uint8Array(size));
  } catch {
    // Already gone, or not ours to stat; the remove below decides.
  }
  try {
    Deno.removeSync(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/** Resolves "exited" when `status` settles, or "timeout" after `ms`. */
async function exitedWithin(
  status: Promise<unknown>,
  ms: number,
): Promise<"exited" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([
      status.then(() => "exited" as const, () => "exited" as const),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class CookieLeaseManager {
  readonly #options: Required<Omit<CookieLeaseOptions, "sources" | "dir">>;
  readonly #sources: CookieSourceConfig[];
  #dir: string;
  #dirReady = false;
  readonly #active = new Map<string, ActiveLease>();
  readonly #mergeChains = new Map<string, Promise<void>>();
  readonly #scrubValues: string[] = [];
  #sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: CookieLeaseOptions) {
    this.#dir = options.dir;
    this.#sources = options.sources;
    this.#options = {
      ttlMs: options.ttlMs,
      killGraceMs: options.killGraceMs ?? 10_000,
      sweepIntervalMs: options.sweepIntervalMs ?? 60_000,
      now: options.now ?? Date.now,
    };
    for (const source of this.#sources) this.#applySeed(source);
  }

  /** Lease directory in use (after any fallback). */
  get dir(): string {
    return this.#dir;
  }

  get activeCount(): number {
    return this.#active.size;
  }

  /** Sites with a configured source, for the startup log. */
  get siteNames(): string[] {
    return this.#sources.map((s) => s.site.name);
  }

  /**
   * A throwaway copy of the cookies for `url`'s site, or null when that site
   * has no source (or no cookies for it). Synchronous, because the launcher
   * that calls it is.
   */
  acquire(
    url: string,
    context: Record<string, unknown> = {},
  ): CookieLease | null {
    const source = this.#sources.find((s) => s.site.matches(url));
    if (!source) return null;

    const text = readTextIfExists(source.path);
    if (text === null) {
      logger.warn("Cookie source is missing; running without cookies", {
        site: source.site.name,
      });
      return null;
    }
    const issued = parseNetscapeCookies(text).filter((e) =>
      belongsTo(e.domain, source.site)
    );
    if (issued.length === 0) {
      logger.warn("Cookie source has no cookies for this site", {
        site: source.site.name,
      });
      return null;
    }

    this.#ensureDir();
    const id = crypto.randomUUID();
    const path = `${this.#dir}/${id}.txt`;
    Deno.writeTextFileSync(path, serialise(issued), { mode: 0o600 });
    for (const entry of issued) this.#rememberValue(entry.value);

    const lease = new ActiveLease(
      this,
      id,
      source,
      path,
      issued,
      this.#options.now(),
    );
    this.#active.set(id, lease);
    this.#startSweeper();
    logger.info("Cookie lease issued", {
      lease: id,
      site: source.site.name,
      cookies: issued.length,
      ...context,
    });
    return lease;
  }

  /** Masks leased cookie values and well-known session cookies in `text`. */
  scrub(text: string): string {
    let out = text;
    for (const value of this.#scrubValues) {
      if (out.includes(value)) out = out.split(value).join(REDACTED);
    }
    return out.replace(SESSION_COOKIE_PATTERN, `$1=${REDACTED}`);
  }

  /** Expires every lease older than the TTL. Exposed for tests. */
  async sweep(): Promise<void> {
    const cutoff = this.#options.now() - this.#options.ttlMs;
    const overdue = [...this.#active.values()].filter((l) =>
      l.issuedAt <= cutoff
    );
    await Promise.all(overdue.map((l) => l.expire(this.#options.killGraceMs)));
  }

  /** Stops every lease without merging. For shutdown and tests. */
  async releaseAll(): Promise<void> {
    await Promise.all(
      [...this.#active.values()].map((l) => l.release({ merge: false })),
    );
  }

  /** @internal Called by a lease once it is gone. */
  forget(id: string) {
    this.#active.delete(id);
    if (this.#active.size === 0 && this.#sweepTimer !== undefined) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
  }

  /** @internal Serialises merges into one source file. */
  mergeInto(source: CookieSourceConfig, merge: () => void): Promise<void> {
    const previous = this.#mergeChains.get(source.path) ?? Promise.resolve();
    const next = previous.then(merge, merge);
    const settled = next.catch((error) => {
      logger.error("Cookie merge-back failed; source left as it was", {
        site: source.site.name,
        error: (error as Error).message,
      });
    });
    this.#mergeChains.set(source.path, settled);
    return settled;
  }

  /** @internal */
  now(): number {
    return this.#options.now();
  }

  #rememberValue(value: string) {
    if (value.length < MIN_SCRUB_VALUE_LENGTH) return;
    if (this.#scrubValues.includes(value)) return;
    this.#scrubValues.push(value);
    if (this.#scrubValues.length > MAX_SCRUB_VALUES) this.#scrubValues.shift();
  }

  #startSweeper() {
    if (this.#sweepTimer !== undefined) return;
    const timer = setInterval(() => {
      this.sweep().catch((error) =>
        logger.error("Cookie lease sweep failed", {
          error: (error as Error).message,
        })
      );
    }, this.#options.sweepIntervalMs);
    Deno.unrefTimer(timer);
    this.#sweepTimer = timer;
  }

  /** Creates the lease dir, wiping anything a previous run left behind. */
  #ensureDir() {
    if (this.#dirReady) return;
    try {
      Deno.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      const probe = `${this.#dir}/.probe-${crypto.randomUUID()}`;
      Deno.writeTextFileSync(probe, "");
      Deno.removeSync(probe);
    } catch (error) {
      const fallback = Deno.makeTempDirSync({ prefix: "ytdiff-leases-" });
      logger.warn("Cookie lease directory is not usable; using a temp dir", {
        wanted: this.#dir,
        using: fallback,
        error: (error as Error).message,
      });
      this.#dir = fallback;
    }
    let leftovers = 0;
    for (const entry of Deno.readDirSync(this.#dir)) {
      if (entry.isFile) {
        wipe(`${this.#dir}/${entry.name}`);
        leftovers++;
      }
    }
    if (leftovers > 0) {
      logger.warn("Wiped cookie leases left by a previous run", { leftovers });
    }
    this.#dirReady = true;
  }

  /**
   * Copies the seed over the source when the seed changed since it was last
   * applied. The last applied seed is kept next to the source to compare.
   */
  #applySeed(source: CookieSourceConfig) {
    if (!source.seedPath) return;
    const seed = readTextIfExists(source.seedPath);
    if (seed === null) {
      logger.warn("Cookie seed file not found", { site: source.site.name });
      return;
    }
    const marker = `${source.path}.seed`;
    const applied = readTextIfExists(marker);
    if (applied === seed && readTextIfExists(source.path) !== null) return;
    writePrivateAtomic(source.path, seed);
    writePrivateAtomic(marker, seed);
    logger.info("Cookie source replaced from its seed", {
      site: source.site.name,
    });
  }
}

class ActiveLease implements CookieLease {
  readonly #manager: CookieLeaseManager;
  readonly #source: CookieSourceConfig;
  readonly #issued: Map<string, CookieEntry>;
  readonly #processes: LeasedProcess[] = [];
  #state: "active" | "closing" | "closed" = "active";
  #done: Promise<void> | undefined;

  constructor(
    manager: CookieLeaseManager,
    readonly id: string,
    source: CookieSourceConfig,
    readonly path: string,
    issued: CookieEntry[],
    readonly issuedAt: number,
  ) {
    this.#manager = manager;
    this.#source = source;
    this.#issued = new Map(issued.map((e) => [e.key, e]));
  }

  get site(): string {
    return this.#source.site.name;
  }

  attach(process: LeasedProcess) {
    this.#processes.push(process);
    process.status.then(
      () => this.#maybeReleaseOnExit(process),
      () => this.#maybeReleaseOnExit(process),
    );
  }

  #exited = new Set<LeasedProcess>();
  #maybeReleaseOnExit(process: LeasedProcess) {
    this.#exited.add(process);
    // An expiring lease releases itself, without merging.
    if (this.#state !== "active") return;
    if (this.#processes.every((p) => this.#exited.has(p))) {
      void this.release();
    }
  }

  release({ merge = true }: { merge?: boolean } = {}): Promise<void> {
    if (this.#done) return this.#done;
    this.#state = "closing";
    this.#done = (async () => {
      try {
        if (merge) await this.#mergeBack();
      } finally {
        wipe(this.path);
        this.#state = "closed";
        this.#manager.forget(this.id);
        logger.info("Cookie lease released", {
          lease: this.id,
          site: this.site,
          merged: merge,
        });
      }
    })();
    return this.#done;
  }

  /**
   * Past its TTL: stop the process first, because deleting the file alone
   * does not end anything (yt-dlp holds the cookies in memory and writes the
   * file again on exit). Expired leases are not merged back.
   */
  async expire(graceMs: number): Promise<void> {
    if (this.#state !== "active") return this.#done;
    logger.warn("Cookie lease expired; stopping the process holding it", {
      lease: this.id,
      site: this.site,
      pids: this.#processes.map((p) => p.pid ?? "?").join(","),
    });
    this.#state = "closing";
    await Promise.all(this.#processes.map(async (p) => {
      if (this.#exited.has(p)) return;
      p.kill("SIGTERM");
      if (await exitedWithin(p.status, graceMs) === "timeout") {
        p.kill("SIGKILL");
        await exitedWithin(p.status, graceMs);
      }
    }));
    await this.release({ merge: false });
  }

  /**
   * Writes back only what this job changed (value or expiry differs from what
   * it was issued, or the cookie is new) and is not already expired. Nothing
   * is ever deleted from the source, and cookies the job did not touch are
   * left alone so a stale copy cannot overwrite another job's newer value.
   */
  #mergeBack(): Promise<void> {
    return this.#manager.mergeInto(this.#source, () => {
      const leaseText = readTextIfExists(this.path);
      if (leaseText === null) return;
      const nowSeconds = this.#manager.now() / 1000;
      const changed = parseNetscapeCookies(leaseText).filter((entry) => {
        if (!belongsTo(entry.domain, this.#source.site)) return false;
        if (entry.expires !== 0 && entry.expires <= nowSeconds) return false;
        const before = this.#issued.get(entry.key);
        return !before || before.value !== entry.value ||
          before.expires !== entry.expires;
      });
      if (changed.length === 0) return;

      const current = parseNetscapeCookies(
        readTextIfExists(this.#source.path) ?? "",
      );
      const byKey = new Map(current.map((e) => [e.key, e]));
      for (const entry of changed) byKey.set(entry.key, entry);
      writePrivateAtomic(this.#source.path, serialise([...byKey.values()]));
      logger.info("Cookie lease merged back", {
        lease: this.id,
        site: this.site,
        updated: changed.length,
      });
    });
  }
}

/** Whether `args` ask yt-dlp to dump raw traffic, which would print cookies. */
export function dumpsTraffic(args: string[]): boolean {
  return args.some((arg) =>
    TRAFFIC_DUMP_FLAGS.some((flag) =>
      arg === flag || arg.startsWith(`${flag}=`)
    )
  );
}

/**
 * Wraps a byte stream so every line passes through `scrub` before anyone
 * reads it. Splits on `\n` and `\r` so a secret is never cut across chunks.
 */
export function scrubStream(
  stream: ReadableStream<Uint8Array>,
  scrub: (text: string) => string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        const cut = Math.max(
          pending.lastIndexOf("\n"),
          pending.lastIndexOf("\r"),
        );
        if (cut === -1) return;
        controller.enqueue(encoder.encode(scrub(pending.slice(0, cut + 1))));
        pending = pending.slice(cut + 1);
      },
      flush(controller) {
        pending += decoder.decode();
        if (pending) controller.enqueue(encoder.encode(scrub(pending)));
      },
    }),
  );
}

/**
 * Builds the manager from the environment.
 *
 * - `X_COOKIES_FILE` / `YOUTUBE_COOKIES_FILE` (falling back to `COOKIES_FILE`):
 *   the source file for each site. yt-diff writes refreshed cookies into it.
 * - `X_COOKIES_SEED_FILE` / `YOUTUBE_COOKIES_SEED_FILE`: optional read-only
 *   seed (a Docker secret) copied over the source whenever it changes.
 * - `COOKIE_LEASE_DIR` (default `/run/ytdiff-leases`), meant to be a tmpfs.
 * - `COOKIE_LEASE_TTL_MINUTES` (default 360): the most a single yt-dlp run
 *   may hold a lease.
 */
export function createCookieLeaseManagerFromEnv(
  env: { get(key: string): string | undefined } = Deno.env,
): CookieLeaseManager {
  const shared = env.get("COOKIES_FILE")?.trim() || undefined;
  const sources: CookieSourceConfig[] = [];
  for (const site of Object.values(COOKIE_SITES)) {
    const prefix = site.name.toUpperCase();
    const path = env.get(`${prefix}_COOKIES_FILE`)?.trim() || shared;
    const seedPath = env.get(`${prefix}_COOKIES_SEED_FILE`)?.trim() ||
      undefined;
    if (!path) {
      if (seedPath) {
        logger.error("Cookie seed set without a source file; ignoring it", {
          site: site.name,
          missing: `${prefix}_COOKIES_FILE`,
        });
      }
      continue;
    }
    sources.push({ site, path, seedPath });
  }
  const ttlMinutes = Number(env.get("COOKIE_LEASE_TTL_MINUTES") ?? "360");
  return new CookieLeaseManager({
    dir: env.get("COOKIE_LEASE_DIR")?.trim() || "/run/ytdiff-leases",
    sources,
    ttlMs: (Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? ttlMinutes : 360) *
      60_000,
  });
}
