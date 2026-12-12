# Plan: credential leases (safer cookie and login handling)

Status: **proposed, not built.** Owner answered decisions 1-3 on 2026-12-12
(see the end). Decision 4 (step 2) and 5 (lease isolation) are still open.

**Order agreed:** build step 1 with **X as the template** (lease plumbing,
read-only source, throwaway copies, scrubbing). YouTube plugs into the same
plumbing later, once a secondary age-verified Google account exists; no
YouTube cookies are configured until then.

## Why

Today every credential yt-diff uses sits in the container for its whole
lifetime, in a form anyone who can read the container can use:

| Credential | How it arrives today | Problem |
| --- | --- | --- |
| X cookies | `secrets/cookie_secret.txt` bind-mounted **read-write** at `CONTAINER_COOKIES_FILE`, passed as `X_COOKIES_FILE` (`docker-compose.yml:99-101,146`) | yt-dlp rewrites the file at the end of **every** run (see below). One run against a logged-out session saved a jar without `auth_token`/`ct0`, and the source of truth was gone on the Pi and the laptop (RCA, 2026-12-12). |
| YouTube cookies | Not configured. `YOUTUBE_COOKIES_FILE` → `COOKIES_FILE` exists in `index.ts:276-288` but neither is set in compose. | Age-gated videos and the bot check ("Sign in to confirm you're not a bot") have no fallback. Adding them the same way as X would put the owner's Google session in a read-write file mounted permanently. |
| Iwara username/password | Docker secret `iwara_config` (`IWARA_CONF_FILE`), passed as `--username/--password` argv | Burner account. Already redacted from logs by `redactSecretArgs` (`src/handlers/pipeline/ytdlp.ts:78`). Argv is visible in `/proc/<pid>/cmdline` inside the container. Owner is fine keeping this. |
| Proxy credentials | Docker secret `proxy_string`, passed as `--proxy` argv | Already redacted. Out of scope. |

The owner's constraints (thread, 2026-12-12):

- X cookies and the Iwara burner may stay as they are.
- **YouTube cookies are the target.** They must not sit raw in the container,
  must not reach logs, and should be usable "for one video or one session"
  and then wiped.
- Prefer no manual cookie rotation (the appeal of `--cookies-from-browser`).
- Headless Pi 5 is the production host. Never touched by Claude.

## Facts that shape the design

Checked against yt-dlp 2026.12.06 source (`yt_dlp/cookies.py`,
`yt_dlp/YoutubeDL.py`) and the yt-dlp issue tracker.

1. **`--cookies FILE` is read *and written back*.** `YoutubeDL.close()` calls
   `save_cookies()`, which saves the whole jar to `FILE` whenever `cookiefile`
   is set. Cookies the site expired or cleared during the run disappear from the
   file. That is the X failure: the source file *is* the scratch file. It also
   means the file must be writable, which is why compose mounts it
   `read_only: false`.
2. **`--cookies-from-browser` never writes back** to the browser. For Firefox it
   copies `cookies.sqlite` into a `tempfile.TemporaryDirectory` and reads the
   copy, so a read-only profile mount works. It copies only the main database,
   not `cookies.sqlite-wal`, so cookies written while Firefox is open may be
   missed until Firefox checkpoints or closes.
3. **Firefox does not encrypt cookies.** `cookies.sqlite` is plaintext. Mounting
   a profile is mounting every cookie of every site in it. The Firefox
   *password store* (`logins.json`/`key4.db`) is not used by yt-dlp at all, and
   YouTube has no username/password login in yt-dlp, so cookies are the only
   route for YouTube.
4. **Firefox containers can scope the read.** The spec is
   `firefox:PROFILE::CONTAINER`; yt-dlp filters `moz_cookies` by the
   container's `userContextId`. A profile with a "YouTube" container then yields
   only that container's cookies.
5. **YouTube rotates session cookies from the browser.** An open, logged-in tab
   rotates them in the background, which invalidates an exported copy; that is
   why the yt-dlp wiki says to export from a private window and close it.
   Reading live from a browser profile sidesteps this, *if* the profile is
   the one being refreshed. A profile nobody opens does not rotate; its cookies
   last until Google expires or revokes the session (weeks, not hours), then
   need one re-login.
6. **yt-dlp says when it needs login.** Auth failures end with
   `Use --cookies-from-browser or --cookies for the authentication.`
   (`extractor/common.py:598`), preceded by YouTube's own text: "Sign in to
   confirm your age", "Sign in to confirm you're not a bot", "This video is
   private", "members-only". That is enough to retry with a credential only
   when one is needed.
7. **Account risk.** The yt-dlp maintainers warn that using an account with
   yt-dlp can get it flagged, more so from a VPN/datacenter IP, which is where
   YouTube traffic goes today (`buildSiteArgs` routes YouTube through the
   proxy). A secondary, age-verified Google account is the safer default.
8. **Cookie values do not appear in normal yt-dlp output.** They do with
   `--print-traffic` and `--dump-pages`/`--write-pages`, which dump raw requests
   or responses. Those flags must never be combined with a credential.

## Options considered

| Option | Pi 5 / headless | Rotation | At rest | Write-back | Verdict |
| --- | --- | --- | --- | --- | --- |
| **A. Status quo, add `YOUTUBE_COOKIES_FILE`** | Works | Manual re-export every few weeks, plus breakage whenever the browser rotates | Plain file, read-write, always mounted | Overwrites the source every run (the X bug) | Rejected: the thing to get away from. |
| **B. Docker/Compose secret** (read-only `/run/secrets/...`) | Works | Manual re-export | Plain file on host, read-only in container. Compose (non-Swarm) secrets are bind mounts, not encrypted. | `--cookies` on a read-only file fails at save, so a copy is needed anyway | Good as a *storage* format for X/Iwara; not enough for YouTube alone. |
| **C. `--cookies-from-browser` with the laptop's Firefox profile** | No browser on the Pi; copying the laptop profile over means two copies that rotate against each other | None while the browser is live | Whole profile, every site, plaintext | None (good) | Rejected for production: exposes every site's session and does not fit the Pi. Fine for ad hoc laptop runs. |
| **D. `--cookies-from-browser` with a dedicated profile** (YouTube-only, ideally one Firefox container) | Works with a throwaway login browser on the Pi (see below) | Re-login only when Google ends the session | Plaintext `cookies.sqlite`, but holds only the YouTube account | None | **Chosen source.** |
| **E. sops/age-encrypted files** | Works, but the age key must live on the Pi to decrypt | Manual | Encrypted on disk and in git/backups | n/a | Protects copies of the file (backups, git), not the running box where the key sits next to it. Optional extra for `secrets/`, not the answer here. |
| **F. Password manager CLI** (`bw`/`bws`, `rbw`, `pass`, Podman `pass` secret driver) | Needs an unlocked vault: a master password, API token or passphrase-less GPG key on the Pi | Manual (the vault holds an exported cookie file) | Encrypted in the vault, unlock secret on disk | n/a | Moves the secret into a vault and puts the vault's key on the same disk. More moving parts, little gain on a single headless host. |
| **G. Credential broker sidecar** handing out short leases | Works | Depends on its source (pair with D) | Source only in the broker container; yt-diff never mounts it | Leases are throwaway copies, so write-back is harmless | **Chosen delivery.** |

## Recommendation

**Build a lease model: yt-diff asks for a YouTube cookie only after yt-dlp
says it needs one, gets a throwaway copy scoped to one download or one
listing, and the copy is deleted when that job ends. The cookies come from a
dedicated Firefox profile that only a small broker container can read.**

Build it in two steps so the first is useful on its own and the second does not
change yt-diff's code paths again.

### Step 1: leases inside yt-diff (no new container)

1. **`CredentialProvider` interface** in `src/credentials/`:
   `lease({ site, scope: "download" | "listing", ref }) → { cookiesPath, release() }`.
   The first provider, `FileProvider`, reads a source file that yt-dlp
   never sees (`/var/lib/ytdiff-creds/<site>_cookies.txt`, seeded once from
   the `<site>_cookies` Docker secret) and writes a copy to
   `/run/ytdiff-leases/<leaseId>.txt` (mode `0600`) on a `tmpfs` mount.
2. **yt-dlp only ever sees the lease file.** `buildSiteArgs` stops reading
   `*_COOKIES_FILE` directly; the launcher asks for a lease and passes
   `--cookies <lease path>`. yt-dlp's write-back now lands on the throwaway
   copy, which is exactly what a session wants (cookies refreshed mid-listing
   carry over between chunks) and can no longer destroy the source.
   **This alone fixes the X cookie wipe from the RCA**, so X moves to the same
   path, and compose drops the read-write bind mount into yt-diff.

   **Merge-back on release, so refreshes are not lost.** yt-dlp writes the jar
   back because sites set and refresh cookies on responses (X's `ct0`,
   YouTube's `VISITOR_INFO1_LIVE`/`__Secure-YEC`, Cloudflare clearance). It is
   generic behaviour of `--cookies`, not something the site needs. A
   throwaway copy alone would drop those refreshes, and every run would start
   from the original values. So on release the provider merges the lease
   back into the source, with rules that make the RCA failure impossible:
   - only cookies for the site's own domains;
   - add or update a cookie only if its expiry is later than the source's
     copy and not in the past;
   - **never delete.** A cookie missing from the lease (logged out, cleared by
     a `Set-Cookie` with a past expiry) leaves the source untouched. A
     logged-out run therefore cannot wipe `auth_token`;
   - jobs that overlap merge one at a time (a mutex per source file); the
     later expiry wins per cookie.

   The source file then lives in a directory only the provider writes
   (`/var/lib/ytdiff-creds/x_cookies.txt`, `0600`, a small named volume),
   seeded once from `secrets/x_cookies.txt`. It is not passed to yt-dlp.
   Sessions that die server-side still die (the merge cannot revive them),
   but the failure shows as "login required" instead of a silently emptied
   file, and the bot can say so.
3. **Retry on auth failure, not up front (YouTube, deferred).** A YouTube
   download or listing runs without cookies first. If it fails with the age
   gate, private or members-only marker (fact 6), the job takes a lease and
   retries once. **The "not a bot" check never takes a lease** (owner,
   2026-12-12: account cookies over a flagged VPN IP is how accounts get
   banned). X keeps leasing up front (it needs login for nearly everything).
   This item waits for the secondary Google account.

   How "fails first, then retries" plays out:
   - **Download:** the job's first yt-dlp run exits non-zero and its stderr
     tail carries the marker. Before the job is marked failed, it takes a
     lease and runs once more. The user sees one job that took a little
     longer, not a failure. Same job id, same queue slot; the retry counts
     against the job's existing timeout.
   - **Listing:** listings run with `--flat-playlist`, which does not open
     each video, so an age-gated *video* inside a channel does not fail a
     listing. What fails is a playlist that is itself private (Watch Later,
     Liked, members-only). That listing exits with the marker before any
     item arrives; it takes a lease and re-runs from the start, and the lease
     stays for all of its chunks.
   - Markers match on yt-dlp's own hint `Use --cookies-from-browser or
     --cookies for the authentication` plus the YouTube reason text, never on
     the bot-check text.

   **Iwara in step 1: unchanged.** Username and password still come from the
   `iwara_config` secret and go to yt-dlp as `--username/--password`, which
   the log redaction already masks. Two notes, not changed in step 1 because
   it is a burner: the password is visible in `/proc/<pid>/cmdline` to anything
   in the container while a run is going (a `--netrc-location` file lease would
   fix that, since the extractor has `_NETRC_MACHINE = 'iwara'`), and the
   extractor caches its login token in yt-dlp's cache dir
   (`~/.cache/yt-dlp`), which outlives the run.
4. **Scope and cleanup.**
   - Download: one lease per download job, released when the job settles
     (done, failed, cancelled, paused). Parallel jobs get separate files, so
     there is no shared write-back race.
   - Listing: one lease for the whole listing (all chunks of a channel
     index), released when the listing finishes or is cancelled.
   - Hard TTL per lease (proposed 30 min download, 3 h listing) enforced by
     a sweeper, plus a sweep of `/run/ytdiff-leases/` at startup. `tmpfs`
     means a reboot or container recreate wipes everything.
   - Release = overwrite then unlink. (On `tmpfs` the overwrite is belt and
     braces; there is no disk block to recover.)
5. **Log and output hygiene.**
   - Never pass cookie *content* through argv or env; only the lease path.
   - Refuse to start yt-dlp with a lease alongside `--print-traffic`,
     `--dump-pages` or `--write-pages`.
   - Add a value scrubber to every place yt-dlp stderr is kept or forwarded
     (the download `stderrTail` ring buffer, listing `stderrReason()`, error
     rows in the DB, socket `download-failed` events, bot "failed: <reason>"
     replies): mask any cookie value from the active lease, and the known
     Google session cookie names (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`,
     `__Secure-*PSID*`, `LOGIN_INFO`) if they ever appear as `name=value`.
   - Log lease events at info with site, scope, job ref and lease id, never
     the path's contents: "lease yt/listing for <playlistUrl> issued",
     "released", "expired by sweeper". That doubles as an audit trail.
   - Drop the `logger.debug("Using cookies file …")` lines.
6. **Tests.** Unit: lease lifecycle (issue, release, TTL sweep, startup sweep),
   the auth-failure classifier against captured yt-dlp messages, the scrubber,
   and the flag refusal. E2E (yt-diff-tests): teach mock-tube to answer one
   URL with the age-gate error unless a cookie is sent, and assert the retry
   leases, succeeds, and leaves `/run/ytdiff-leases/` empty.

### Step 2: broker sidecar with a dedicated Firefox profile

1. **`yt-cred-broker` container.** Our own code, not a third-party product:
   a new image (`python:3-slim` plus the `yt_dlp` package, about 200 lines in
   `broker/` in this repo, built by the same CI). It imports yt-dlp's
   `extract_cookies_from_browser` and nothing else. It alone mounts the
   profile, read-only. It listens on a Unix socket in a shared volume; no TCP
   port, no network at all (`network_mode: none`). It holds the merge-back
   logic from step 1 for its own sources.
2. **Lease request**: yt-diff's `BrokerProvider` sends
   `{site, scope, ref, ttl}`. The broker reads the profile with
   `firefox:/profile::YouTube`, keeps only `.youtube.com`/`.google.com`
   cookies, writes the Netscape file into the shared `tmpfs` lease directory
   and returns its path. It runs the release and TTL sweep itself, so a
   crashed yt-diff cannot leave a lease behind past its TTL.
3. **The profile (owner's choice: prepared on the laptop, copied to the
   Pi).** On the laptop, create a **new, dedicated** Firefox profile
   (`firefox -P`), add a "YouTube" Firefox container, sign in to the
   secondary account there, and quit Firefox (quitting checkpoints the WAL,
   so fact 2's caveat does not bite). Copy only `cookies.sqlite` and
   `containers.json` from that profile to the Pi's profile volume (a small
   `scripts/push-yt-profile.sh` does the copy over SSH, run by the owner).
   Rules that keep this working:
   - Never browse with that profile afterwards. If the laptop rotates the
     session, the Pi's copy dies (fact 5).
   - Never copy the everyday profile: it carries every site's cookies (fact 3).
   - Signing in from the laptop's IP and using the cookies from the Pi's VPN
     egress is an IP mismatch Google may challenge. If that bites, the
     fallback is a temporary login browser on the Pi (`docker compose
     --profile yt-login up yt-login`, Firefox behind noVNC, LAN only), which
     the owner prefers to avoid.
   **On the IdeaPad** (Firefox installed on the same machine, compose on
   the same machine) there is nothing to copy: the broker mounts the
   dedicated profile directory straight from the host, read-only, e.g.
   `~/.mozilla/firefox/<id>.yt-diff:/profile:ro` (snap Firefox keeps it under
   `~/snap/firefox/common/.mozilla/firefox/`, Flatpak under
   `~/.var/app/org.mozilla.firefox/.mozilla/firefox/`). The broker runs as the
   host user's UID (1000) because profile directories are `0700`. On each
   lease it copies `cookies.sqlite` **and** `cookies.sqlite-wal` to its tmpfs
   and reads them with sqlite, so cookies Firefox wrote seconds ago are seen
   even while Firefox is open (this is the fix for fact 2's caveat; plain
   `--cookies-from-browser` copies only the main file). Here the dedicated
   profile may be used as a live browser: Firefox keeps rotating the
   session and every lease reads the current values, which is the "never
   rotate by hand" setup. Firefox talks to Google; the broker only reads the
   files Firefox leaves on disk. Firefox needs no extension and no change.

4. **When the session ends** (Google signs it out), leases start failing with
   the auth marker *after* a lease. The broker marks the source stale, yt-diff
   stops asking for a cool-down period, and the bot sends one message:
   "YouTube sign-in expired; run the yt-login container." No manual cookie
   export ever.
5. **What yt-diff loses access to**: the profile, the source cookies, and the
   broker's code path. It holds a cookie only while a lease is open, and only
   the YouTube part.

### What this does and does not protect against

- Protects: cookies in logs, DB rows, bot messages and socket events; a run
  that wipes the source; stale copies lying around; any yt-dlp run for an
  unrelated site (a compromised extractor, a hostile page) finding a Google
  session on disk; the yt-diff container's backups or volume containing it.
- Does not protect: root on the Pi, or a compromised broker. The profile is
  plaintext on the Pi's disk. Full-disk encryption on the Pi, or sops/age for
  backups of the profile volume, are the layers for that, and out of scope.
- While a lease is open, the yt-dlp process holding it can read it. That is
  the point of short, scoped leases.
- **Not yet: other jobs running at the same time.** Every yt-dlp process
  runs as the same container user (`spawnPythonProcess`, `index.ts:207`), so
  while a lease is open, an unrelated job's yt-dlp could read
  `/run/ytdiff-leases/`. Mode `0600` and random names do not stop a same-UID
  process. Closing this is decision 5. Until then the guarantee is "no
  credential on disk when no lease is open", not "only the leasing job can
  read it". (Raised by Codex on PR #164.)

## Rollout

Each item is one PR, in order. All tested against the seed DB and mock-tube;
nothing runs against the Pi. The owner deploys.

1. `feat/credential-leases`: `CredentialProvider`, `FileProvider`, lease dir on
   `tmpfs`, X moved to a read-only secret + lease, scrubber, flag refusal,
   tests. Compose: replace the read-write cookie bind mount with an `x_cookies`
   secret and a `tmpfs` at `/run/ytdiff-leases`.
2. `feat/youtube-auth-retry` (**deferred** until the secondary Google
   account exists): auth-failure classifier and retry-with-lease for YouTube
   downloads and listings (no lease on the bot check), with
   `YOUTUBE_COOKIES_FILE` served through `FileProvider`. Mock-tube age-gate
   fixture.
3. `feat/cred-broker` (if decision 4 says yes): the broker container,
   `BrokerProvider`, `scripts/push-yt-profile.sh`, stale-source notification. `FileProvider` stays for X and
   for setups without a broker.
4. Docs: update `docs/YOUTUBE_AUTH_AND_SCRAPING.md` and the env files; a short
   runbook for preparing and copying the profile.

Deploy note for the owner: step 1 changes compose (secret instead of bind
mount). The X cookie file has to be re-exported once anyway after the RCA;
put the fresh export in `secrets/x_cookies.txt`.

## Decisions for the owner

Answered 2026-12-12:

1. **Google account:** there is no secondary account yet. Build step 1 with X
   as the template; YouTube comes later with a secondary age-verified
   account. The main account is not used.
2. **Bot-check failures:** never take a lease. Only age gate, private and
   members-only do.
3. **Profile:** prepared on the laptop in a dedicated profile and copied to
   the Pi (step 2, item 3). Login browser on the Pi is the fallback only.

Open:

4. **Step 2 at all**, or stop after step 1 (read-only source file plus
   throwaway copies, with manual re-export when the session dies).
5. **Lease isolation between concurrent jobs.** Recommended: yt-dlp stops
   running as the app's own user. Every run uses an unprivileged user
   (`ytdiff-dl`), and only runs that hold a lease use a second one
   (`ytdiff-cred`). The lease directory is owned by the app user with group
   `ytdiff-cred` (dir `0750`, files `0660`: group-writable, because
   yt-dlp's jar save opens the file in place, `yt_dlp/cookies.py:1303`), so a `ytdiff-dl` run cannot list
   or read it. Switching user per spawn needs `CAP_SETUID`/`CAP_SETGID` for
   the Deno process (or a tiny root-owned launcher), and the download folder
   must stay writable by both users through a shared group. More container
   plumbing than anything else in step 1. Cheaper alternative: accept the
   gap and keep it documented.
