import type { MiddlewareHandler } from "hono";

/** What a route may read into memory unless it says otherwise. Same as Bun's own default. */
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024 * 1024;
/** Webhook bodies are read before their signature can be checked. GitHub, the largest sender, stops at 25 MB. */
export const MAX_WEBHOOK_BODY_BYTES = 32 * 1024 * 1024;

/**
 * Refuses a request body over `limitFor(path)` (`Infinity`: the route checks by itself) with 413: at once when its length is declared, otherwise as
 * soon as that many bytes have arrived. Bun only has one limit per server, and clips need a large one.
 */
export function limitBody(limitFor: (path: string) => number): MiddlewareHandler {
  return async (c, next) => {
    const raw = c.req.raw;
    const limit = limitFor(c.req.path);
    if (limit === Infinity || !raw.body) return next();
    const tooLarge = () => c.json({ error: `request body too large (max ${Math.floor(limit / (1024 * 1024))} MB)` }, 413);
    const declared = raw.headers.has("transfer-encoding") ? undefined : raw.headers.get("content-length");
    if (declared) return Number(declared) <= limit ? next() : tooLarge();

    let received = 0;
    const counted = raw.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > limit) controller.error(new Error("request body too large"));
        else controller.enqueue(chunk);
      },
    }));
    c.req.raw = new Request(raw, { body: counted, signal: raw.signal, duplex: "half" } as RequestInit);
    await next();
    // The route saw a failed read and answered in its own way; the real reason is the size.
    if (received > limit) c.res = tooLarge();
  };
}

/** Bodies over this may still be arriving when the server's idle timeout strikes. */
const SLOW_BODY_BYTES = 64 * 1024;

/**
 * `req.json()`, calling `arriving` for every piece of a large body. Bun closes a connection whose body takes longer
 * than the idle timeout even while it is still arriving, so the caller has to restart that timeout.
 */
export async function readJson(req: Request, arriving: () => void = () => {}): Promise<unknown> {
  if (!req.body || Number(req.headers.get("content-length")) <= SLOW_BODY_BYTES) return req.json();
  const chunks: Uint8Array[] = [];
  for await (const chunk of req.body) {
    chunks.push(chunk);
    arriving();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
