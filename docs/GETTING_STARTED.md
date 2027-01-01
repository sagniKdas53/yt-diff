# Getting Started with yt-diff

A step-by-step guide to get `yt-diff` running locally for development or
deployed via Docker Compose for production.

---

## What is yt-diff?

`yt-diff` is a self-hosted web application for indexing, monitoring, and
downloading videos using [`yt-dlp`](https://github.com/yt-dlp/yt-dlp). It tracks
playlists and channels, detects new uploads, and lets you archive videos to
local storage — all through a React + Material UI web interface backed by a
Deno/TypeScript server.

### Architecture

```
┌─────────────────────────────────────────────────────────┐
│                     Docker Compose                      │
│                                                         │
│  ┌───────────┐   ┌──────────┐   ┌──────────────────┐   │
│  │  Valkey   │   │ Postgres │   │    pgbackups     │   │
│  │  (Redis)  │   │   (DB)   │   │ (daily backups)  │   │
│  └─────┬─────┘   └────┬─────┘   └────────┬─────────┘   │
│        │              │                   │             │
│        └──────┬───────┘                   │             │
│               │                           │             │
│        ┌──────┴──────┐                    │             │
│        │   yt-diff   │────────────────────┘             │
│        │ (Deno + UI) │                                  │
│        └──────┬──────┘                                  │
│               │                                         │
│        ┌──────┴──────┐                                  │
│        │   Gluetun   │  (optional VPN proxy)            │
│        └─────────────┘                                  │
└─────────────────────────────────────────────────────────┘
```

---

## Prerequisites

| Dependency                  | Purpose                                         | Install                                           |
| :-------------------------- | :---------------------------------------------- | :------------------------------------------------ |
| **Deno**                    | Runtime for the TypeScript backend              | [deno.land](https://deno.land/#installation)      |
| **PostgreSQL**              | Relational database for video/playlist metadata | via Docker or system package                      |
| **Valkey** (or Redis)       | Rate limiting and caching                       | via Docker or system package                      |
| **Python 3**                | Required by `yt-dlp`                            | System package                                    |
| **yt-dlp**                  | Video extraction engine                         | `pip install -U "yt-dlp[default]"`                |
| **curl_cffi**               | Browser impersonation for sites that need it    | `pip install curl_cffi`                           |
| **ffmpeg**                  | Media post-processing (muxing, thumbnails)      | [ffmpeg.org](https://ffmpeg.org/)                 |
| **Node.js & npm**           | Building the React frontend (dev only)          | [nodejs.org](https://nodejs.org/)                 |
| **Docker & Docker Compose** | Production deployment                           | [docker.com](https://docs.docker.com/get-docker/) |

---

## Option A: Local Development

### 1. Clone the Repository

```bash
git clone --recurse-submodules https://github.com/sagniKdas53/yt-diff.git
cd yt-diff
```

> [!NOTE]
> The frontend is a git submodule. The `--recurse-submodules` flag ensures it's
> cloned alongside the backend.

### 2. Install Backend Dependencies

```bash
deno cache --lock=deno.lock index.ts
```

### 3. Build the Frontend

```bash
cd frontend
npm install
npm run build
cd ..
```

The built assets land in `dist/` and are served as static files by the backend.

### 4. Set Up PostgreSQL and Valkey

Run them via Docker (simplest option):

```bash
make local
docker compose up -d yt-db valkey
```

Or install them natively and ensure they're running on the default ports (`5432`
for Postgres, `6379` for Valkey/Redis).

### 5. Configure Secrets

Create these files in the `secrets/` directory:

| File                      | Contents                                                    |
| :------------------------ | :---------------------------------------------------------- |
| `secrets/db_password.txt` | Your PostgreSQL password (must match the `yt-db` container) |
| `secrets/secret_key.txt`  | A random JWT signing key (any string)                       |

Optional:

| File                              | Contents                                                                               |
| :-------------------------------- | :------------------------------------------------------------------------------------- |
| `secrets/cookie_secret.txt`       | Netscape-format cookies for `yt-dlp` (used for x.com, YouTube WL/LL, etc.)             |
| `secrets/proxy_string.txt`        | HTTP proxy URL (e.g., `http://user:pass@host:port/`)                                   |
| `secrets/iwara.json`              | `{"username": "...", "password": "..."}` for Iwara credentials                         |
| `secrets/http_proxy_password.txt` | Password for gluetun's built-in HTTP proxy — required if you run the `gluetun` service |

> [!IMPORTANT]
> `secrets/http_proxy_password.txt` and `secrets/proxy_string.txt` carry the
> same password, and both must agree: gluetun authenticates against the first,
> and yt-diff dials the proxy using the second. A `secrets/` file that
> `docker-compose.yml` references but which does not exist fails
> `docker compose up` for the whole stack, so create the file (empty is fine
> when the proxy is unused) or comment the service out.

### 6. Start the Server

Choose a task based on what you need:

```bash
# Basic — just DB password + secret key
deno task dev

# With cookies (for x.com, YouTube WL/LL)
deno task cookies

# With YouTube API (OAuth) — fast playlist/channel listing
deno task youtube

# With proxy
deno task proxy

# With Iwara credentials
deno task iwara

# Everything enabled
deno task full

# Telegram chat bot (persistent — downloaded files are kept)
deno task bot

# Telegram chat bot (ephemeral — files reaped 15 min after delivery, for testing)
deno task bot:ephemeral

# Code quality and tooling
deno task fmt    # Format code
deno task lint   # Lint code
deno task check  # Type check
deno task ship   # Run check, lint, and fmt together
deno task test:unit  # Unit tests
deno task test:db    # Tests against a real Postgres (needs Docker)
```

The server starts on `http://localhost:8888/ytdiff` by default.

> [!NOTE]
> The `deno task` entries set `DB_PORT=5433` and `REDIS_PORT=6380`, matching the
> non-default host ports the compose file publishes so they cannot collide with
> another project's Postgres or Redis. Inside the compose network the services
> still talk to 5432 / 6379.

#### Chat bot environment variables

Optional — the bot is off unless `BOT_ENABLED=true`, and an instance that never
configures it is unaffected. Full setup guide in [`BOT.md`](./BOT.md).

| Variable                      | Default       | Purpose                                                                                                                    |
| :---------------------------- | :------------ | :------------------------------------------------------------------------------------------------------------------------- |
| `BOT_ENABLED`                 | `false`       | Master switch. Nothing is constructed when false.                                                                          |
| `BOT_TELEGRAM_TOKEN_FILE`     | —             | Path to the bot token (or `BOT_TELEGRAM_TOKEN` inline).                                                                    |
| `BOT_ALLOWED_CHAT_IDS`        | —             | Comma-separated. **Empty ⇒ the bot refuses to start.**                                                                     |
| `BOT_PUBLIC_BASE_URL`         | server origin | Override for the download-link origin. Defaults to `PROTOCOL://HOSTNAME[:PORT]` — the origin logged at startup.            |
| `BOT_RETENTION_MODE`          | `ephemeral`   | `ephemeral` \| `persistent`. Persistent registers no reaper.                                                               |
| `BOT_RETENTION_HOURS`         | `24`          | Fractional allowed (`0.25` = 15 min).                                                                                      |
| `BOT_REAP_INTERVAL`           | `0 * * * *`   | Reaper cron; ephemeral mode only.                                                                                          |
| `BOT_TELEGRAM_MAX_UPLOAD`     | `50000000`    | Above this a link is sent instead of the file.                                                                             |
| `BOT_MAX_PENDING_PER_CHAT`    | `20`          | Downloads plus playlist listings one chat may have in flight.                                                              |
| `BOT_MAX_CONCURRENT_MESSAGES` | `20`          | Link submissions worked on at once. The rest queue in order; nothing is dropped, and questions like `/status` never queue. |
| `BOT_LARGE_FILE_WARN`         | `104857600`   | Warn before downloading if the estimate exceeds 100 MB.                                                                    |

The bot **fails closed**: any misconfiguration (empty allowlist, missing token,
invalid retention mode, non-cron reap interval, non-numeric retention hours)
logs an error and starts no adapters rather than running unguarded.

### 7. Register a User

Open the UI in your browser, click **Sign Up**, and create your first account.
The server logs a warning on startup if no users exist yet.

---

## Option B: Docker Deployment

### 1. Clone the Repository

```bash
git clone --recurse-submodules https://github.com/sagniKdas53/yt-diff.git
cd yt-diff
```

### 2. Configure Environment

Edit `base.env` for shared defaults and `local.env`/`pi5.env`/`pi4.env` for
deployment-specific values:

```ini
# Shared defaults live in base.env
PROTOCOL=https
PORT=8888
BASE_URL=/ytdiff

# Deployment-specific values live in local.env, pi5.env, or pi4.env
HOSTNAME=your.hostname.here

# Paths (host machine)
HOST_SAVE_PATH=/path/to/your/video/storage
DB_LOCATION=/path/to/postgres/data
DB_BACKUP_LOCATION=/path/to/backup/dir
HOST_COOKIES_FILE=/path/to/cookies.txt  # x.com cookies; mounted read-only as the x_cookies secret (a seed)

# Database
DB_USERNAME=ytdiff
DB_HOST=yt-db

# Scheduling
UPDATE_SCHEDULED=0 */12 * * *
PRUNE_INTERVAL=0 */12 * * *
TZ_PREFERRED=Asia/Kolkata
```

Create the secret files in `secrets/` (`db_password.txt`, `secret_key.txt`,
etc.) as described in [Option A, Step 5](#5-configure-secrets).

### 3. Build & Start

Using the pre-built image from GHCR:

```bash
make local
docker compose up -d
```

Or build locally:

```bash
make local
make build
docker compose up -d
```

This starts all services: `yt-db`, `valkey`, `yt-diff`, `pgbackups`, `pgadmin`,
and `gluetun` (VPN).

### 4. Verify

```bash
curl -f http://localhost:8888/ytdiff/ping
# → pong
```

Open `https://your.hostname/ytdiff` in your browser to access the UI.

---

## First Steps After Setup

1. **Register** — create your user account through the registration page.
2. **Add a Playlist** — paste a YouTube playlist, channel, or single video URL.
   Choose a monitoring type:
   - `Start` — new videos at the top (channels)
   - `End` — new videos at the bottom (playlists you add to)
   - `Full` — complete re-scan every cycle
   - `N/A` — no automatic monitoring
3. **Wait for Listing** — the server indexes all videos. For YouTube playlists
   and channels, this uses the YouTube Data API (seconds) if configured, or
   falls back to `yt-dlp` (minutes to hours). Watch progress via the real-time
   WebSocket updates in the UI.
4. **Download** — select videos and click download. Files are saved to your
   configured `SAVE_PATH`.

---

## Environment Variable Reference

### Server

| Variable           | Default     | Description                                            |
| :----------------- | :---------- | :----------------------------------------------------- |
| `PROTOCOL`         | `http`      | Protocol for URL generation (`http` or `https`)        |
| `HOSTNAME`         | `localhost` | Server hostname                                        |
| `PORT`             | `8888`      | HTTP listen port                                       |
| `BASE_URL`         | `/ytdiff`   | URL prefix for all routes                              |
| `HIDE_PORTS`       | `false`     | Omit port from logged URLs (behind a reverse proxy)    |
| `USE_NATIVE_HTTPS` | `false`     | Enable built-in HTTPS (requires `SSL_KEY`, `SSL_CERT`) |
| `NO_COLOR`         | `false`     | Disable ANSI colors in log output                      |

### Database

| Variable           | Default     | Description                                   |
| :----------------- | :---------- | :-------------------------------------------- |
| `DB_HOST`          | `localhost` | PostgreSQL hostname                           |
| `DB_USERNAME`      | `ytdiff`    | PostgreSQL username                           |
| `DB_PASSWORD_FILE` | —           | Path to file containing the DB password       |
| `DB_PASSWORD`      | —           | Direct DB password (fallback if file not set) |

### Redis / Valkey

| Variable         | Default     | Description                      |
| :--------------- | :---------- | :------------------------------- |
| `REDIS_HOST`     | `localhost` | Redis/Valkey hostname            |
| `REDIS_PORT`     | `6379`      | Redis/Valkey port                |
| `REDIS_PASSWORD` | —           | Redis/Valkey password (optional) |

### Downloads & Listings

| Variable                     | Default                   | Description                                                                                                                                                                                                                        |
| :--------------------------- | :------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SAVE_PATH`                  | `/home/.../yt-diff-data/` | Root directory for downloaded files                                                                                                                                                                                                |
| `COOKIES_FILE`               | —                         | Path to Netscape-format cookies file (global fallback for all sites)                                                                                                                                                               |
| `X_COOKIES_FILE`             | —                         | Path to cookies file for x.com only (overrides `COOKIES_FILE`)                                                                                                                                                                     |
| `YOUTUBE_COOKIES_FILE`       | —                         | Path to cookies file for YouTube only (overrides `COOKIES_FILE`)                                                                                                                                                                   |
| `X_COOKIES_SEED_FILE`        | —                         | Read-only seed copied over `X_COOKIES_FILE` when it changes (`YOUTUBE_COOKIES_SEED_FILE` likewise). The cookie files must be writable: yt-dlp only gets per-run copies, merged back on exit. See docs/YOUTUBE_AUTH_AND_SCRAPING.md |
| `COOKIE_LEASE_DIR`           | `/run/ytdiff-leases`      | Where per-run cookie copies live (a tmpfs in compose)                                                                                                                                                                              |
| `COOKIE_LEASE_TTL_MINUTES`   | `360`                     | Longest one yt-dlp run may hold cookies before it is stopped                                                                                                                                                                       |
| `PROXY_STRING_FILE`          | —                         | Path to file containing HTTP proxy URL                                                                                                                                                                                             |
| `PROXY_STRING`               | —                         | Direct proxy URL (fallback). Applied only to `x.com`, `iwara.tv` and YouTube; every other site connects directly.                                                                                                                  |
| `SLEEP`                      | `3`                       | Seconds to wait before starting jobs on boot                                                                                                                                                                                       |
| `CHUNK_SIZE_DEFAULT`         | `10`                      | Videos per processing chunk during listing                                                                                                                                                                                         |
| `MAX_DOWNLOADS`              | `1`                       | Max concurrent download processes                                                                                                                                                                                                  |
| `MAX_LISTINGS`               | `1`                       | Max concurrent listing processes                                                                                                                                                                                                   |
| `SAVE_SUBTITLES`             | `true`                    | Download subtitle files                                                                                                                                                                                                            |
| `SAVE_DESCRIPTION`           | `true`                    | Download description files                                                                                                                                                                                                         |
| `SAVE_COMMENTS`              | `true`                    | Download comments as JSON                                                                                                                                                                                                          |
| `SAVE_THUMBNAIL`             | `true`                    | Download thumbnail images                                                                                                                                                                                                          |
| `RESTRICT_FILENAMES`         | `true`                    | Use `yt-dlp --restrict-filenames`                                                                                                                                                                                                  |
| `MAX_FILENAME_LENGTH`        | —                         | Truncate filenames to this length                                                                                                                                                                                                  |
| `YTDLP_CONCURRENT_FRAGMENTS` | `4`                       | Pieces of one HLS or DASH video fetched at once; `1` turns it off                                                                                                                                                                  |

### YouTube API (Optional)

| Variable                | Default | Description                                              |
| :---------------------- | :------ | :------------------------------------------------------- |
| `YOUTUBE_API_KEY`       | —       | YouTube Data API v3 key (public/unlisted playlists only) |
| `YOUTUBE_CLIENT_ID`     | —       | OAuth2 client ID (all playlists including private)       |
| `YOUTUBE_CLIENT_SECRET` | —       | OAuth2 client secret                                     |
| `YOUTUBE_REFRESH_TOKEN` | —       | OAuth2 refresh token                                     |

> **Note:** OAuth2 takes priority over API key if both are set. See
> [YouTube Auth & Scraping](YOUTUBE_AUTH_AND_SCRAPING.md) for full details.

### Scheduling

| Variable                | Default        | Description                                                           |
| :---------------------- | :------------- | :-------------------------------------------------------------------- |
| `UPDATE_SCHEDULED`      | `*/30 * * * *` | Cron expression for playlist update checks                            |
| `PRUNE_INTERVAL`        | `*/30 * * * *` | Cron expression for orphan video pruning                              |
| `CLEANUP_INTERVAL`      | `*/10 * * * *` | Cron expression for stale process cleanup                             |
| `EXTRAS_RETRY_INTERVAL` | `7 * * * *`    | Cron expression for retrying rate-limited sidecars (hourly)           |
| `PROCESS_MAX_AGE`       | `300000`       | Time in ms without any output before cleanup kills a process          |
| `TITLE_PROBE_TIMEOUT`   | `60000`        | Deadline in ms for the yt-dlp probe that reads a new playlist's title |
| `TZ_PREFERRED`          | `Asia/Kolkata` | Timezone for cron job scheduling                                      |

### Authentication

| Variable             | Default | Description                                 |
| :------------------- | :------ | :------------------------------------------ |
| `SECRET_KEY_FILE`    | —       | Path to file containing the JWT signing key |
| `SECRET_KEY`         | —       | Direct JWT key (fallback)                   |
| `ALLOW_REGISTRATION` | `true`  | Allow new user sign-ups                     |
| `MAX_USERS`          | `15`    | Maximum number of allowed user accounts     |
| `CACHE_MAX_AGE`      | `3600`  | User/session cache TTL in seconds           |
| `CACHE_MAX_ITEMS`    | `100`   | Max entries in the in-memory cache          |

### Rate limiting

Throttling runs in two tiers.

The **admission** tier runs before authentication, so it can only key on the
client address and count requests. Its job is to stop an unauthenticated flood.

The **work** tier runs after the request body is parsed and the user is
verified, and charges in units of _queued work_ rather than requests — so one
`/list` call carrying 200 URLs is priced as 200 listings, not as one request.
This is the tier that matters, because `MAX_LISTINGS`/`MAX_DOWNLOADS` already
cap concurrency: the risk a request counter cannot see is unbounded queue depth.

Every budget is _units per period_. Set any `*_BURST` to `0` to disable that
tier. Defaults sit well above realistic interactive use and above what the E2E
suite generates, so normal sessions and test runs never see a `429`.

| Variable                             | Default | Description                                                           |
| :----------------------------------- | :------ | :-------------------------------------------------------------------- |
| `RATE_LIMIT_AUTH_BURST`              | `30`    | Admission budget for `/login` and `/register` (brute-force surface)   |
| `RATE_LIMIT_AUTH_REFILL`             | `30`    | Units restored per auth period                                        |
| `RATE_LIMIT_AUTH_PERIOD_SEC`         | `3600`  | Auth refill period in seconds                                         |
| `RATE_LIMIT_PUBLIC_BURST`            | `240`   | Admission budget for `/isregallowed`, called on every page load       |
| `RATE_LIMIT_PUBLIC_REFILL`           | `240`   | Units restored per public period                                      |
| `RATE_LIMIT_PUBLIC_PERIOD_SEC`       | `3600`  | Public refill period in seconds                                       |
| `RATE_LIMIT_ACTION_BURST`            | `600`   | Admission budget for `/list` and `/download`                          |
| `RATE_LIMIT_ACTION_REFILL`           | `600`   | Units restored per action period                                      |
| `RATE_LIMIT_ACTION_PERIOD_SEC`       | `3600`  | Action refill period in seconds                                       |
| `RATE_LIMIT_WORK_BURST`              | `3000`  | Per-user budget in units of queued work                               |
| `RATE_LIMIT_WORK_REFILL`             | `3000`  | Work units restored per period                                        |
| `RATE_LIMIT_WORK_PERIOD_SEC`         | `3600`  | Work refill period in seconds                                         |
| `RATE_LIMIT_WEIGHT_BASE`             | `1`     | Flat cost charged per request                                         |
| `RATE_LIMIT_WEIGHT_LIST_FULL`        | `10`    | Cost per URL for a `Full`/`Refresh` listing (walks a whole playlist)  |
| `RATE_LIMIT_WEIGHT_LIST_INCREMENTAL` | `2`     | Cost per URL for a `Start`/`End` listing (head or tail only)          |
| `RATE_LIMIT_WEIGHT_DOWNLOAD`         | `1`     | Cost per URL for a download (bounded per video, explicitly requested) |

At the defaults, a user can queue roughly 3000 downloads, or 300 full playlist
re-scans, per hour before being throttled. Budget refills smoothly rather than
resetting on a window edge, and a rejected request returns `429` with a
`Retry-After` header.

The work budget is keyed on the **authenticated user**, not the address, so a
reverse proxy collapsing every client onto one source IP does not make users
share a budget.

### Iwara (Optional)

| Variable          | Default | Description                                      |
| :---------------- | :------ | :----------------------------------------------- |
| `IWARA_CONF_FILE` | —       | Path to JSON file with `username` and `password` |
| `IWARA_CONF`      | —       | Direct JSON string (fallback)                    |
| `IWARA_USERNAME`  | —       | Iwara username (overrides JSON config)           |
| `IWARA_PASSWORD`  | —       | Iwara password (overrides JSON config)           |

---

## Database Backup & Restore

### Backups

The `pgbackups` container automatically takes **daily compressed backups**.
Backups are stored in the path configured by `DB_BACKUP_LOCATION` and retained
for 7 days.

### Restore

Use the included `restore_db.sh` script:

```bash
# Restore into the existing database
./restore_db.sh /path/to/backup.sql.gz

# Drop and recreate the database first, then restore
./restore_db.sh /path/to/backup.sql.gz --drop
```

---

## Further Reading

- [API Endpoints](API_ENDPOINTS.md) — All HTTP endpoints and WebSocket events
- [Database Schema](DATABASE_SCHEMA.md) — Table definitions and relationships
- [Listing & Updating](LISTING_AND_UPDATING.md) — How playlists are parsed and
  monitored
- [YouTube Auth & Scraping](YOUTUBE_AUTH_AND_SCRAPING.md) — YouTube Data API,
  cookie handling, and authentication modes
- [Download Behavior](DOWNLOAD_BEHAVIOR.md) — Concurrency control and download
  pipeline
- [Deletion Behavior](DELETION_BEHAVIOR.md) — Playlist/video deletion flows
- [Automated Jobs](AUTOMATED_JOBS.md) — Background cron job details
- [Search](SEARCH_SCOPED_AND_GLOBAL.md) — Search syntax for the UI

---

_Last updated at: 2026-10-17_
