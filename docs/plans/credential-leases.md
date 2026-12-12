# Plan: credential leases (safer cookie and login handling)

Status: **proposed, not built.** Needs the owner's sign-off on the open
decisions at the end before any code lands.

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
   The first provider, `FileProvider`, reads a **read-only** source
   (a Docker secret at `/run/secrets/<site>_cookies`) and writes a copy to
   `/run/ytdiff-leases/<leaseId>.txt` (mode `0600`) on a `tmpfs` mount.
2. **yt-dlp only ever sees the lease file.** `buildSiteArgs` stops reading
   `*_COOKIES_FILE` directly; the launcher asks for a lease and passes
   `--cookies <lease path>`. yt-dlp's write-back now lands on the throwaway
   copy, which is exactly what a session wants (cookies refreshed mid-listing
   carry over between chunks) and can no longer destroy the source.
   **This alone fixes the X cookie wipe from the RCA**, so X moves to the same
   path: its source becomes a read-only secret, and compose drops the
   read-write bind mount.
3. **Retry on auth failure, not up front (YouTube).** A YouTube download or
   listing runs without cookies first. If it fails with the auth marker from
   fact 6, the job takes a lease and retries once. X keeps leasing up front
   (it needs login for nearly everything); Iwara is unchanged.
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

1. **`yt-cred-broker` container** (small Python image reusing yt-dlp's
   `extract_cookies_from_browser`). It alone mounts the profile volume,
   read-only. It listens on a Unix socket in a shared volume; no TCP port, no
   network at all (`network_mode: none`).
2. **Lease request**: yt-diff's `BrokerProvider` sends
   `{site, scope, ref, ttl}`. The broker reads the profile with
   `firefox:/profile::YouTube`, keeps only `.youtube.com`/`.google.com`
   cookies, writes the Netscape file into the shared `tmpfs` lease directory
   and returns its path. It runs the release and TTL sweep itself, so a
   crashed yt-diff cannot leave a lease behind past its TTL.
3. **The profile.** A one-off login container on the Pi
   (`docker compose --profile yt-login up yt-login`, an image with Firefox
   behind noVNC, reachable on the LAN/Tailscale only). The owner opens it,
   creates a "YouTube" Firefox container, signs in to the secondary account,
   closes it. The login container stops; the profile volume stays. Signing in
   from the Pi, through the same egress the downloads use, avoids a
   login-IP/use-IP mismatch. Closing Firefox checkpoints the WAL, so fact 2's
   caveat does not bite.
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
- While a lease is open, the yt-dlp process can read it. That is the point of
  short, scoped leases.

## Rollout

Each item is one PR, in order. All tested against the seed DB and mock-tube;
nothing runs against the Pi. The owner deploys.

1. `feat/credential-leases`: `CredentialProvider`, `FileProvider`, lease dir on
   `tmpfs`, X moved to a read-only secret + lease, scrubber, flag refusal,
   tests. Compose: replace the read-write cookie bind mount with an `x_cookies`
   secret and a `tmpfs` at `/run/ytdiff-leases`.
2. `feat/youtube-auth-retry`: auth-failure classifier and retry-with-lease for
   YouTube downloads and listings, with `YOUTUBE_COOKIES_FILE` served through
   `FileProvider` as a stopgap. Mock-tube age-gate fixture.
3. `feat/cred-broker`: the broker container, `BrokerProvider`, the `yt-login`
   compose profile, stale-source notification. `FileProvider` stays for X and
   for setups without a broker.
4. Docs: update `docs/YOUTUBE_AUTH_AND_SCRAPING.md` and the env files; a short
   runbook for the yt-login step.

Deploy note for the owner: step 1 changes compose (secret instead of bind
mount). The X cookie file has to be re-exported once anyway after the RCA;
put the fresh export in `secrets/x_cookies.txt`.

## Decisions for the owner

1. **Which Google account** goes in the profile: the main one, or a secondary
   age-verified one (recommended, see fact 7).
2. **Bot-check failures**: retry with a lease when YouTube says "not a bot",
   or only for age gate / private / members-only? Recommended: age gate,
   private and members-only only, with bot check behind a setting, off by
   default, because account cookies plus a flagged VPN IP is the pattern that
   gets accounts flagged.
3. **Login browser on the Pi** (recommended) or a profile prepared on the
   laptop and copied over once.
4. **Step 2 at all**, or stop after step 1 with a read-only YouTube secret
   and manual re-export.
