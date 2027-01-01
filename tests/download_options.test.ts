import { assertEquals } from "std/assert/mod.ts";
import { downloadOptions } from "../src/handlers/pipeline/types.ts";

Deno.test("downloadOptions - fetches four fragments at once by default", () => {
  const at = downloadOptions.indexOf("--concurrent-fragments");
  assertEquals(downloadOptions[at + 1], "4");
  // `--sleep-requests` is spliced in relative to this pair.
  assertEquals(downloadOptions.at(-2), "--progress-template");
});
