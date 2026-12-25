/** One Server-Sent Event as parsed from a `text/event-stream` body. */
export interface SseEvent {
  event?: string;
  data: string;
}

/** Parse a `text/event-stream` response body into events (spec-compliant line handling). */
export async function* parseSse(body: ReadableStream<Uint8Array> | null): AsyncGenerator<SseEvent> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | undefined;
  let data: string[] = [];
  const flush = (): SseEvent | undefined => {
    if (!data.length && event === undefined) return undefined;
    const out: SseEvent = { data: data.join("\n") };
    if (event !== undefined) out.event = event;
    event = undefined;
    data = [];
    return out;
  };
  const parseLine = (line: string): void => {
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.search(/\r\n|\r|\n/)) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + (buffer[nl] === "\r" && buffer[nl + 1] === "\n" ? 2 : 1));
        if (line === "") {
          const e = flush();
          if (e) yield e;
          continue;
        }
        parseLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer) parseLine(buffer);
    const last = flush();
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

/** Encode one SSE frame. */
export function sseFrame(data: string, opts: { event?: string; id?: string | number } = {}): string {
  let out = "";
  if (opts.id !== undefined) out += `id: ${opts.id}\n`;
  if (opts.event) out += `event: ${opts.event}\n`;
  for (const line of data.split("\n")) out += `data: ${line}\n`;
  return `${out}\n`;
}
