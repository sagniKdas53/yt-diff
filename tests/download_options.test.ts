import { assertEquals } from "std/assert/mod.ts";
import { downloadOptions } from "../src/handlers/pipeline/types.ts";
import { youtubeExtractorArgs } from "../src/handlers/pipeline/ytdlp-command.ts";

Deno.test("downloadOptions - fetches four fragments at once by default", () => {
  const at = downloadOptions.indexOf("--concurrent-fragments");
  assertEquals(downloadOptions[at + 1], "4");
  // `--sleep-requests` is spliced in relative to this pair.
  assertEquals(downloadOptions.at(-2), "--progress-template");
});

Deno.test("youtubeExtractorArgs - one value carries the clients and the comment cap", () => {
  assertEquals(
    youtubeExtractorArgs(false),
    "youtube:player_client=default,web_embedded",
  );
  assertEquals(
    youtubeExtractorArgs(true),
    "youtube:player_client=default,web_embedded;max_comments=100",
  );
  // yt-dlp keeps only the last one per site, so a second would drop the first.
  assertEquals(downloadOptions.includes("--extractor-args"), false);
});
