import { describe, expect, test } from "bun:test";
import { helmJoinUri, HubInviteAcceptedSchema, HubInviteSchema, parseHubJoinLink, requestHubJoin } from "../hub-join";

const TOKEN = "tok_0123456789abcdefgh";
const join = parseHubJoinLink(`https://hub.acme.test/join#${TOKEN}`)!;

describe("join links", () => {
  test("a link says which Hub to ask, as a web address and through helm://", () => {
    expect(join).toEqual({ hubUrl: "https://hub.acme.test", link: `https://hub.acme.test/join#${TOKEN}`, token: TOKEN });
    const deeper = `https://acme.test/hub/join#${TOKEN}`;
    expect(parseHubJoinLink(`https://acme.test/hub/join/?utm=x#${TOKEN}`)).toEqual({ hubUrl: "https://acme.test/hub", link: deeper, token: TOKEN });
    expect(parseHubJoinLink(helmJoinUri(deeper))).toEqual(parseHubJoinLink(deeper));
    // Some systems add a slash after the host of a custom scheme.
    expect(parseHubJoinLink(helmJoinUri(deeper).replace("join?", "join/?"))?.link).toBe(deeper);
  });

  test("anything else is not a join link", () => {
    for (const bad of [undefined, "", `hub.acme.test/join#${TOKEN}`, `https://hub.acme.test/dashboard#${TOKEN}`, "https://hub.acme.test/join", "https://hub.acme.test/join#short", `https://hub.acme.test/join/${TOKEN}`, `ftp://hub.acme.test/join#${TOKEN}`,
      `https://user:pass@hub.acme.test/join#${TOKEN}`, `https://hub.acme.test/join#${TOKEN}/../x y`, `helm://chat/thread/${TOKEN}`, "helm://join", "helm://join?link=javascript:alert(1)",
      helmJoinUri(helmJoinUri(join.link)), `https://hub.acme.test/join#${"a".repeat(3000)}`]) expect(parseHubJoinLink(bad)).toBeUndefined();
  });

  test("asking and accepting", async () => {
    const seen: [string, string | undefined, unknown][] = [];
    const answer = { hubUrl: "https://hub.acme.test", email: "sam@acme.test", name: "Sam", apiKey: { key: "hk_1" } };
    const fetch = async (url: string, init: RequestInit) => { seen.push([url, init.method, init.body]); return Response.json(answer); };
    expect(await requestHubJoin(join, HubInviteAcceptedSchema, { accept: { deviceName: "Mac" }, fetch })).toEqual(answer);
    expect(seen).toEqual([["https://hub.acme.test/api/invites/accept", "POST", `{"token":"${TOKEN}","deviceName":"Mac"}`]]);
  });

  test("failures read like something a person can act on, and never hold the token", async () => {
    const failing = (fetch: () => Promise<Response>) => requestHubJoin(join, HubInviteSchema, { fetch }).then(() => "", (error: Error) => error.message);
    const messages = await Promise.all([
      failing(async () => Response.json({ error: "This link was already used." }, { status: 410 })), failing(async () => new Response("", { status: 410 })), failing(async () => new Response("", { status: 502 })), failing(async () => new Response("", { status: 429 })),
      failing(async () => { throw new TypeError(`fetch failed for ${join.link}`); }), failing(async () => new Response("<html>")),
    ]);
    expect(messages).toEqual([
      "This link was already used.", "This link no longer works. Ask for a new one.", "hub.acme.test has a problem right now. Try again in a minute.", "Too many tries. Wait a minute and try again.",
      "hub.acme.test did not answer. Check your connection and try again.", "hub.acme.test is not a Helm Hub this Helm can talk to.",
    ]);
  });
});
