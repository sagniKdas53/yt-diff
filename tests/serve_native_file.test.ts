import { assert, assertEquals } from "std/assert/mod.ts";
import { tryServeNativeFile } from "../src/routes/helpers/serveNativeFile.ts";
import { join } from "../src/utils/path.ts";

const SIZE = 1000;
/** Every byte differs from its neighbours, so an off-by-one shows. */
const CONTENT = Uint8Array.from({ length: SIZE }, (_, i) => i % 251);

async function serve(
  { range, name = "clip.mp4", mimeType = "video/mp4", inline = true }: {
    range?: string;
    name?: string;
    mimeType?: string;
    inline?: boolean;
  } = {},
) {
  const dir = await Deno.makeTempDir();
  try {
    const filePath = join(dir, name);
    await Deno.writeFile(filePath, CONTENT);
    const response = await tryServeNativeFile(
      new Request("http://localhost/getfile", {
        headers: range ? { Range: range } : {},
      }),
      { filePath, mimeType, inline, expiresInSeconds: 60 },
      (contentType) => ({ "Content-Type": contentType }),
    );
    assert(response);
    return {
      status: response.status,
      headers: response.headers,
      body: new Uint8Array(await response.arrayBuffer()),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("serve file - without a range, the whole file", async () => {
  const { status, headers, body } = await serve();
  assertEquals(status, 200);
  assertEquals(headers.get("content-length"), String(SIZE));
  assertEquals(headers.get("accept-ranges"), "bytes");
  assertEquals(body, CONTENT);
});

for (
  const { range, start, end, why } of [
    { range: "bytes=0-0", start: 0, end: 0, why: "one byte" },
    { range: "bytes=10-19", start: 10, end: 19, why: "a middle part" },
    { range: "bytes=990-", start: 990, end: 999, why: "from a point on" },
    { range: "bytes=-5", start: 995, end: 999, why: "the last bytes" },
    { range: "bytes=-5000", start: 0, end: 999, why: "a tail over the size" },
    { range: "bytes=990-5000", start: 990, end: 999, why: "past the end" },
  ]
) {
  Deno.test(`serve file - ${range} sends ${why}`, async () => {
    const { status, headers, body } = await serve({ range });
    assertEquals(status, 206);
    assertEquals(
      headers.get("content-range"),
      `bytes ${start}-${end}/${SIZE}`,
    );
    assertEquals(headers.get("content-length"), String(end - start + 1));
    assertEquals(body, CONTENT.slice(start, end + 1));
  });
}

for (const range of ["bytes=1000-", "bytes=20-10", "bytes=-0"]) {
  Deno.test(`serve file - ${range} can't be satisfied`, async () => {
    const { status, headers, body } = await serve({ range });
    assertEquals(status, 416);
    assertEquals(headers.get("content-range"), `bytes */${SIZE}`);
    assertEquals(body.length, 0);
  });
}

for (const range of ["bytes=-", "bytes=0-1,5-6", "items=0-5"]) {
  Deno.test(`serve file - ${range} is ignored`, async () => {
    const { status, body } = await serve({ range });
    assertEquals(status, 200);
    assertEquals(body.length, SIZE);
  });
}

Deno.test("serve file - a type that can run script is never shown inline", async () => {
  for (const mimeType of ["image/svg+xml", "text/html; charset=utf-8"]) {
    const { headers } = await serve({ mimeType });
    assert(headers.get("content-disposition")!.startsWith("attachment;"));
  }
  const { headers } = await serve();
  assert(headers.get("content-disposition")!.startsWith("inline;"));
});

Deno.test("serve file - the name survives quotes and other alphabets", async () => {
  const { headers } = await serve({ name: 'a"b テ.mp4', inline: false });
  assertEquals(
    headers.get("content-disposition"),
    `attachment; filename="ab _.mp4"; filename*=UTF-8''ab%20%E3%83%86.mp4`,
  );
});

Deno.test("serve file - a file that is gone answers 500 without its path", async () => {
  const response = await tryServeNativeFile(
    new Request("http://localhost/getfile"),
    {
      filePath: "/no/such/file.mp4",
      mimeType: "video/mp4",
      inline: true,
      expiresInSeconds: 60,
    },
    (contentType) => ({ "Content-Type": contentType }),
  );
  assertEquals(response?.status, 500);
  assertEquals(await response?.text(), "Internal Server Error");
});
