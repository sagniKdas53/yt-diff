// deno-lint-ignore-file no-explicit-any
import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
  assertThrows,
} from "std/assert/mod.ts";
import {
  COOKIE_SITES,
  CookieLeaseManager,
  createCookieLeaseManagerFromEnv,
  parseNetscapeCookies,
  scrubStream,
} from "../src/credentials/cookie-leases.ts";
import { createYtDlpLauncher } from "../src/handlers/pipeline/ytdlp.ts";

const FAR = 4102444800; // 2100-01-01
const NOW_MS = 1_800_000_000_000;

function line(domain: string, name: string, value: string, expires = FAR) {
  return `${domain}\tTRUE\t/\tTRUE\t${expires}\t${name}\t${value}`;
}

function jar(...lines: string[]) {
  return "# Netscape HTTP Cookie File\n" + lines.map((l) => `${l}\n`).join("");
}

function cookies(text: string): Record<string, string> {
  return Object.fromEntries(
    parseNetscapeCookies(text).map((e) => [`${e.domain} ${e.name}`, e.value]),
  );
}

/** A process whose exit the test decides. */
function fakeProcess(onKill?: (signal: string) => void) {
  let exit!: () => void;
  const status = new Promise<{ code: number }>((resolve) => {
    exit = () => resolve({ code: 0 });
  });
  const signals: string[] = [];
  return {
    pid: 4242,
    status,
    signals,
    exit,
    kill(signal: Deno.Signal = "SIGTERM") {
      signals.push(signal);
      onKill?.(signal);
      return true;
    },
  };
}

async function setup(
  sourceText: string,
  extra: Partial<{ ttlMs: number; now: () => number }> = {},
) {
  const root = await Deno.makeTempDir({ prefix: "lease-test-" });
  const source = `${root}/x_cookies.txt`;
  await Deno.writeTextFile(source, sourceText);
  const manager = new CookieLeaseManager({
    dir: `${root}/leases`,
    sources: [{ site: COOKIE_SITES.x, path: source }],
    ttlMs: extra.ttlMs ?? 60_000,
    killGraceMs: 50,
    now: extra.now ?? (() => NOW_MS),
  });
  return { root, source, manager };
}

const X_SOURCE = jar(
  line(".x.com", "auth_token", "authtoken-AAAAAAAA"),
  line(".x.com", "ct0", "ct0-original-1111"),
  line(".x.com", "guest_id", "guest-0000"),
  line(".youtube.com", "SID", "youtube-sid-should-not-leak"),
);

Deno.test("acquire - copies only the site's own cookies, mode 0600, source untouched", async () => {
  const { source, manager } = await setup(X_SOURCE);
  const lease = manager.acquire("https://x.com/someone/status/1")!;
  assert(lease);
  const copy = await Deno.readTextFile(lease.path);
  assertStringIncludes(copy, "authtoken-AAAAAAAA");
  assertFalse(copy.includes("youtube-sid"));
  assertEquals((await Deno.stat(lease.path)).mode! & 0o777, 0o600);
  assertEquals(await Deno.readTextFile(source), X_SOURCE);

  assertEquals(manager.acquire("https://www.youtube.com/watch?v=x"), null);
  assertEquals(manager.acquire("https://example.com/"), null);
  await lease.release({ merge: false });
});

Deno.test("release - a logged-out run cannot wipe the login (the RCA)", async () => {
  const { source, manager } = await setup(X_SOURCE);
  const lease = manager.acquire("https://x.com/a/status/1")!;
  // What yt-dlp saved after X ended the session: the login cookies are gone.
  await Deno.writeTextFile(
    lease.path,
    jar(line(".x.com", "guest_id", "guest-0000")),
  );
  await lease.release();

  const after = cookies(await Deno.readTextFile(source));
  assertEquals(after[".x.com auth_token"], "authtoken-AAAAAAAA");
  assertEquals(after[".x.com ct0"], "ct0-original-1111");
  assertEquals(after[".youtube.com SID"], "youtube-sid-should-not-leak");
});

Deno.test("release - keeps rotations: same expiry, session cookies, new cookies", async () => {
  const { source, manager } = await setup(
    jar(
      line(".x.com", "auth_token", "authtoken-AAAAAAAA"),
      line(".x.com", "ct0", "ct0-original-1111"),
      line(".x.com", "sess", "session-original", 0),
    ),
  );
  const lease = manager.acquire("https://x.com/a/status/1")!;
  await Deno.writeTextFile(
    lease.path,
    jar(
      line(".x.com", "auth_token", "authtoken-AAAAAAAA"),
      line(".x.com", "ct0", "ct0-rotated-2222"), // same expiry
      line(".x.com", "sess", "session-rotated", 0), // no expiry at all
      line(".x.com", "fresh", "brand-new-cookie"),
      line(".x.com", "stale", "already-expired", 1000),
      line(".evil.example", "planted", "not-for-x"),
    ),
  );
  await lease.release();

  const after = cookies(await Deno.readTextFile(source));
  assertEquals(after[".x.com ct0"], "ct0-rotated-2222");
  assertEquals(after[".x.com sess"], "session-rotated");
  assertEquals(after[".x.com fresh"], "brand-new-cookie");
  assertEquals(after[".x.com stale"], undefined);
  assertEquals(after[".evil.example planted"], undefined);
  assertEquals((await Deno.stat(source)).mode! & 0o777, 0o600);
});

Deno.test("release - a stale copy does not overwrite another job's newer value", async () => {
  const { source, manager } = await setup(X_SOURCE);
  const first = manager.acquire("https://x.com/a/status/1")!;
  const second = manager.acquire("https://x.com/b/status/2")!;

  const firstCopy = (await Deno.readTextFile(first.path)).replace(
    "ct0-original-1111",
    "ct0-from-first-job",
  );
  await Deno.writeTextFile(first.path, firstCopy);
  await first.release();
  // The second job never touched ct0; its copy still has the old value.
  await second.release();

  assertEquals(
    cookies(await Deno.readTextFile(source))[".x.com ct0"],
    "ct0-from-first-job",
  );
});

Deno.test("attach - the lease is released and wiped when the process exits", async () => {
  const { source, manager } = await setup(X_SOURCE);
  const lease = manager.acquire("https://x.com/a/status/1")!;
  const proc = fakeProcess();
  lease.attach(proc);
  await Deno.writeTextFile(
    lease.path,
    (await Deno.readTextFile(lease.path)).replace(
      "ct0-original-1111",
      "ct0-after-run",
    ),
  );
  proc.exit();
  await lease.release(); // joins the release the exit started

  assertEquals(manager.activeCount, 0);
  await assertNotFound(lease.path);
  assertEquals(
    cookies(await Deno.readTextFile(source))[".x.com ct0"],
    "ct0-after-run",
  );
});

Deno.test("sweep - an expired lease stops its process before wiping, and is not merged", async () => {
  let now = NOW_MS;
  const { source, manager } = await setup(X_SOURCE, {
    ttlMs: 1_000,
    now: () => now,
  });
  const lease = manager.acquire("https://x.com/a/status/1")!;
  // Like yt-dlp: on SIGTERM it saves its jar to the lease file, then exits.
  const proc = fakeProcess((signal) => {
    if (signal === "SIGTERM") {
      Deno.writeTextFileSync(
        lease.path,
        jar(line(".x.com", "ct0", "written-on-close")),
      );
      proc.exit();
    }
  });
  lease.attach(proc);

  now += 2_000;
  await manager.sweep();

  assertEquals(proc.signals, ["SIGTERM"]);
  assertEquals(manager.activeCount, 0);
  await assertNotFound(lease.path);
  assertEquals(await Deno.readTextFile(source), X_SOURCE);
});

Deno.test("sweep - a process that ignores SIGTERM gets SIGKILL", async () => {
  let now = NOW_MS;
  const { manager } = await setup(X_SOURCE, { ttlMs: 1_000, now: () => now });
  const lease = manager.acquire("https://x.com/a/status/1")!;
  const proc = fakeProcess((signal) => {
    if (signal === "SIGKILL") proc.exit();
  });
  lease.attach(proc);
  now += 2_000;
  await manager.sweep();
  assertEquals(proc.signals, ["SIGTERM", "SIGKILL"]);
  await assertNotFound(lease.path);
});

Deno.test("lease dir - leftovers from a previous run are wiped on first use", async () => {
  const { root, manager } = await setup(X_SOURCE);
  await Deno.mkdir(`${root}/leases`, { recursive: true });
  await Deno.writeTextFile(`${root}/leases/old.txt`, "leftover cookies");
  const lease = manager.acquire("https://x.com/a/status/1")!;
  await assertNotFound(`${root}/leases/old.txt`);
  await lease.release({ merge: false });
});

Deno.test("seed - replaces the source only when the seed changes", async () => {
  const root = await Deno.makeTempDir({ prefix: "lease-seed-" });
  const seed = `${root}/seed.txt`;
  const source = `${root}/x_cookies.txt`;
  await Deno.writeTextFile(seed, X_SOURCE);
  const make = () =>
    new CookieLeaseManager({
      dir: `${root}/leases`,
      sources: [{ site: COOKIE_SITES.x, path: source, seedPath: seed }],
      ttlMs: 60_000,
    });

  make();
  assertEquals(await Deno.readTextFile(source), X_SOURCE);

  // Refreshed by merge-back; a restart with the same seed keeps the refresh.
  const refreshed = X_SOURCE.replace("ct0-original-1111", "ct0-refreshed");
  await Deno.writeTextFile(source, refreshed);
  make();
  assertEquals(await Deno.readTextFile(source), refreshed);

  // A new export in the secret wins.
  const reexported = X_SOURCE.replace(
    "authtoken-AAAAAAAA",
    "authtoken-BBBBBBBB",
  );
  await Deno.writeTextFile(seed, reexported);
  make();
  assertEquals(await Deno.readTextFile(source), reexported);
});

Deno.test("scrub - masks leased values and known session cookies", async () => {
  const { manager } = await setup(X_SOURCE);
  const lease = manager.acquire("https://x.com/a/status/1")!;
  const text = manager.scrub(
    "ERROR: header was ct0-original-1111 and Cookie: auth_token=zzzzzzzzzz; SAPISID=qqqqqq",
  );
  assertFalse(text.includes("ct0-original-1111"));
  assertFalse(text.includes("zzzzzzzzzz"));
  assertFalse(text.includes("qqqqqq"));
  assertStringIncludes(text, "auth_token=<redacted>");
  await lease.release({ merge: false });
});

Deno.test("scrubStream - a secret split across chunks is still masked", async () => {
  const enc = new TextEncoder();
  const source = ReadableStream.from([
    enc.encode("WARNING: auth_tok"),
    enc.encode("en=secretvalue123 x\nnext li"),
    enc.encode("ne"),
  ]);
  const out = await new Response(
    scrubStream(source, (t) => t.replace(/secretvalue123/g, "<redacted>")),
  ).text();
  assertEquals(out, "WARNING: auth_token=<redacted> x\nnext line");
});

Deno.test("launcher - leased runs get --cookies <copy>, scrubbed stderr, and release on exit", async () => {
  const { manager } = await setup(X_SOURCE);
  const proc = fakeProcess();
  const enc = new TextEncoder();
  const stub = {
    ...proc,
    killed: false,
    stdout: ReadableStream.from([] as Uint8Array[]),
    stderr: ReadableStream.from([
      enc.encode("ERROR: ct0-original-1111 rejected\n"),
    ]),
  };
  const spawned: string[][] = [];
  const launch = createYtDlpLauncher({
    buildSiteArgs: () => ["--proxy", "http://proxy:1"],
    spawnPythonProcess: ((args: string[]) => {
      spawned.push(args);
      return stub;
    }) as any,
    cookieLeases: manager,
  });

  const { process, args } = launch({
    url: "https://x.com/a/status/1",
    flags: ["--dump-json"],
    reason: "test",
  });
  assertEquals(args[0], "--cookies");
  assertStringIncludes(args[1], "/leases/");
  assertEquals(args.slice(2, 4), ["--proxy", "http://proxy:1"]);
  assertEquals(
    await new Response(process.stderr).text(),
    "ERROR: <redacted> rejected\n",
  );
  assertEquals(manager.activeCount, 1);

  proc.exit();
  await proc.status;
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(manager.activeCount, 0);
  await assertNotFound(args[1]);
});

Deno.test("launcher - a lease expiry does not read as a deliberate kill", async () => {
  let now = NOW_MS;
  const { manager } = await setup(X_SOURCE, { ttlMs: 1_000, now: () => now });
  let rawKilled = false;
  const proc = fakeProcess((signal) => {
    rawKilled = true;
    if (signal === "SIGTERM") proc.exit();
  });
  const stub = {
    ...proc,
    get killed() {
      return rawKilled;
    },
    stdout: ReadableStream.from([] as Uint8Array[]),
    stderr: ReadableStream.from([] as Uint8Array[]),
  };
  const launch = createYtDlpLauncher({
    buildSiteArgs: () => [],
    spawnPythonProcess: (() => stub) as any,
    cookieLeases: manager,
  });
  const { process } = launch({
    url: "https://x.com/a",
    flags: [],
    reason: "t",
  });
  now += 2_000;
  await manager.sweep();
  assert(rawKilled);
  assertFalse(process.killed);
  process.kill();
  assert(process.killed);
});

Deno.test("launcher - refuses to dump traffic while holding cookies", async () => {
  const { manager } = await setup(X_SOURCE);
  const launch = createYtDlpLauncher({
    buildSiteArgs: () => [],
    spawnPythonProcess: (() => {
      throw new Error("must not spawn");
    }) as any,
    cookieLeases: manager,
  });
  assertThrows(
    () =>
      launch({
        url: "https://x.com/a",
        flags: ["--print-traffic"],
        reason: "t",
      }),
    Error,
    "Refusing to dump raw traffic",
  );
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(manager.activeCount, 0);
});

Deno.test("launcher - sites without a source get no cookies", async () => {
  const { manager } = await setup(X_SOURCE);
  const launch = createYtDlpLauncher({
    buildSiteArgs: () => [],
    spawnPythonProcess: (() => ({ pid: 1 })) as any,
    cookieLeases: manager,
  });
  const { args } = launch({
    url: "https://iwara.tv/video/1",
    flags: [],
    reason: "t",
  });
  assertFalse(args.includes("--cookies"));
});

Deno.test("env - per-site file wins, COOKIES_FILE is the fallback, seeds need a file", () => {
  const env = (vars: Record<string, string>) => ({
    get: (k: string) => vars[k],
  });
  const both = createCookieLeaseManagerFromEnv(env({ COOKIES_FILE: "/c.txt" }));
  assertEquals(both.siteNames, ["x", "youtube"]);
  const xOnly = createCookieLeaseManagerFromEnv(
    env({ X_COOKIES_FILE: "/x.txt" }),
  );
  assertEquals(xOnly.siteNames, ["x"]);
  const seedOnly = createCookieLeaseManagerFromEnv(
    env({ X_COOKIES_SEED_FILE: "/run/secrets/x_cookies" }),
  );
  assertEquals(seedOnly.siteNames, []);
  assertEquals(createCookieLeaseManagerFromEnv(env({})).siteNames, []);
});

async function assertNotFound(path: string) {
  try {
    await Deno.stat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  throw new Error(`expected ${path} to be gone`);
}
