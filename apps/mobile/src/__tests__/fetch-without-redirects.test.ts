import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchSafeExternalImageBytes } from "@helm/protocol";
import { expoFetchCalls } from "./helpers/native-mocks";

const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

test("a tapped image is fetched with Expo's fetch, which does not follow redirects by itself", async () => {
  const { fetchWithoutRedirects } = await import("../lib/fetch-without-redirects");
  let privateHits = 0;
  const inner = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (privateHits++, new Response(PNG)) });
  const outer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.redirect(`http://127.0.0.1:${inner.port}/secret.png`, 302),
  });
  try {
    const before = expoFetchCalls.length;
    const res = await fetchWithoutRedirects(`http://127.0.0.1:${outer.port}/a.png`);
    expect(expoFetchCalls.length).toBe(before + 1);
    expect(expoFetchCalls.at(-1)?.init?.redirect).toBe("manual");
    expect(expoFetchCalls.at(-1)?.init?.credentials).toBe("omit");
    expect(res.status).toBe(302);
    expect(privateHits).toBe(0);
  } finally {
    await Promise.all([inner.stop(true), outer.stop(true)]);
  }
  // The picture component must hand this one to the checker, never the global fetch.
  const source = readFileSync(join(import.meta.dir, "../components/chat/MarkdownText.tsx"), "utf8");
  expect(source).toContain("fetchImpl: fetchWithoutRedirects");
});

test("an answer that arrived through a redirect nobody checked is not shown", async () => {
  const answer = (over: object) =>
    (async () =>
      Object.defineProperties(new Response(PNG), Object.fromEntries(
        Object.entries(over).map(([key, value]) => [key, { value }]),
      ))) as unknown as typeof fetch;
  const ask = (over: object) =>
    fetchSafeExternalImageBytes("https://public.example/a.png", { fetchImpl: answer(over) }).then((r) => r.kind);
  expect(await ask({ redirected: true, url: "https://public.example/b.png" })).toBe("cannot_verify");
  expect(await ask({ url: "http://192.168.1.1/admin.png" })).toBe("cannot_verify");
  expect(await ask({ url: "https://public.example/a.png" })).toBe("ok");
  expect(await ask({})).toBe("ok");
});
