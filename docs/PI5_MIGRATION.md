# Upgrading the Pi 5 to current master

This guide takes the Pi 5 deployment from whatever image it runs now to current
`master`. It covers everything merged in the watch-first work: Unlisted filing
(#140, #145, #147), the download queue (#148, #155), the quieter bot (#149),
`/list` mode sequencing (#156) and channel identity (#157), plus the frontend
that ships inside the same image (Unlisted panel, small fixes, download drawer),
and the X cookie leases (#164 to #166).

Run every command on the Pi, from the compose folder (the one that holds
`docker-compose.yml`, `envs/` and `secrets/`). Nothing here needs a laptop.

## What changes

| Area           | Change                                                                                                                                                                                                                                                                         | Do you act?                                           |
| :------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------- |
| Image          | `ghcr.io/sagnikdas53/yt-diff:latest`, arm64. The frontend is built into it                                                                                                                                                                                                     | Pull it                                               |
| Database       | New columns and one new table, added by `sequelize.sync({ alter: true })` at boot. No migration to run                                                                                                                                                                         | Back up first                                         |
|                | `video_metadata`: `site`, `siteName`, `channelKey`, `channelName`, `channelUrl`, `channelHandle`, `uploadDate`, `durationSeconds`                                                                                                                                              |                                                       |
|                | `playlist_metadata`: `kind`, `origin`, `kindSetByFiling`, `channelKey`. `channelKey` is backfilled at every boot (`backfillPlaylistChannelKeys`)                                                                                                                               |                                                       |
|                | New table `video_filing`                                                                                                                                                                                                                                                       |                                                       |
| Old rows       | The facet columns are empty for rows indexed before #140. `facets:backfill` fills them from stored metadata, with no network calls                                                                                                                                             | Run it once (step 7)                                  |
| Download queue | Queued and paused downloads are saved in Valkey under `ytdiff:download-jobs`. After a restart they come back **paused** in the drawer. Valkey has no volume, so recreating the `valkey` container loses that list                                                              | Recreate only `yt-diff`                               |
| Filing job     | New nightly job, off unless `FILING_ENABLED=true`. It needs the backfill first, or it skips those rows                                                                                                                                                                         | Turn on last (step 9)                                 |
| Compose / env  | New passthroughs: `FILING_ENABLED`, `FILING_INTERVAL`, `TOKEN_EXPIRY` (`30d` in `base.env`), `TITLE_PROBE_TIMEOUT`, the `BOT_*` set. Secrets `http_proxy_password` and `bot_token` must exist as files or compose refuses to start                                             | Pull the repo, check secrets, `make pi5`              |
| X cookies      | The read-write cookie bind mount is gone. `HOST_COOKIES_FILE` is now mounted read-only as the `x_cookies` secret and only seeds a copy in the new `ytdiff-creds` volume. yt-dlp gets a throwaway copy per run in a tmpfs, so a logged-out run can no longer overwrite the file | Point `HOST_COOKIES_FILE` at the cookie file (step 3) |

Nothing in this upgrade moves, renames or deletes a media file, a video row or a
playlist.

## 0. Find out what the Pi runs now

`latest` moves on every merge to `master`, and the services carry Watchtower
labels. If Watchtower runs on the Pi, the image may already be newer than you
think, and it can pull again in the middle of this guide.

```bash
docker inspect yt-diff --format '{{.Config.Image}} {{.Image}} {{.Created}}'
docker image inspect "$(docker inspect yt-diff --format '{{.Image}}')" \
  --format '{{.Created}} {{index .RepoDigests 0}}'
docker ps --format '{{.Names}}' | grep -i watchtower
```

The image carries no OCI `revision` label, so note its build time and digest
instead. Match the build time against the **Build and Push Docker Image** runs
on `master` to find the commit. The image itself is your rollback point, and
step 2 tags it so it survives.

## 1. Check that the image you'll pull is built

In GitHub Actions, the latest **Build and Push Docker Image** run on `master`
must be green. A docs-only merge doesn't build, so the newest image can be a
commit or two behind the newest merge, which is fine.

## 2. Back up

Stop Watchtower for the duration, if it runs:

```bash
docker stop watchtower   # use the name step 0 printed
```

Dump the database. The app's database is `vidlist`, the user is `DB_USERNAME`
from `envs/base.env` (`ytdiff`):

```bash
mkdir -p ~/yt-diff-migration
set -o pipefail   # otherwise a failed pg_dump still leaves a "good" gzip
docker exec yt-db pg_dump -U ytdiff -d vidlist \
  | gzip > ~/yt-diff-migration/vidlist-pre-migration.sql.gz
gzip -t ~/yt-diff-migration/vidlist-pre-migration.sql.gz && echo gzip OK
ls -lh ~/yt-diff-migration/
zcat ~/yt-diff-migration/vidlist-pre-migration.sql.gz | tail -n 6   # shows "PostgreSQL database dump complete"
```

On Postgres 16.10 and later the dump's last line is `\unrestrict <key>`, so
"dump complete" sits a few lines above the end. That is normal.

`pgbackups` also keeps daily dumps under `DB_BACKUP_LOCATION`, but take this one
so the backup is from right before the upgrade.

Keep the image you run now, because `sha-` tags in GHCR are pruned after 7 days:

```bash
docker tag "$(docker inspect yt-diff --format '{{.Image}}')" yt-diff:pre-migration
```

Finish or cancel any download you care about, or note what's in the queue. On an
image older than #148, queued downloads live only in memory and are lost on any
restart.

## 3. Update the compose folder

```bash
git status            # stash or note any local edits first
git pull origin master
git submodule update --init   # not needed to run the image, keeps the checkout tidy
```

Check that every secret file the compose file names exists. A missing one stops
the whole stack from starting:

```bash
grep -E '^\s+file: secrets/' docker-compose.yml | awk '{print $2}' \
  | while read -r f; do [ -f "$f" ] || echo "MISSING $f"; done
```

If `secrets/http_proxy_password.txt` is missing, put the gluetun HTTP proxy
password in it (the one that used to be in `envs/base.env`). It must match the
password inside `secrets/proxy_string.txt`. If `secrets/bot_token.txt` is
missing and you don't run the bot, see `docs/BOT.md` for the three lines to
comment out together.

Point `HOST_COOKIES_FILE` in `envs/pi5.env` at the X cookie file to use, in
Netscape format, owned by the Pi user (uid 1000) with mode `600`. The file is
only read. At startup yt-diff compares it with the copy of the seed it last
applied, and when they differ it replaces the cookies in the `ytdiff-creds`
volume and logs "Cookie source replaced from its seed". To change accounts
later, overwrite this file and recreate `yt-diff`.

Regenerate `.env` and validate it:

```bash
make pi5
```

This writes `.env` from `envs/base.env` + `envs/pi5.env` and runs
`docker compose config`. It fails loudly on a missing variable or secret.

## 4. Pull and recreate yt-diff only

```bash
docker compose pull yt-diff
docker compose up -d --no-deps yt-diff
```

If the pull fails with `denied`, Docker is sending an old GitHub Container
Registry login from `~/.docker/config.json`. The image is public, so
`docker logout ghcr.io` and pull again. A warning that the service "must be
built from source" also shows up here, because the compose file has a `build:`
section. It is harmless.

`--no-deps` matters: without it, compose may also recreate `valkey` if its
definition changed, and the saved download queue lives only in Valkey's memory.
`yt-db` keeps its data in `DB_LOCATION` either way.

The first boot runs `sync({ alter: true })` on the new columns and the
`channelKey` backfill. On a large library this takes longer than usual; the
healthcheck allows 30 s of start period and then retries every 5 minutes, so
autoheal won't restart it during a slow first boot.

## 5. Verify

```bash
docker compose logs --since 10m yt-diff | grep -Ei 'tables exist|channel key|Restored the saved|Started .* job|seed|error'
curl -fsS http://127.0.0.1:8888/ytdiff/ping && echo OK
docker exec yt-db psql -U ytdiff -d vidlist -c '\d video_filing' -c \
  "select count(*) filter (where site is null) as without_facets, count(*) from video_metadata;"
```

You should see "tables exist or are created successfully", "Restored the saved
download queue as paused" (with `restored=0` when nothing was queued), and a
`video_filing` table. The `channelKey` backfill logs nothing when it works, so
`channel key` only matches if you see "Failed to backfill playlist channel
keys", which you shouldn't.

In the browser, hard-reload the page (the frontend is new), then check:

- The download drawer opens and shows any restored jobs as paused. Resume one.
- The UNLISTED entry swaps the left panel. Its groups stay empty until step 8.
- A `/list` on a playlist, and a download, both still work end to end.
- If the bot is on, send it a link and check it answers.

If any of these fail, stop here and go to [Rollback](#rollback).

## 6. Bring the rest of the stack up to date (optional)

The compose file may have changed for other services too (loopback-bound ports,
pgbackups, gluetun's password secret). Apply it when the queue is empty or you
don't mind it being forgotten, since this can recreate `valkey`:

```bash
docker compose up -d
```

## 7. Fill the facet columns

The scripts aren't in the image, so copy them in and run them with the
container's own environment, which already has the database settings and
password. The copy goes away the next time the container is recreated.

```bash
docker cp scripts yt-diff:/app/scripts
docker exec -w /app yt-diff deno task facets:backfill
```

It only touches rows whose `site` is null, makes no network calls and is safe to
run again. Re-run the count query from step 5: `without_facets` should now be 0
or close to it.

The backfill's `withoutDuration` count stays high on an older library, because
metadata stored before #140 often has no duration. Those videos can't go to
Clips, so step 8 puts them in Archive. That is expected. In the laptop
rehearsal, only 88 of 1,879 rows got a duration, and the dry run sent 73 to
Clips and 40 to Archive.

## 8. File Unlisted videos, by hand first

Dry run, and read the summary:

```bash
docker exec -w /app yt-diff deno task filing:run
```

Check the numbers before applying: `toChannel` and `newChannels` (a channel
needs 5 videos), `toClips` (known length under 2 minutes), `toArchive`, and
`withoutFacets`, which should be 0 after step 7. `failedGroups` should be 0.

Then apply it:

```bash
docker exec -w /app yt-diff deno task filing:run --apply
```

Look at the UNLISTED panel. If the result is wrong, undo is exact: it removes
only what the job added and never deletes a file, a video row or a `None`
mapping.

```bash
docker exec -w /app yt-diff deno task filing:undo           # dry run
docker exec -w /app yt-diff deno task filing:undo --apply
```

## 9. Turn the nightly filing job on

Only after steps 7 and 8 look right. Add to `envs/pi5.env`:

```
FILING_ENABLED=true
# FILING_INTERVAL defaults to 0 3 * * *, between the 02:00 prune and 04:00 update
```

Then:

```bash
make pi5
docker compose up -d --no-deps yt-diff
docker compose logs --since 5m yt-diff | grep -i 'Started .*filing'
```

## 10. Clean up

```bash
docker start watchtower   # if you stopped it in step 2
```

Keep `~/yt-diff-migration/` and the `yt-diff:pre-migration` image for a week or
so, then delete them (`docker image rm yt-diff:pre-migration`).

## Rollback

**Before step 8:** go back to the old image, the old compose file **and** the
dump. Images from before #164 expect the read-write cookie bind mount, so check
out the compose folder's previous commit
(`git checkout <old head> --
docker-compose.yml envs/`) rather than only pinning
the image. Don't just start the old image on the new database:
`sync({ alter: true })` drops columns the old models don't know, so the facet
and `channelKey` columns would be dropped, and anything written to them since
the upgrade with them.

```bash
docker compose stop yt-diff pgbackups pgadmin   # dropdb fails while anything is connected
# point the service at the old image for now
sed -i 's#image: ghcr.io/sagnikdas53/yt-diff:latest#image: yt-diff:pre-migration#' docker-compose.yml
[ -f .localenv ] || touch .localenv           # restore_db.sh passes it to compose
./scripts/restore_db.sh ~/yt-diff-migration/vidlist-pre-migration.sql.gz --drop
docker compose up -d --no-deps yt-diff
docker compose start pgbackups pgadmin
```

Leave Watchtower stopped while the image is pinned, then
`git checkout
docker-compose.yml` once you're ready to try again.

**After step 8:** if only the filing result is wrong, set `FILING_ENABLED=false`
in `envs/pi5.env` and undo the filing. That needs no image change and loses
nothing. Recreating the container in step 9 removed the copied scripts, so copy
them in again first:

```bash
make pi5
docker compose up -d --no-deps yt-diff
docker cp scripts yt-diff:/app/scripts
docker exec -w /app yt-diff deno task filing:undo           # dry run
docker exec -w /app yt-diff deno task filing:undo --apply
```

Downloads queued after the upgrade are not in the dump. They are only in Valkey,
and an older image ignores them.

## Run log: 2026-12-13

The upgrade on the Pi, following this guide. All times are IST.

- **Before:** the image was from 2026-12-10, already pulled by Watchtower, so
  the schema change and `video_filing` were in place. The compose checkout was
  still at #138 plus one local commit (the pgAdmin loopback bind), which merged
  cleanly with `master`. Rows: 48,243 videos, 260 playlists, 49,748 mappings,
  978 bot submissions. 47,892 videos had no facets. The download queue was
  empty.
- **Backup:** a 16 MB dump. `gzip -t` passed and the dump ends with "dump
  complete". It was copied off the Pi with a matching sha256 and test-restored
  into a throwaway `postgres:16-alpine`, where every table's row count matched
  the Pi. The old image is tagged `yt-diff:pre-migration`, and the old compose
  files and env are kept in `~/yt-diff-migration/config/`.
- **Media:** 9,069 files (370 GiB) were listed into a manifest. All 2,941 rows
  marked downloaded have their file on disk. 20 random media files all passed
  `ffprobe`. These checks were run again after the upgrade with the same result.
- **Upgrade:** Watchtower was stopped, `master` was merged, `make pi5` was run,
  and the `latest` image was pulled (built 2026-12-13 12:20 UTC). Then
  `up -d --no-deps yt-diff`. The container was healthy and `/ping` answered.
  Logs showed "Cookie source replaced from its seed" and "Restored the saved
  download queue as paused" (`restored=0`). Row counts were unchanged.
- **X cookie and VPN:** `HOST_COOKIES_FILE` now points at
  `secrets/x_cookies.txt` (the new account). gluetun is healthy and exits in
  Japan. A `--simulate` extraction of an X post through the proxy, with a copy
  of the leased cookie, succeeded.
- **Backfill:** 47,892 rows in about 4.5 minutes, leaving 0 without facets.
  28,839 rows got a channel, but only 1,364 got a duration.
- **Filing dry run:** 3,740 Unlisted videos considered. 535 go to playlists and
  251 to channels (26 new), 1,029 to Clips and 1,925 to Archive. 0 failed groups
  and 0 rows without facets.
- **Filing applied:** the counts matched the dry run, and `video_filing` now
  holds 3,740 rows. The 26 new channel groups brought playlists from 260 to 286,
  and playlist mappings went from 49,748 to 50,103. The video count stayed at
  48,243, and all 2,941 downloaded files are still on disk.
- **Nightly filing:** `FILING_ENABLED=true` is in `envs/pi5.env`, and yt-diff
  was recreated with `--no-deps`. It logged "Started filing job" for
  `0 3 * * *`.
- **Old cookie removed:** `secrets/cookie_secret.txt` and its backup copy were
  deleted from the Pi. Nothing on the Pi referenced them after the switch.
  `envs/pi5.env` in this repo now carries both changes, so the Pi's checkout is
  clean after it pulls `master`.
