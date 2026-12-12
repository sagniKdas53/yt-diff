# Plan: credential leases (safer cookie and login handling)

Status: **agreed scope, not built.** All owner decisions answered on
2026-12-12 (see the end). Only step 1 will be built; the broker sidecar
(old step 2) was dropped as overkill.

**Order agreed:** build step 1 with **X as the template** (lease plumbing,
a source file yt-dlp never sees, throwaway copies, merge-back, scrubbing). YouTube plugs into the same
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
| **D. `--cookies-from-browser` with a dedicated profile** (YouTube-only, ideally one Firefox container) | Works with a throwaway login browser on the Pi (see below) | Re-login only when Google ends the session | Plaintext `cookies.sqlite`, but holds only the YouTube account | None | Only for a broker, which was dropped. Kept for reference. |
| **E. sops/age-encrypted files** | Works, but the age key must live on the Pi to decrypt | Manual | Encrypted on disk and in git/backups | n/a | Protects copies of the file (backups, git), not the running box where the key sits next to it. Optional extra for `secrets/`, not the answer here. |
| **F. Password manager CLI** (`bw`/`bws`, `rbw`, `pass`, Podman `pass` secret driver) | Needs an unlocked vault: a master password, API token or passphrase-less GPG key on the Pi | Manual (the vault holds an exported cookie file) | Encrypted in the vault, unlock secret on disk | n/a | Moves the secret into a vault and puts the vault's key on the same disk. More moving parts, little gain on a single headless host. |
| **G. Credential broker sidecar** handing out short leases | Works | Depends on its source (pair with D) | Source only in the broker container; yt-diff never mounts it | Leases are throwaway copies, so write-back is harmless | Dropped by the owner as overkill (2026-12-12). |

## Recommendation

**Build a lease model inside yt-diff: yt-dlp never sees the stored cookie
file. Each download or listing that needs a login gets a throwaway copy on
`tmpfs`, the copy is merged back (add/refresh only, never delete) and wiped
when the job ends. X uses it first, as the template; YouTube plugs in later
and only asks for a lease after yt-dlp says it needs a login.**

### Step 1: leases inside yt-diff (the whole build)

1. **`CredentialProvider` interface** in `src/credentials/`:
   `lease({ site, scope: "download" | "listing", ref }) → { cookiesPath, release() }`.
   The first provider, `FileProvider`, reads a source file that yt-dlp
   never sees (`/var/lib/ytdiff-creds/<site>_cookies.txt`, seeded from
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
   - the lease remembers the values it was issued with. On release, a
     cookie is written to the source only if this job **changed** it (value
     or expiry differs from what it was issued) and it is not already
     expired. That covers a rotation that keeps the same expiry and session
     cookies with no expiry at all. Cookies the job did not touch are left
     alone, so a long job's stale copy cannot overwrite a newer value another
     job already merged;
   - **never delete.** A cookie missing from the lease (logged out, cleared by
     a `Set-Cookie` with a past expiry) leaves the source untouched. A
     logged-out run therefore cannot wipe `auth_token`;
   - jobs that overlap merge one at a time (a mutex per source file); if two
     jobs changed the same cookie, the later release wins.

   The source file then lives in a directory only the provider writes
   (`/var/lib/ytdiff-creds/x_cookies.txt`, `0600`, a small named volume),
   seeded from `secrets/x_cookies.txt`. It is not passed to yt-dlp.
   **Replacing a dead session:** yt-diff keeps a copy of the seed it last
   applied (`<source>.seed`). At startup, if the seed's content differs from
   that copy, the seed replaces the source (and any refreshes merged into it).
   So the recovery is: re-export into the seed file, recreate yt-diff. No
   lease can be open at that point, since leases only exist while a yt-dlp
   run does and startup wipes leftovers. (As built in #165; raised by Codex.)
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
4. **Scope and cleanup.** *As built (PR #165): one lease per yt-dlp run, not
   per job. Merge-back between runs already carries refreshed cookies across a
   listing's chunks, and a copy then only exists while a process runs. The
   TTL is per run (default 6 h) so it never cuts a slow but healthy download.*
   - Download: one lease per download job, released when the job settles
     (done, failed, cancelled, paused). Parallel jobs get separate files, so
     there is no shared write-back race.
   - Listing: one lease for the whole listing (all chunks of a channel
     index), released when the listing finishes or is cancelled.
   - Hard TTL per lease (proposed 30 min download, 3 h listing). Deleting the
     file alone is not expiry: a running yt-dlp still holds the cookies in
     memory and writes the file again on close. So the lease records the
     process using it, and on expiry the provider sends SIGTERM, waits a
     grace period, sends SIGKILL, waits for exit, and only then wipes the
     file. An expired lease is not merged back. A listing checks its lease
     before each chunk and ends with "lease expired" instead of running a
     chunk against a missing file. (Raised by Codex on PR #164.)
   - A sweep of `/run/ytdiff-leases/` at startup. `tmpfs` means a reboot or
     container recreate wipes everything.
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
6. **Tests.** Unit: lease lifecycle (issue, release, TTL expiry with a fake
   yt-dlp that is still running and writes on close: no file left, source
   unchanged; startup sweep), merge-back (rotated value with the same expiry
   kept, session cookie rotation kept, untouched cookie not overwritten,
   deletion ignored, past expiry ignored),
   the auth-failure classifier against captured yt-dlp messages, the scrubber,
   and the flag refusal. E2E (yt-diff-tests): teach mock-tube to answer one
   URL with the age-gate error unless a cookie is sent, and assert the retry
   leases, succeeds, and leaves `/run/ytdiff-leases/` empty.

### Not building: broker sidecar

A separate no-network container that alone reads a dedicated Firefox profile
(`--cookies-from-browser firefox:/profile::YouTube`) and hands out leases.
Dropped by the owner on 2026-12-12 as overkill. If it ever comes back, the
`CredentialProvider` interface from step 1 is where it plugs in, and the
research above (facts 2-5) still applies.

### What this does and does not protect against

- Protects: cookies in logs, DB rows, bot messages and socket events; a run
  that wipes the source; stale copies lying around; any yt-dlp run for an
  unrelated site (a compromised extractor, a hostile page) finding a Google
  session on disk; the yt-diff container's backups or volume containing it.
- Does not protect against a compromised yt-dlp run (a hostile page or
  extractor). Every yt-dlp process runs as the app's UID, so it can read or
  rewrite the source file in `ytdiff-creds` and any open lease, whether or not
  its own run holds one. Leases keep the source out of yt-dlp's *normal*
  write-back and out of logs; they are not a sandbox. Closing this needs a
  separate UID, which the owner declined (decision 5). (Raised by Codex on
  PR #164.)
- Does not protect: root on the host, or the yt-diff process itself. The
  source file is plaintext in the `ytdiff-creds` volume. Full-disk encryption,
  or sops/age for backups of that volume, are the layers for that, and out of
  scope.
- While a lease is open, the yt-dlp process holding it can read it. That is
  the point of short, scoped leases.
- **Not yet: other jobs running at the same time.** Every yt-dlp process
  runs as the same container user (`spawnPythonProcess`, `index.ts:207`), so
  while a lease is open, an unrelated job's yt-dlp could read
  `/run/ytdiff-leases/`. Mode `0600` and random names do not stop a same-UID
  process. The owner chose to accept this (decision 5). The guarantee is
  "no copy outside the source file when no lease is open", not "only the
  leasing job can read it". (Raised by Codex on PR #164.)

## Rollout

Each item is one PR, in order. All tested against the seed DB and mock-tube;
nothing runs against the Pi. The owner deploys.

1. `feat/credential-leases`: `CredentialProvider`, `FileProvider`, lease dir
   on `tmpfs`, merge-back, TTL with process stop, X moved onto leases,
   scrubber, flag refusal, tests. Compose: replace the read-write cookie bind
   mount with an `x_cookies` secret (seed), a `ytdiff-creds` named volume for
   the source and a `tmpfs` at `/run/ytdiff-leases`.
2. `feat/youtube-auth-retry` (**deferred** until the secondary Google
   account exists): auth-failure classifier and retry-with-lease for YouTube
   downloads and listings (no lease on the bot check), with
   `YOUTUBE_COOKIES_FILE` served through `FileProvider`. Mock-tube age-gate
   fixture.
3. Docs: update `docs/YOUTUBE_AUTH_AND_SCRAPING.md` and the env files.

Deploy note for the owner: step 1 changes compose (secret + volume instead
of the bind mount). The X cookie file has to be re-exported once anyway after the RCA;
put the fresh export in `secrets/x_cookies.txt`.

## Decisions for the owner

Answered 2026-12-12:

1. **Google account:** there is no secondary account yet. Build step 1 with X
   as the template; YouTube comes later with a secondary age-verified
   account. The main account is not used.
2. **Bot-check failures:** never take a lease. Only age gate, private and
   members-only do.
3. **Where to sign in:** on the laptop, not the Pi. With no broker, that
   means: when YouTube lands, sign in to the secondary account in a
   dedicated Firefox profile on the laptop, export its YouTube cookies once
   into `secrets/youtube_cookies.txt` (the seed), and stop using that
   profile so it does not rotate the session (fact 5). Merge-back keeps
   whatever cookies yt-dlp refreshes; when Google ends the session anyway,
   the jobs report "login required" and it is one re-export.
4. **Broker sidecar (old step 2):** not built, overkill.
5. **Separate user for jobs holding a cookie:** not built. It would make
   files that a cookie-holding job downloads land on the host owned by a
   different UID than everything else in the save path, so the app's own
   later moves, renames and deletes (filing, deletion) would need a shared
   group, `umask 002` and setgid directories on the host to keep working,
   plus `CAP_SETUID` in the container. Not worth it for X cookies the owner
   does not consider sensitive. Revisit when YouTube cookies land.
