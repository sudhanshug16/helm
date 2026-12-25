import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

export type UploadPart =
  | { name: string; text: string }
  | { name: string; filename: string; type: string; path: string; size: number };

/** Bodies over this wait for an early refusal first; for smaller ones the wait would be noticeable. */
const ASK_FIRST_BYTES = 64 * 1024 * 1024;
const ASK_FIRST_MS = 2000;
/** No progress in either direction for this long means the connection is dead. A slow upload keeps going. */
const STALL_MS = 120_000;

/**
 * POST files as `multipart/form-data`, reading them from disk only as fast as the network takes them.
 * `fetch` with a `FormData` is not used because in Electron its memory grows with the file, and a server that
 * refuses a large body early shows up as a broken connection instead of its answer.
 */
export function postMultipart(url: string, headers: Record<string, string>, parts: UploadPart[]): Promise<{ status: number; body: string }> {
  const boundary = `----helm-${randomUUID()}`;
  const head = (part: UploadPart) => Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${"path" in part ? `; filename="${part.filename}"\r\nContent-Type: ${part.type}` : ""}\r\n\r\n`,
  );
  const end = Buffer.from(`--${boundary}--\r\n`);
  const length = parts.reduce((sum, part) => sum + head(part).length + ("path" in part ? part.size : Buffer.byteLength(part.text)) + 2, end.length);

  async function* body(): AsyncGenerator<Buffer> {
    for (const part of parts) {
      yield head(part);
      if ("path" in part) yield* createReadStream(part.path, { end: part.size - 1, highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>;
      else yield Buffer.from(part.text);
      yield Buffer.from("\r\n");
    }
    yield end;
  }

  return new Promise((resolve, reject) => {
    const source = Readable.from(body(), { objectMode: false, highWaterMark: 256 * 1024 });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(askFirst);
      source.destroy();
      finish();
    };
    const req = (url.startsWith("https:") ? httpsRequest : httpRequest)(url, {
      method: "POST",
      headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": length },
    });
    const send = () => { if (!settled) source.pipe(req); };
    const askFirst = setTimeout(send, length > ASK_FIRST_BYTES ? ASK_FIRST_MS : 0);
    const fail = (error: Error) => settle(() => { req.destroy(); reject(error); });

    source.on("error", fail);
    req.on("error", fail);
    req.setTimeout(STALL_MS, () => fail(new Error("The pod stopped responding during the upload.")));
    req.on("response", (res) => {
      // Usually after the last byte. Earlier, it is a refusal, and the rest need not be sent.
      clearTimeout(askFirst);
      source.unpipe(req);
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      const done = () => settle(() => { if (!req.writableFinished) req.destroy(); resolve({ status, body: Buffer.concat(chunks).toString("utf8") }); });
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", done);
      // The status of a refusal is worth more than the reason its connection closed.
      res.on("error", (error) => (status >= 400 ? done() : fail(error)));
    });
    req.flushHeaders();
  });
}
