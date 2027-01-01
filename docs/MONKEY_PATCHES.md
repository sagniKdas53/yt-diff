# Monkey Patches

This document tracks all active workarounds where upstream code is patched at
build-time or runtime to fix bugs that have not yet been resolved in the
upstream project.

Each entry documents: what is broken, how it is patched, where the patch lives
in this codebase, and what condition allows the patch to be safely removed.

---

## Patch 1 — `curl_cffi` Segfault on `Curl.reset`

| Field                 | Detail                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Upstream project**  | [curl_cffi](https://github.com/yifeikong/curl_cffi)                                                                                                           |
| **Symptom**           | `yt-dlp` process crashes with `SIGABRT` / `double free or corruption` when `--impersonate` is used on sites with frequent connection resets (e.g. `iwara.tv`) |
| **Root cause**        | `Curl.reset` invokes a C-level method on a Curl object that may have already been freed during rapid re-initialization cycles                                 |
| **Patch type**        | Runtime — injected Python one-liner via `python3 -c`                                                                                                          |
| **Patch location**    | `src/handlers/pipeline/ytdlp-command.ts` — `YT_DLP_PATCHED_CMD`, used on every `spawn` call                                                                   |
| **Upstream tracking** | No open issue or PR as of the time of writing; monitor `curl_cffi` releases                                                                                   |
| **Removal condition** | `curl_cffi` fixes the `Curl.reset` safety; revert all `spawn("python3", ["-c", YT_DLP_PATCHED_CMD, ...])` calls back to `spawn("yt-dlp", [...])`              |

### What the patch does

```python
import curl_cffi.curl
curl_cffi.curl.Curl.reset = lambda self: None
import sys, yt_dlp
sys.exit(yt_dlp.main())
```

### Implementation

In `index.ts`, instead of spawning `yt-dlp` directly:

```typescript
const YT_DLP_PATCHED_CMD =
  "import curl_cffi.curl; curl_cffi.curl.Curl.reset = lambda self: None; " +
  "import sys, yt_dlp; sys.exit(yt_dlp.main())";

const proc = spawn("python3", ["-c", YT_DLP_PATCHED_CMD, ...args]);
```

Full analysis:
[`curl_cffi_segfault_analysis.md`](./curl_cffi_segfault_analysis.md)

---

## Patch 2 — Damaged video after resuming a fragmented download

| Field                 | Detail                                                                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Upstream project**  | [yt-dlp](https://github.com/yt-dlp/yt-dlp)                                                                                                                                                                                                                                                 |
| **Symptom**           | An HLS or DASH download that was paused, cancelled by a restart or killed resumes with repeated or missing fragments, and reports no error                                                                                                                                                 |
| **Root cause**        | The fragment is appended to the `.part` first and the `.ytdl` progress file is rewritten after, in place. With `--concurrent-fragments` the number written can also be ahead of what was appended. A `.ytdl` cut short says "Restarting from the beginning" but appends to the old `.part` |
| **Patch type**        | Runtime — replaces `FragmentFD._write_ytdl_file` and `_read_ytdl_file`                                                                                                                                                                                                                     |
| **Patch location**    | `src/handlers/pipeline/ytdlp-command.ts` — `FRAGMENT_RESUME_PATCH`                                                                                                                                                                                                                         |
| **Upstream tracking** | Not reported yet                                                                                                                                                                                                                                                                           |
| **Removal condition** | `python3 scripts/check_fragment_resume.py 4 10 400 kill unpatched` passes                                                                                                                                                                                                                  |

The patch replaces the `.ytdl` in one step, takes the number from the fragment
just appended and records the size of the `.part`. A resume cuts the `.part`
back to that size. Partial downloads from before the patch resume as they did.

These are private yt-dlp functions. If they are ever renamed the patch turns
itself off, so check after a yt-dlp upgrade. The script serves a fake video,
stops yt-dlp at random moments and compares the resumed file byte for byte:

```bash
python3 scripts/check_fragment_resume.py 4 10 400 kill
```

---

_Last updated at: 2027-01-01_
