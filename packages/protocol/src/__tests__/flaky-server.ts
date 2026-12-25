/** What one connection does: sends the file up to byte `upTo`, then breaks, goes silent or closes normally. */
interface Cut { upTo: number; then: "cut" | "hang" | "end" | "no answer" }

/** A file server that misbehaves on the first `cuts.length` requests and then works. */
export function flakyServer(file: Uint8Array, cuts: Cut[]) {
  const server = {
    ranges: [] as (string | undefined)[],
    /** How the server differs from the second request on. */
    afterFirst: {} as { file?: Uint8Array; etag?: string; ranges?: boolean },
    request: async (headers: Record<string, string>, signal: AbortSignal): Promise<Response> => {
      const cut = cuts[server.ranges.length];
      const { file: data = file, etag = '"one"', ranges = true } = server.ranges.length ? server.afterFirst : {};
      server.ranges.push(headers.range);
      if (cut?.then === "no answer") return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      const from = ranges && headers.range ? Number(/^bytes=(\d+)-$/.exec(headers.range)![1]) : 0;
      let at = from;
      const end = cut?.upTo ?? data.length;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { signal.addEventListener("abort", () => { try { controller.error(signal.reason); } catch { /* already over */ } }); },
        pull(controller) {
          if (at < end) {
            const next = Math.min(at + 1000, end);
            controller.enqueue(data.slice(at, next));
            at = next;
            return;
          }
          if (cut?.then === "cut") controller.error(new TypeError("terminated"));
          else if (cut?.then === "hang") return new Promise(() => {});
          else controller.close();
        },
      }, { highWaterMark: 0 }), {
        status: from ? 206 : 200,
        headers: { etag, "content-length": String(data.length - from), ...(from && { "content-range": `bytes ${from}-${data.length - 1}/${data.length}` }) },
      });
    },
  };
  return server;
}
