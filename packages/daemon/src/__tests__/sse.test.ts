import { expect, test } from "bun:test";
import { parseSse, type SseEvent } from "../util/sse";

async function parse(text: string): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of parseSse(new Response(text).body)) events.push(event);
  return events;
}

test("a last data line without a newline is still delivered", async () => {
  expect(await parse("event: a\ndata: 1\n\nevent: b\ndata: 2")).toEqual([
    { event: "a", data: "1" },
    { event: "b", data: "2" },
  ]);
});

test("comments and unknown fields are ignored, also at the end of the stream", async () => {
  expect(await parse(": hi\nid: 1\ndata: x\n\n: bye")).toEqual([{ data: "x" }]);
});
