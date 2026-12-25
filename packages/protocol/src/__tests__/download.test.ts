import { expect, test } from "bun:test";
import { downloadBytes, type DownloadLimits } from "../download";
import { flakyServer } from "./flaky-server";

const FILE = Uint8Array.from({ length: 10_000 }, (_, i) => i % 251);
/** Short limits only decide how soon a dead server is given up on; no test measures time. */
const LIMITS: DownloadLimits = { silenceMs: 40, maxMs: 60_000, retryMs: 0 };

async function run(server: ReturnType<typeof flakyServer>, limits = LIMITS) {
  const chunks: Uint8Array[] = [];
  let error: Error | undefined;
  try {
    for await (const chunk of downloadBytes(server.request, limits)) chunks.push(chunk);
  } catch (e) { error = e as Error; }
  return { bytes: Buffer.concat(chunks), error };
}

test("a download cut at 90% asks only for the rest", async () => {
  const server = flakyServer(FILE, [{ upTo: 9000, then: "cut" }]);
  const { bytes, error } = await run(server);
  expect(error).toBeUndefined();
  expect(bytes.equals(Buffer.from(FILE))).toBe(true);
  expect(server.ranges).toEqual([undefined, "bytes=9000-"]);
});

test("a server that goes silent, or ends early, is continued too", async () => {
  const server = flakyServer(FILE, [{ upTo: 3000, then: "hang" }, { upTo: 7000, then: "end" }]);
  const { bytes, error } = await run(server);
  expect(error).toBeUndefined();
  expect(bytes.equals(Buffer.from(FILE))).toBe(true);
  expect(server.ranges).toEqual([undefined, "bytes=3000-", "bytes=7000-"]);
});

test("a server that never answers fails after one silence; one that dies midway after a few attempts", async () => {
  const dead = flakyServer(FILE, [{ upTo: 0, then: "no answer" }]);
  expect((await run(dead)).error?.message).toBe("The download stopped arriving.");
  expect(dead.ranges).toHaveLength(1);
  const dying = flakyServer(FILE, [{ upTo: 5000, then: "cut" }, ...Array.from({ length: 9 }, () => ({ upTo: 0, then: "no answer" as const }))]);
  expect((await run(dying)).error?.message).toBe("The download stopped arriving.");
  expect(dying.ranges).toHaveLength(4);
});

test("progress renews the attempts", async () => {
  const cuts = Array.from({ length: 9 }, (_, i) => ({ upTo: (i + 1) * 1000, then: "cut" as const }));
  const { bytes, error } = await run(flakyServer(FILE, cuts));
  expect(error).toBeUndefined();
  expect(bytes.equals(Buffer.from(FILE))).toBe(true);
});

test("a file that changed, or a server without ranges, is never joined to the first part", async () => {
  for (const change of [{ etag: '"new"' }, { file: new Uint8Array(12_000) }, { ranges: false }]) {
    const server = flakyServer(FILE, [{ upTo: 5000, then: "cut" }]);
    server.afterFirst = change;
    const { bytes, error } = await run(server);
    expect(error?.message).toContain("The file changed during the download");
    expect(bytes).toHaveLength(5000);
  }
});

test("the total time is capped, and refusals are passed on at once", async () => {
  const endless = flakyServer(FILE, [{ upTo: 100, then: "hang" }]);
  expect((await run(endless, { ...LIMITS, silenceMs: 60_000, maxMs: 40 })).error?.message).toBe("The download took too long.");
  let requests = 0;
  const refused = downloadBytes(async () => { requests++; throw new Error("HTTP 404"); }, LIMITS);
  await expect(refused.next()).rejects.toThrow("HTTP 404");
  expect(requests).toBe(1);
});
