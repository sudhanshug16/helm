const MAX_PART_HEADER_BYTES = 16 * 1024;

export class MultipartError extends Error {}

export interface MultipartPart {
  name: string;
  contentType?: string;
}

/**
 * Reads a `multipart/form-data` body piece by piece, so a large file never has to fit in memory
 * (`Request.formData()` holds all of it). `onData` gets each part's bytes in order and is awaited, which
 * slows the sender down to the speed they can be stored at. An empty part gets one empty call.
 */
export async function readMultipart(
  chunks: AsyncIterable<Uint8Array>,
  contentType: string | null,
  onData: (part: MultipartPart, data: Uint8Array) => Promise<void>,
): Promise<void> {
  const match = /^multipart\/form-data\s*;.*?\bboundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? "");
  if (!match) throw new MultipartError("expected a multipart/form-data body");
  const delimiter = Buffer.from(`\r\n--${match[1] ?? match[2]}`, "latin1");

  // The first boundary has no line break before it; adding one lets every boundary look the same.
  let buffer: Buffer = Buffer.from("\r\n");
  let state: "preamble" | "boundary" | "headers" | "data" = "preamble";
  let part: MultipartPart = { name: "" };

  for await (const chunk of chunks) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (;;) {
      if (state === "preamble" || state === "data") {
        const at = buffer.indexOf(delimiter);
        // Without a boundary, everything but a possible first half of one is data.
        const end = at >= 0 ? at : Math.max(0, buffer.length - delimiter.length + 1);
        if (state === "data" && end > 0) await onData(part, buffer.subarray(0, end));
        buffer = buffer.subarray(at >= 0 ? at + delimiter.length : end);
        if (at < 0) break;
        state = "boundary";
      } else if (state === "boundary") {
        if (buffer.length < 2) break;
        const next = buffer.toString("latin1", 0, 2);
        if (next === "--") return;
        if (next !== "\r\n") throw new MultipartError("malformed multipart boundary");
        state = "headers"; // the line break stays, so that "no headers" also ends in a blank line
      } else {
        const end = buffer.indexOf("\r\n\r\n");
        if (end > MAX_PART_HEADER_BYTES || (end < 0 && buffer.length > MAX_PART_HEADER_BYTES)) throw new MultipartError("multipart headers are too long");
        if (end < 0) break;
        const headers = buffer.toString("utf8", 0, end);
        part = {
          name: /^content-disposition:.*?;\s*name="([^"]*)"/im.exec(headers)?.[1] ?? "",
          contentType: /^content-type:\s*(.+?)\s*$/im.exec(headers)?.[1],
        };
        buffer = buffer.subarray(end + 4);
        state = "data";
        await onData(part, new Uint8Array(0));
      }
    }
  }
  throw new MultipartError("the upload ended before it was complete");
}
