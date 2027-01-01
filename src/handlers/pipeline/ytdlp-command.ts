/**
 * The Python this app runs in place of the `yt-dlp` command.
 *
 * yt-dlp is started through `python3 -c` so two upstream bugs can be patched
 * first. Both are described, with when to remove them, in
 * `docs/MONKEY_PATCHES.md`.
 */

/**
 * Makes an interrupted fragmented download (HLS, DASH) safe to resume.
 *
 * yt-dlp appends each fragment to the `.part` and then rewrites the `.ytdl`
 * file that says how many are in. Stopped between the two, or with the
 * `.ytdl` half written, a resume repeats fragments. With
 * `--concurrent-fragments` the recorded number can also run ahead of what was
 * appended, and a resume then skips fragments. The result is a damaged video
 * and no error.
 *
 * So the `.ytdl` is replaced in one step, takes its number from the fragment
 * just appended, and records the size the `.part` had. A resume cuts the
 * `.part` back to that size. The temporary name starts with `.part-Frag` so a
 * cancel deletes it with the other partial files.
 */
const FRAGMENT_RESUME_PATCH = String.raw`
import json, os, re
from yt_dlp.downloader.fragment import FragmentFD

def _write(self, ctx):
    part = ctx['tmpfilename']
    found = re.search(r'-Frag(\d+)$', ctx.get('fragment_filename_sanitized') or '')
    index = int(found[1]) if found else ctx['fragment_index']
    state = {'current_fragment': {'index': index}, 'part_bytes': os.path.getsize(part) if index else 0}
    for key in ('extra_state', 'fragment_count'):
        if ctx.get(key) is not None:
            state[key] = ctx[key]
    with open(part + '-Frag0.ytdl', 'w', encoding='utf-8') as stream:
        stream.write(json.dumps({'downloader': state}))
    os.replace(part + '-Frag0.ytdl', self.ytdl_filename(ctx['filename']))

_read_original = getattr(FragmentFD, '_read_ytdl_file', None)
def _read(self, ctx):
    _read_original(self, ctx)
    part = ctx['tmpfilename']
    if not os.path.exists(part):
        return
    saved = 0
    if ctx['fragment_index'] and not ctx.get('ytdl_corrupt'):
        with open(self.ytdl_filename(ctx['filename']), encoding='utf-8') as stream:
            saved = json.load(stream)['downloader'].get('part_bytes')
        if saved is None:
            return
        if os.path.getsize(part) < saved:
            ctx['ytdl_corrupt'], saved = True, 0
    os.truncate(part, saved)

if _read_original and hasattr(FragmentFD, '_write_ytdl_file'):
    FragmentFD._write_ytdl_file, FragmentFD._read_ytdl_file = _write, _read
`;

export const YT_DLP_PATCHED_CMD = `
import sys
import curl_cffi.curl
curl_cffi.curl.Curl.reset = lambda self: None
${FRAGMENT_RESUME_PATCH}
import yt_dlp
sys.exit(yt_dlp.main())
`;

/**
 * The `--extractor-args` value for every YouTube run.
 *
 * YouTube answers the default clients with "confirm you're not a bot" when the
 * request comes from the VPN. The embedded player's client still gets through,
 * without an account or cookies, so its formats are there when the default
 * ones are refused.
 *
 * All YouTube arguments belong in this one value: yt-dlp keeps only the last
 * `--extractor-args` it is given for a site. Comments are capped because
 * paging through every thread is what brings on the 429s.
 */
export function youtubeExtractorArgs(saveComments: boolean): string {
  return "youtube:player_client=default,web_embedded" +
    (saveComments ? ";max_comments=100" : "");
}
