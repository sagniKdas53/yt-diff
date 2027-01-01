import { logger } from "../../logger.ts";
import { stat } from "../../utils/fs.ts";
import { basename } from "../../utils/path.ts";
import { signedFileCacheControl } from "./assetCache.ts";
import type { SignedFileMetadata } from "./getSignedFileMetadata.ts";

/**
 * Content types a browser will execute script from when it renders them as a
 * document. Nothing in the download tree is authored by this app — yt-dlp
 * writes what a remote site handed it, and `MIME_TYPES` maps `.svg`, `.html`
 * and `.xml` onto exactly these — so these never get `Content-Disposition:
 * inline`, whatever the request asked for.
 *
 * This is the narrow half of the fix. The broad half is `SIGNED_FILE_CSP`,
 * which sandboxes the response whatever its type. Either alone would close the
 * planted-file path; the type list is here so that the file is never handed to
 * the renderer in the first place, rather than being handed over and contained.
 */
const NEVER_INLINE_TYPES = [
  "image/svg+xml",
  "text/html",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
];

function canRenderAsDocument(mimeType: string): boolean {
  // Compare against the type alone; stored values may carry a charset.
  const essence = mimeType.split(";")[0]!.trim().toLowerCase();
  return NEVER_INLINE_TYPES.includes(essence);
}

/**
 * Serves a file using Deno's native Response and ReadableStream.
 * Supports HTTP Range requests for efficient seeking and reduced memory usage.
 */
export async function tryServeNativeFile(
  request: Request,
  metadata: SignedFileMetadata,
  generateCorsHeaders: (contentType: string) => Record<string, string | number>,
): Promise<Response | null> {
  const { filePath, mimeType, inline, expiresInSeconds } = metadata;

  try {
    const fileStats = await stat(filePath);
    const totalSize = fileStats.size;

    const originalName = basename(filePath);
    // Strip header-breaking characters from the attachment name first.
    const safeName = originalName.replace(/[\r\n"]/g, "");
    // Provide an ASCII fallback for older clients while keeping RFC 5987 UTF-8.
    const fallbackName = safeName.replace(/[^\x20-\x7E]/g, "_");
    const encodedName = encodeURIComponent(safeName);

    const cors = generateCorsHeaders(mimeType);
    const headers = new Headers();
    Object.entries(cors).forEach(([k, v]) => headers.set(k, String(v)));

    const dispositionType = inline && !canRenderAsDocument(mimeType)
      ? "inline"
      : "attachment";
    headers.set(
      "Content-Disposition",
      `${dispositionType}; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
    );
    headers.set("Accept-Ranges", "bytes");
    // `private`, and never longer than the signature is good for — see
    // `signedFileCacheControl`. This is what stops a page of the video grid
    // refetching all of its thumbnails on every render.
    headers.set("Cache-Control", signedFileCacheControl(expiresInSeconds));

    const rangeHeader = request.headers.get("range");

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (match && (match[1] || match[2])) {
        // `-500` is the last 500 bytes, and an end past the file means its end.
        const lastByte = totalSize - 1;
        const start = match[1]
          ? parseInt(match[1], 10)
          : Math.max(0, totalSize - parseInt(match[2], 10));
        const end = match[1] && match[2]
          ? Math.min(parseInt(match[2], 10), lastByte)
          : lastByte;

        if (start > end) {
          headers.set("Content-Range", `bytes */${totalSize}`);
          return new Response(null, {
            status: 416,
            headers,
          });
        }

        const chunkSize = end - start + 1;
        const file = await Deno.open(filePath, { read: true });

        if (start > 0) {
          await file.seek(start, Deno.SeekMode.Start);
        }

        headers.set("Content-Range", `bytes ${start}-${end}/${totalSize}`);
        headers.set("Content-Length", String(chunkSize));

        // Limit the readable stream to the exact byte count requested. Some
        // clients stop reading early, but explicitly truncating the stream keeps
        // partial-content responses well-behaved across implementations.
        let bytesSent = 0;
        const limitedStream = file.readable.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              if (bytesSent >= chunkSize) {
                controller.terminate();
                return;
              }
              const remaining = chunkSize - bytesSent;
              if (chunk.length <= remaining) {
                controller.enqueue(chunk);
                bytesSent += chunk.length;
              } else {
                controller.enqueue(chunk.subarray(0, remaining));
                bytesSent += remaining;
                controller.terminate();
              }
            },
          }),
        );

        return new Response(limitedStream, {
          status: 206,
          headers,
        });
      }
    }

    // No range request
    const file = await Deno.open(filePath, { read: true });
    headers.set("Content-Length", String(totalSize));

    return new Response(file.readable, {
      status: 200,
      headers,
    });
  } catch (error) {
    logger.error("Error serving native file", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });

    const errorHeaders = new Headers();
    const errorCors = generateCorsHeaders("text/plain");
    Object.entries(errorCors).forEach(([k, v]) =>
      errorHeaders.set(k, String(v))
    );

    return new Response("Internal Server Error", {
      status: 500,
      headers: errorHeaders,
    });
  }
}
