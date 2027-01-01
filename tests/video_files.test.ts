import { assertEquals } from "std/assert/mod.ts";
import { config } from "../src/config.ts";
import type { VideoMetadata } from "../src/db/models.ts";
import { removeVideoFiles } from "../src/handlers/videoFiles.ts";
import { exists } from "../src/utils/fs.ts";
import { join } from "../src/utils/path.ts";

/** Runs with the save location pointed at `<temp>/library`. */
async function withLibrary(fn: (root: string) => Promise<void>) {
  const temp = await Deno.makeTempDir();
  const saved = config.saveLocation;
  config.saveLocation = join(temp, "library");
  await Deno.mkdir(join(config.saveLocation, "show"), { recursive: true });
  try {
    await fn(config.saveLocation);
  } finally {
    config.saveLocation = saved;
    await Deno.remove(temp, { recursive: true });
  }
}

const video = (fields: Partial<VideoMetadata>) =>
  ({
    videoUrl: "https://video.example/1",
    saveDirectory: "show",
    fileName: null,
    thumbNailFile: null,
    subTitleFile: null,
    commentsFile: null,
    descriptionFile: null,
    ...fields,
  }) as VideoMetadata;

Deno.test("remove video files - takes the video and every sidecar, nothing else", async () => {
  await withLibrary(async (root) => {
    const names = {
      fileName: "v.mp4",
      thumbNailFile: "v.webp",
      subTitleFile: "v.en.vtt",
      commentsFile: "v.comments.json",
      descriptionFile: "v.description",
    };
    for (const name of [...Object.values(names), "other.mp4"]) {
      await Deno.writeTextFile(join(root, "show", name), "x");
    }

    assertEquals(await removeVideoFiles(video(names)), true);

    const left = Array.from(
      Deno.readDirSync(join(root, "show")),
      (e) => e.name,
    );
    assertEquals(left, ["other.mp4"]);
  });
});

Deno.test("remove video files - a file already gone is not a failure", async () => {
  await withLibrary(async () => {
    assertEquals(await removeVideoFiles(video({ fileName: "gone.mp4" })), true);
  });
});

Deno.test("remove video files - refuses a path outside the library", async () => {
  await withLibrary(async (root) => {
    const outside = join(root, "..", "precious.txt");
    await Deno.writeTextFile(outside, "x");

    assertEquals(
      await removeVideoFiles(video({ fileName: "../../precious.txt" })),
      false,
    );
    assertEquals(
      await removeVideoFiles(
        video({ saveDirectory: "..", fileName: "precious.txt" }),
      ),
      false,
    );
    assertEquals(await exists(outside), true);
  });
});

Deno.test("remove video files - one failure is reported and the rest still go", async () => {
  await withLibrary(async (root) => {
    // A directory with something in it can't be removed as a file.
    await Deno.mkdir(join(root, "show", "v.mp4"));
    await Deno.writeTextFile(join(root, "show", "v.mp4", "inner"), "x");
    await Deno.writeTextFile(join(root, "show", "v.webp"), "x");

    assertEquals(
      await removeVideoFiles(
        video({ fileName: "v.mp4", thumbNailFile: "v.webp" }),
      ),
      false,
    );
    assertEquals(await exists(join(root, "show", "v.webp")), false);
  });
});
