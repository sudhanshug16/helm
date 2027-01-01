/** Joining from the phone, against a small fake of the Hub. */
import { afterEach, expect, test } from "bun:test";
import { helmJoinUri } from "@helm/protocol";
import { HubJoin } from "../lib/hub-join";

const TOKEN = "deviceToken_0123456789";
const LINK = `https://hub.acme.test/join#${TOKEN}`;
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

/** A Hub whose link works once and whose container answers as told. */
function fakeHub(container: () => Response) {
  const calls: { path: string; method: string; auth: string | null; body: unknown }[] = [];
  let used = false;
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    calls.push({ path, method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/cloud/pod/ensure") return container();
    if (used || calls.at(-1)?.body === undefined || (calls.at(-1)!.body as { token: string }).token !== TOKEN) return Response.json({ error: "This invite link was already used." }, { status: 410 });
    if (path === "/api/invites/read") return Response.json({ hubId: "hub_1", hubName: "Acme", name: "Sam", email: "sam@acme.test", expiresAt: "2099-01-01T00:00:00.000Z", commands: [] });
    used = true;
    return Response.json({ hubUrl: "https://hub.acme.test", email: "sam@acme.test", name: "Sam", apiKey: { key: "hk_phone" } });
  }) as unknown as typeof fetch;
  return calls;
}
const running = () => Response.json({ pod: { proxyUrl: "https://hub.acme.test/pods/me", region: "ap-south-1" } });

test("a scanned link is only read until the person joins, and then the phone talks to their container with its own key", async () => {
  const calls = fakeHub(running);
  const join = new HubJoin(helmJoinUri(LINK));
  expect(join.host).toBe("hub.acme.test");
  expect(await join.read()).toMatchObject({ hubName: "Acme", email: "sam@acme.test" });
  expect(calls.map(({ path }) => path)).toEqual(["/api/invites/read"]);

  expect(await join.join("Pixel 10")).toEqual({ url: "https://hub.acme.test/pods/me", token: "hk_phone", name: "hub.acme.test" });
  expect(calls[1]).toMatchObject({ path: "/api/invites/accept", auth: null, body: { token: TOKEN, deviceName: "Pixel 10" } });
  expect(calls[2]).toMatchObject({ path: "/api/cloud/pod/ensure", auth: "Bearer hk_phone" });
});

test("a container that is not ready does not cost a new link", async () => {
  let ready = false;
  const calls = fakeHub(() => ready ? running() : Response.json({ error: "no server" }, { status: 503 }));
  const join = new HubJoin(LINK);
  await expect(join.join("Phone")).rejects.toThrow("You joined, but your always-on container is not ready.");
  ready = true;
  expect(await join.join("Phone")).toMatchObject({ token: "hk_phone" });
  expect(calls.filter(({ path }) => path.endsWith("/accept"))).toHaveLength(1);
});

test("a used link and anything that is not a link say what to do", async () => {
  fakeHub(running);
  await new HubJoin(LINK).join("Phone");
  await expect(new HubJoin(LINK).read()).rejects.toThrow("This invite link was already used.");
  expect(() => new HubJoin("https://example.com/")).toThrow("That is not an invite link.");
});
