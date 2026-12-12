# Handoff: yt-diff, Unlisted organised and small fixes

**The redesign is off (2026-11-15).** There is no Home screen, no Library tabs
and no new nav. The two-panel app stays. `README.md` has the scope and the table
of what the owner approved. **Build nothing that isn't in that table.** If a
task seems to need a change the table doesn't list, stop and ask.

**Every approved step is built and merged (2026-12-03).** What is left is
listed under "What remains" below: review gaps, follow-ups, and the owner's
deploy steps. The one open decision was settled on 2026-12-07.

## Where things stand (2026-12-03)

| Item                   | State                                                                    |
| :--------------------- | :----------------------------------------------------------------------- |
| 01 Player fixes        | Merged (yt-diff-react#129)                                               |
| 05 Unlisted filing     | Merged (#140)                                                            |
| 05c Filing follow-ups  | Merged (#145), without the kind override                                 |
| 05d Filing adjustments | Merged (#147, types yt-diff-react#141)                                   |
| 07 Download queue      | Backend merged (#148, types yt-diff-react#142), drawer yt-diff-react#147 |
| 05b Unlisted panel     | Merged (yt-diff-react#143)                                               |
| 02 Small fixes         | Merged (yt-diff-react#145)                                               |
| Plans 03, 04, 06       | Dropped or not planned. Nothing of theirs was built                      |
| Quieter bot            | Merged (#149). Only uploaded files and the lost-messages notice buzz     |
| Headless MCP           | Merged (yt-diff-mcp#1)                                                   |
| Integration tests      | Merged (yt-diff-tests#5): Suite 17, live MCP suite, TC-14.7 fix          |
| Filing job             | Off everywhere. Run only against the seed database                       |
| Frontend `material`    | `7100886`, which `master` points at (#151)                               |
| `validation` submodule | `59df559`, the merge of yt-diff-tests#5 (#150)                           |
| CI                     | Works again. yt-diff-react runs on Node 22 (#144), as jsdom 31 needs     |
| Deployed to the Pi     | None of the above. The owner deploys                                     |

Test counts on the merged PRs: backend unit 600 (#147), 617 (#148) and 594
(#149) on their own branches, against a 592 baseline, so master should be about
627. `test:db` 55. Frontend 452 (yt-diff-react#147). E2E 103, live MCP 5, MCP
unit 32. Re-run on master to confirm before using them as a baseline.

Known and left alone: a video in a codec the browser can't decode, with playable
audio, shows a black screen and no message. The jsdom 31 and vite updates that
were failing are merged (yt-diff-react#148 and the Dependabot PRs).

## What was built, in order

| Step | Plan                                            | Repo     | Branch                     | PR                                 |
| :--- | :---------------------------------------------- | :------- | :------------------------- | :--------------------------------- |
| 1    | [05d](./05d-filing-adjustments.md) Tasks 1 to 5 | backend  | `fix/filing-adjustments`   | #147, types yt-diff-react#141      |
| 2    | [07](./07-download-queue.md) Tasks 1 to 5       | backend  | `feat/download-queue`      | #148, types yt-diff-react#142      |
| 3    | [05b](./05b-library-views.md)                   | frontend | `feat/unlisted-left-panel` | yt-diff-react#143                  |
| 4    | [02](./02-safe-cards-and-nav.md)                | frontend | `fix/approved-small-fixes` | yt-diff-react#145                  |
| 5    | [07](./07-download-queue.md) Task 6             | frontend | `feat/download-drawer`     | yt-diff-react#147                  |

Outside the plans, from the same request: #149 (quieter bot), yt-diff-mcp#1
(headless MCP), yt-diff-tests#5 (integration tests), and the pointer bumps #150
and #151.

## What remains

### Decided: a `/list` that changes the monitoring mode mid-listing

The owner decided on 2026-12-07. A listing that is already running finishes
with the mode it arrived with. A `/list` for the same playlist with a different
mode waits for it and then runs as a second listing, which applies the new mode.
A repeat with the same mode is skipped (it joins the running listing). Before
this, a different mode started straight away beside the running listing, and a
same-mode repeat joined it. Built in the PR that adds `createSequencer`
(`src/handlers/pipeline/singleflight.ts`), used by `listOnce` in `listing.ts`.

### Review gaps

Codex hit its usage limit on 2026-12-03, so these were never reviewed by it.
Ask it again (`@codex review`) once the limit resets. Anything it finds after a
merge goes into a GitHub issue.

- yt-diff-react#147 (download drawer): not reviewed at all.
- yt-diff-react#143: the last fixes (`e3e3d10`, `16c09df`).
- yt-diff-react#145: the last fixes (`d63901b`).

Codex **did** review the last commit of #148 (`585cd7c`), but its two findings
landed a minute after the merge and have no fix yet. They are filed as #152.
Both are P2 races in the download queue:

- **Restored downloads aren't deduplicated against newly paused URLs.** A
  download accepted during a slow restore and paused before `load()` resolves
  ends up next to its restored copy as two paused jobs for one URL. Cancelling
  one can delete the other's partial file. Fix: skip saved downloads whose URL
  is already in `pausedJobs` (`src/handlers/pipeline/index.ts`).
- **Expiry doesn't hold its own URL reservation.** A Cancel during expiry's
  file cleanup can finish and release the reservation while expiry's delete is
  still pending, so a new download of that video can start and lose its partial
  file. Fix: expiry holds a reservation until its cleanup ends, or Cancel
  refuses an expiring job (`src/handlers/pipeline/job-control.ts`).

### Small follow-ups, not approved

- A link-only bot result (too big to upload) arrives as an edit and so doesn't
  buzz. Pass `{ notify: true }` there if the owner wants it to (#149).
- Two Codex findings on #140 (channel identity after Monitor channel, and
  listing budgets on `/channels/monitor`). Check whether #145 or #147 covered
  them before picking them up.

### Owner, on the Pi

Nothing is deployed. The full upgrade, with backups, order and rollback, is in
[`docs/PI5_MIGRATION.md`](../../PI5_MIGRATION.md). The steps per plan are in
"After each step merges" below.
After the deploy, any downloads that were queued or running come back
**paused** in the drawer.

## How to run a step

One Sonnet session or subagent per step. Paste this, changing the plan:

```
Implement docs/plans/watch-first/05d-filing-adjustments.md, Tasks 1 to 5.
Read docs/plans/watch-first/HANDOFF.md and README.md first, then that plan, and
nothing else from docs/plans. Use superpowers:executing-plans inline. Stop and
ask if a task needs a decision the plan doesn't make, or a change to how the
app looks that README.md doesn't list as approved. Don't merge anything, and
don't run the filing job against anything but the seed database.
```

**Finishing a step:** every check exits 0, a PR is open with Summary, Evidence
and Merge Danger sections, and the Progress table below is updated in that
branch.

## Rules that hold for every step

- **Never connect to the Pi or production, and never deploy.** Tests and the app
  run against the seed database and a local Redis only.
- **Don't read `.env` or `secrets/`.** The owner has filled them in.
- **Don't enable the filing job.** `filing:run` and `filing:undo` are for the
  seed database.
- **Judge a check by its exit status,** not by reading its output.
- **Don't run `npm run build` as written.** It writes into the deployed folder.
  Use
  `npx vite build --base=/ytdiff/ --outDir=<a scratch folder> --emptyOutDir`.
- **Browser checks** use 1440×900, 800×1280 and 390×844.

## Seeing it run locally

There's no script for this in the repo. What worked:

1. `seed/load.sh` for Postgres on `127.0.0.1:55432`, and a Redis container on a
   spare port.
2. Build the frontend into a scratch folder with the command above, and run the
   backend from a folder that has that build as `dist/`.
3. Start it with
   `deno run --allow-all --config <repo>/deno.json
   <repo>/index.ts`, with
   `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `REDIS_HOST`,
   `REDIS_PORT`, `SECRET_KEY`, `PORT`, `HOSTNAME` and `SAVE_PATH` set, and
   `UPDATE_SCHEDULED`, `EXTRAS_RETRY_INTERVAL` and `PRUNE_INTERVAL` set to a
   date that never comes, such as `0 0 29 2 *`. The seed's credentials are in
   `seed/README.md`.
4. The seed has rows but no files. To play something, make short test clips with
   ffmpeg and hard-link one to each saved row's `fileName`.
5. The groups in Unlisted mode are empty until a sweep has run on the seed:
   `deno task facets:backfill`, then `deno task filing:run` with `--apply`.

## Things already proven, so don't re-derive them

- **yt-dlp format choice stays.** A compatibility `-S` produced a larger MKV
  than the default on a 4K test. `--merge-output-format mp4/webm/mkv` doesn't
  prevent MKV either.
- **`--remux-video "mkv>mp4"` works, but `post_process` prints the old `.mkv`
  name.** Use `after_move`, as plan 03 Task 1 says, or rows will point at files
  that don't exist.
- **Media is a native Deno stream with working range requests,** not Node. Leave
  serving alone apart from plan 03's parsing fix.
- **The playback retry loop is reproduced.** 25 code 4 errors made 25 more
  `/getfile` requests. An expired URL can also surface as code 4, so one retry
  has to stay.
- **The tap trap is real.** Touch fires `mousemove` before `click`, so
  `showControls` is already true by the time `onClick` reads it. See plan 01
  Task 4.

## Traps

- **The generated-types test.** `tests/api_codegen.test.ts` compares
  `frontend/src/api/generated/apiTypes.js`, at the commit the root repo points
  to, with what `deno task gen:api` produces. A backend branch that changes the
  API fails it until the frontend has the new file and the branch's `frontend`
  pointer is bumped to that commit. Merge the types PR, then bump.
- **A fresh worktree has an empty `frontend/`.** Run
  `git submodule update --init` or that test can't run.
- **GitNexus's bundled runner fails** on a storage version mismatch. Use
  `npx --yes gitnexus@latest impact "<symbol>" --direction upstream --repo
  yt-diff`
  and `... detect-changes --scope all --repo yt-diff`. The repo name, not `.`.
- **`lockedKept` in undo stays.** It keeps a video you took out of a playlist
  from being filed again. It has nothing to do with the kind override that was
  removed.
- **The missing-file screen matches the server's exact words,** "File could not
  be found" with a 400 (`src/handlers/files.ts`). Reword that and the player
  falls back to plain error text.
- **GitNexus understates this code.** It rates `VideoPlayer` LOW with one
  caller, while 19 props depend on `SubList`. It can't see hooks or `lazy()`
  imports. `partial: true`, `UNKNOWN` or "not found" means confirm with `grep`,
  as `CLAUDE.md` requires. The index goes stale quickly, so refresh at the start
  of a session.
- **Sync errors are silent.** `initializeDatabase` catches and logs them, and a
  failure also skips creating the `None` playlist. Check the log after any model
  change.
- **`frontend/` is a submodule on `material`.** Commit there, PR there, and bump
  the pointer in the root repo afterwards. `git status` in the root won't show
  frontend file changes.
- **`deno task gen:api` writes into `frontend/`.** That file goes on the
  frontend branch.
- **The full frontend suite takes about 3 minutes.** Run single files during a
  task.
- **`unique: true` adds a constraint on every boot.** `user_accounts` has 228 of
  them from `sync({ alter: true })`. Use `primaryKey` or a named index on new
  tables. The existing ones aren't planned work.
- **This repository is public.** Don't commit anything from production without
  pseudonymizing it, and don't name sites other than YouTube in new documents.
  See `seed/README.md`.
- **Only the filing job writes negative positions.** Any code doing arithmetic
  on `positionInPlaylist` has to allow for them. Plan 05 lists the known places.
- **`view` means an Unlisted group, and only that:** `inbox`, `bot`, `clips`,
  `archive` and `all`, in the route and in requests.
- **`approximateSize` can't be trusted.** It totals 8.7 GB for a 361.5 GB
  library.
- **`raw_metadata` holds `cookies` in 230 rows,** and backups copy them. It
  isn't planned work, so tell the owner if you're near that code.
- **Line numbers are from `0040ad3` / `a401984`** and drift as plans merge.
  Search for the symbol if a range looks wrong.
- **`tests/auth_token.test.ts` pins the code default at `24h`.** The 30-day
  setting is in `envs/base.env` on purpose, and the code default stays.
- **A new environment variable needs a line in `docker-compose.yml`.** Compose
  lists the service's environment one by one and has no `env_file`, so a value
  only in `envs/*.env` never reaches the container. `TOKEN_EXPIRY` went
  unnoticed this way. Check with
  `docker compose --env-file <rendered env> config | grep <NAME>`.

- **Login is rate limited to 30 an hour per IP.** Running the e2e suite and
  then the live MCP suite back to back drains it and gives 429s. On a local test
  Valkey only, clear `rl:auth:127.0.0.1` between runs. Suite 14 needs
  `MOCK_TUBE_DIR` pointing at mock-tube's `public` folder outside compose.
- **Stacked PRs.** GitHub groups PRs based on each other into a stack. A stacked
  PR can't be merged alone or retargeted until it is unstacked, which needs the
  owner's OK. Prefer branching each frontend step from `material` after the one
  before merges.
- **When deno.land is blocked,** copy `deno.json` to `deno.local.json` with
  `"std/": ...` replaced by `"std/assert/mod.ts": "jsr:@std/assert@1"`, run the
  tests with `--config deno.local.json`, then delete it and
  `git checkout deno.lock`. Don't commit either.

## After each step merges (owner, on the Pi)

| Plan | Run                                                                       |
| :--- | :------------------------------------------------------------------------ |
| 05   | `facets:backfill`, if not run yet                                         |
| 05d  | `filing:run` as a dry run. Read it. Then `--apply`, then `FILING_ENABLED` |
| 07   | Nothing. Queued and paused jobs come back paused after the restart        |

Wait for 05d before the first real sweep: before it, the job makes channels at 3
videos. Use the same method you use for `chapters:backfill` in the container.

## Progress

| Plan                           | Branch(es)                 | PR                             | State  |
| :----------------------------- | :------------------------- | :----------------------------- | :----- |
| 01 Playback fixes              | `fix/playback-failures`    | yt-diff-react#129              | Merged |
| 05 Unlisted filing             | `feat/unlisted-filing`     | #140, types: yt-diff-react#128 | Merged |
| 05c Filing follow-ups          | `fix/filing-follow-ups`    | #145, types: yt-diff-react#135 | Merged |
| 05d Filing adjustments         | `fix/filing-adjustments`   | #147, types: yt-diff-react#141 | Merged |
| 07 Download queue, backend     | `feat/download-queue`      | #148, types: yt-diff-react#142 | Merged |
| 05b Unlisted in the left panel | `feat/unlisted-left-panel` | yt-diff-react#143              | Merged |
| 02 Approved small fixes        | `fix/approved-small-fixes` | yt-diff-react#145              | Merged |
| 07 Download queue, drawer      | `feat/download-drawer`     | yt-diff-react#147              | Merged |

The filing job hasn't been run or enabled anywhere but the seed database.

## Not in scope

Listed under "Deliberately left out" in `README.md`. Don't add them, and don't
add owner-based restrictions or a custom mini-player.
