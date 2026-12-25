/** Below this a reply fits in a packet or two, so compressing it saves nothing. */
const MIN_BYTES = 1024;

/**
 * Compress a reply when the caller accepts zstd, which Bun's `fetch` announces and decodes by itself. On op pages,
 * zstd level 1 is smaller than gzip for about a quarter of the CPU. The work runs off the event loop.
 */
export async function compressReply(req: Request, res: Response): Promise<Response> {
  if (!acceptsZstd(req.headers.get("accept-encoding"))) return res;
  const body = await res.arrayBuffer();
  const headers = new Headers(res.headers);
  if (body.byteLength < MIN_BYTES) return new Response(body, { status: res.status, headers });
  headers.set("content-encoding", "zstd");
  return new Response(await Bun.zstdCompress(body, { level: 1 }), { status: res.status, headers });
}

const acceptsZstd = (accept: string | null): boolean =>
  !!accept?.split(",").some((entry) => {
    const [name, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    return name === "zstd" && !params.some((param) => /^q=0(\.0*)?$/.test(param));
  });
