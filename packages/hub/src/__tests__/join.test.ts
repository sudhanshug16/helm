/**
 * Joining: the page of an invite link, links for another device, downloads, who has joined, and the container that
 * starts by itself. `/api/invites/*` is a small fake of its contract.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parseHubJoinLink, type HubPerson } from "@helm/protocol";
import { issueApiKey, type HubEnv } from "../auth";
import { createCloudAgentServer, type EnsureContainerInput } from "../cloud-agent/server";
import { startCloudPod } from "../cloud-start";
import type { FetchLike } from "../context";
import { createDownloads, RELEASES_PAGE, systemOf } from "../downloads";
import { timeLeft } from "../join-page";
import { PEOPLE_DASHBOARD_SCRIPT } from "../people-dashboard";
import { joinRoutes } from "../routes/join";
import { createHubServer, type HubServer } from "../server";
import { call, createUser } from "./helpers";

const UA = {
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36",
  android: "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/150.0.0.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
};

const open: { hub: HubServer; dir: string }[] = [];
function startHub(fetch: FetchLike = async () => new Response("{}", { status: 500 })): HubServer {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-join-"));
  const hub = createHubServer({ dataDir: dir, dbPath: ":memory:", publicUrl: "https://hub.acme.test", env: {}, log: () => {}, fetch });
  open.push({ hub, dir });
  return hub;
}
afterEach(async () => {
  for (const { hub, dir } of open.splice(0)) { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

const TOKEN = "inviteToken_0123456789";
/** `GET /api/invites/:token` as the accounts side answers it. */
function pageWith(hub: HubServer, answer: () => Response = () => Response.json({ hubId: "hub_1", hubName: "Acme <Hub>", name: "Sam", email: "sam@acme.test", expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString() })) {
  const asked: Request[] = [];
  const app = new Hono<HubEnv>().route("/", joinRoutes(hub.ctx, (req) => { asked.push(req); return answer(); }));
  return { asked, get: (path: string, ua = UA.mac) => app.request(path, { headers: { "user-agent": ua, "cf-connecting-ip": "203.0.113.9" } }) };
}

describe("the page of an invite link", () => {
  test("names the Hub and the person, offers the right download, and opens Helm with the link", async () => {
    const { asked, get } = pageWith(startHub());
    const res = await get(`/join/${TOKEN}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("Join Acme &#60;Hub&#62;");
    expect(html).not.toContain("<Hub>");
    expect(html).toContain("sam@acme.test");
    expect(html).toContain("for 3 days more");
    expect(html).toContain('href="/download/mac"');
    const helm = /href="(helm:[^"]+)"/.exec(html)![1]!;
    expect(parseHubJoinLink(helm)).toEqual({ hubUrl: "https://hub.acme.test", link: `https://hub.acme.test/join/${TOKEN}`, apiPath: `/api/invites/${TOKEN}` });
    // Only read, as the caller: a chat app that previews the link must not use it up.
    expect(asked.map((req) => [req.method, new URL(req.url).pathname, req.headers.get("cf-connecting-ip")])).toEqual([["GET", `/api/invites/${TOKEN}`, "203.0.113.9"]]);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).not.toContain("script-src");
    expect(html).not.toContain("<script");
  });

  test("each system gets what exists for it", async () => {
    const { get } = pageWith(startHub());
    const body = async (ua: string) => (await get(`/join/${TOKEN}`, ua)).text();
    expect(await body(UA.linux)).toContain('href="/download/linux"');
    expect(await body(UA.android)).toContain('href="/download/android"');
    expect(await body(UA.iphone)).toContain("no Helm download for iPhone");
    const windows = await body(UA.windows);
    expect(windows).toContain(`helmd hub login https://hub.acme.test/join/${TOKEN}`);
    expect(windows).not.toContain('href="/download/');
    expect(systemOf("Mozilla/5.0 (X11; Linux aarch64)")).toBe("other");
    expect(systemOf("")).toBe("other");
  });

  test("a used, expired or unknown link says so, and a Hub in trouble does not blame the link's owner", async () => {
    const hub = startHub();
    const gone = await pageWith(hub, () => Response.json({ error: "gone" }, { status: 410 })).get(`/join/${TOKEN}`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("This link no longer works");
    expect((await pageWith(hub, () => new Response("oops", { status: 500 })).get(`/join/${TOKEN}`)).status).toBe(503);
  });

  test("time left reads well", () => {
    const at = (ms: number) => timeLeft(new Date(1_000_000 + ms).toISOString(), 1_000_000);
    expect([at(60_000), at(600_000), at(5 * 3_600_000), at(7 * 86_400_000), at(-5)]).toEqual(["1 minute", "10 minutes", "5 hours", "7 days", "1 minute"]);
  });
});

describe("a link for another device", () => {
  test("signs in one device as the same person, once, and holds no key", async () => {
    const hub = startHub();
    const sam = await createUser(hub, "sam@acme.test", { name: "Sam" });
    expect((await call(hub, "POST", "/api/me/device-links")).status).toBe(401);
    // The bootstrap admin key is nobody.
    expect((await call(hub, "POST", "/api/me/device-links", { key: hub.adminKey })).status).toBe(403);

    const made = await call(hub, "POST", "/api/me/device-links", { key: sam.key });
    expect(made.status).toBe(201);
    const url = made.json.url as string;
    expect(url).not.toContain(sam.key);
    expect(Date.parse(made.json.expiresAt) - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    const { apiPath } = parseHubJoinLink(url)!;

    const page = await call(hub, "GET", new URL(url).pathname, { headers: { "user-agent": UA.android } });
    expect(page.status).toBe(200);
    expect(page.text).toContain("Download for Android");
    expect(page.text).toContain("sam@acme.test");
    expect((await call(hub, "GET", apiPath)).json).toMatchObject({ hubName: "hub.acme.test", name: "Sam", email: "sam@acme.test" });

    expect((await call(hub, "POST", `${apiPath}/accept`, { body: { deviceName: "" } })).status).toBe(400);
    const accepted = await call(hub, "POST", `${apiPath}/accept`, { body: { deviceName: "Pixel 10" } });
    expect(accepted.status).toBe(200);
    expect(accepted.json.hubUrl).toBe("https://hub.acme.test");
    expect(accepted.json.key).not.toBe(sam.key);
    expect((await call(hub, "GET", "/api/me", { key: accepted.json.key })).json.email).toBe("sam@acme.test");
    expect((await call(hub, "GET", "/api/me/keys", { key: sam.key })).json.keys.map((key: { label: string }) => key.label)).toContain("Pixel 10");

    for (const [method, path] of [["GET", apiPath], ["POST", `${apiPath}/accept`]] as const) {
      expect((await call(hub, method, path, method === "POST" ? { body: { deviceName: "Thief" } } : {})).status).toBe(404);
    }
    expect((await call(hub, "GET", new URL(url).pathname)).status).toBe(404);
  });

  test("ends with the device that made it", async () => {
    const hub = startHub();
    const sam = await createUser(hub, "sam@acme.test");
    const { apiPath } = parseHubJoinLink((await call(hub, "POST", "/api/me/device-links", { key: sam.key })).json.url)!;
    const own = hub.store.listKeys(sam.userId)[0]!;
    issueApiKey(hub.store, sam.userId, "Another device");
    expect((await call(hub, "GET", apiPath)).status).toBe(200);
    hub.store.revokeKey(own.id);
    expect((await call(hub, "GET", apiPath)).status).toBe(404);
    expect((await call(hub, "POST", `${apiPath}/accept`, { body: { deviceName: "Thief" } })).status).toBe(404);
  });

  test("and the person's own account name the same Hub, and another Hub is another one", async () => {
    const ids: string[][] = [];
    for (const hub of [startHub(), startHub()]) {
      const sam = await createUser(hub, "sam@acme.test");
      const me = async () => (await call(hub, "GET", "/api/me", { key: sam.key })).json.hubId as string;
      const { apiPath } = parseHubJoinLink((await call(hub, "POST", "/api/me/device-links", { key: sam.key })).json.url)!;
      ids.push([await me(), (await call(hub, "GET", apiPath)).json.hubId, await me()]);
    }
    expect(ids[0]![0]).toStartWith("hub_");
    expect(new Set(ids[0]).size).toBe(1);
    expect(new Set(ids[1]).size).toBe(1);
    expect(ids[0]![0]).not.toBe(ids[1]![0]!);
  });

  test("a new link ends the one before, and a disabled person's link is dead", async () => {
    const hub = startHub();
    const sam = await createUser(hub, "sam@acme.test");
    const link = async () => parseHubJoinLink((await call(hub, "POST", "/api/me/device-links", { key: sam.key })).json.url)!.apiPath;
    const first = await link(), second = await link();
    expect((await call(hub, "GET", first)).status).toBe(404);
    expect((await call(hub, "GET", second)).status).toBe(200);
    await call(hub, "PATCH", `/api/admin/users/${sam.userId}`, { key: hub.adminKey, body: { disabled: true } });
    expect((await call(hub, "POST", `${second}/accept`, { body: { deviceName: "Phone" } })).status).toBe(404);
  });
});

describe("downloads", () => {
  const asset = (version: string, name: string) => ({ name, browser_download_url: `https://github.com/sudhanshug16/helm/releases/download/v${version}/${name}` });
  const releases = [
    { draft: true, assets: [asset("0.3.0", "Helm_0.3.0_aarch64.dmg")] },
    { assets: [asset("0.2.1", "Helm_0.2.1_amd64.AppImage"), asset("0.2.1", "Helm_0.2.1_amd64.AppImage.sha256"), asset("0.2.1", "helm-android-0.2.1-sideload.apk")] },
    { assets: [asset("0.2.0", "Helm_0.2.0_aarch64.dmg"), asset("0.2.0", "Helm_0.2.0_amd64.AppImage"), { name: "Helm_0.2.0_amd64.deb", browser_download_url: "https://evil.example/x.deb" }] },
  ];

  test("go to the newest build of each system, asked for once", async () => {
    let asked = 0;
    const find = createDownloads(async () => { asked++; return Response.json(releases); });
    expect(await find("mac")).toEndWith("/v0.2.0/Helm_0.2.0_aarch64.dmg");
    expect(await find("linux")).toEndWith("/v0.2.1/Helm_0.2.1_amd64.AppImage");
    expect(await find("android")).toEndWith("/helm-android-0.2.1-sideload.apk");
    expect([await find("deb"), await find("windows"), await find("constructor")]).toEqual([RELEASES_PAGE, RELEASES_PAGE, RELEASES_PAGE]);
    expect(asked).toBe(1);
  });

  test("fall back to the releases page when GitHub does not answer", async () => {
    const res = await call(startHub(async () => { throw new Error("offline"); }), "GET", "/download/mac");
    expect([res.status, res.headers.get("location")]).toEqual([302, RELEASES_PAGE]);
  });
});

describe("who has joined", () => {
  test("shows times and spend to admins only, and never contents", async () => {
    const hub = startHub();
    const sam = await createUser(hub, "sam@acme.test", { name: "Sam" });
    await createUser(hub, "new@acme.test", { name: "Nia" });
    expect((await call(hub, "GET", "/api/admin/people", { key: sam.key })).status).toBe(403);
    const log = (daysAgo: number, estimatedCostUsd: number) => hub.store.logUsage({
      userId: sam.userId, kind: "llm", provider: "anthropic", model: "m", inputTokens: 1, outputTokens: 1, audioSeconds: 0, estimatedCostUsd,
      createdAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    });
    log(1, 2); log(10, 5); log(40, 100);
    // The container of someone who never joined asks the Hub all day.
    const nia = hub.store.getUserByEmail("new@acme.test")!;
    await call(hub, "GET", "/api/me", { key: issueApiKey(hub.store, nia.id, "cloud-pod-ap-south-1").key });

    const people = (await call(hub, "GET", "/api/admin/people", { key: hub.adminKey })).json.people as HubPerson[];
    const [s, n] = ["Sam", "Nia"].map((name) => people.find((person) => person.name === name)!);
    expect(s).toMatchObject({ spend7dUsd: 2, spend30dUsd: 7, requests30d: 2, role: "member", cloudPod: null });
    expect(s!.joinedAt).toBeString();
    expect(s!.lastSeenAt).toBeString();
    expect(n).toMatchObject({ joinedAt: null, lastSeenAt: null, lastAgentUseAt: null, spend30dUsd: 0 });
  });

  test("the People tab shows the invite link and everyone, biggest spend first", async () => {
    const helpers = {
      esc: (text: unknown) => String(text).replaceAll("<", "&lt;"), usd: (n: number) => `$${n}`, num: String, ago: () => "2d ago",
      kpi: (...parts: unknown[]) => parts.join(" "), card: (title: string, _count: unknown, inner: string) => title + inner,
      table: (_head: unknown, rows: string[]) => rows.join(""), copyLine: (label: string, value: string) => `${label}: ${value}`,
    };
    const { html } = new Function(`${PEOPLE_DASHBOARD_SCRIPT}; return HelmPeople;`)() as { html: (people: HubPerson[], invite: unknown, h: typeof helpers) => string };
    const person = (name: string, more: Partial<HubPerson> = {}): HubPerson => ({
      userId: name, name, email: "x@acme.test", role: "member", disabled: false, joinedAt: null, lastSeenAt: null, lastAgentUseAt: null, requests30d: 0, spend7dUsd: 0, spend30dUsd: 0, cloudPod: null, ...more,
    });
    const now = new Date().toISOString();
    const shown = html([person("Nia"), person("<Sam", { joinedAt: now, spend30dUsd: 7 })], { name: "Kim", inviteUrl: "https://hub.acme.test/join/abc", expiresAt: now }, helpers);
    expect(shown).toContain("Joined 1 of 2 people");
    expect(shown).toContain("Send this link to Kim");
    expect(shown).toContain("Invite link: https://hub.acme.test/join/abc");
    expect(shown).toContain("Not yet");
    expect(shown.indexOf("&lt;Sam")).toBeGreaterThan(0);
    expect(shown.indexOf("&lt;Sam")).toBeLessThan(shown.indexOf("Nia"));
    // The tab is on the dashboard, and its script still parses.
    const page = (await call(startHub(), "GET", "/dashboard")).text;
    expect(page).toContain('people: "People"');
    const scripts = page.split("<script>").slice(1).map((part) => part.split("</script>")[0]!);
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) new Function(script);
  });
});

describe("the always-on container", () => {
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };
  const host = { region: "ap-south-1", label: "Mumbai", endpointUrl: "http://agent.test:4300", agentToken: "agent-token-1" };

  test("starts by itself once an admin gives a server, and stays off when an admin removes it", async () => {
    const calls: string[] = [];
    const hub = startHub(async (req) => { calls.push(`${req.method} ${new URL(req.url).pathname}`); return Response.json({ ok: true }); });
    const sam = await createUser(hub, "sam@acme.test");
    const me = () => call(hub, "GET", "/api/me", { key: sam.key });
    expect((await me()).status).toBe(200);
    await Bun.sleep(20);
    expect(calls).toEqual([]);

    expect((await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host })).status).toBe(201);
    await Promise.all([me(), me(), me()]);
    await until(() => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status === "running");
    // Whatever an earlier container left there goes first.
    const started = [`DELETE /agent/pods/${sam.userId}`, "POST /agent/pods/ensure"];
    expect(calls).toEqual(started);
    expect((await me()).json.cloudPod.status).toBe("running");

    expect((await call(hub, "DELETE", `/api/admin/cloud/pods/${sam.userId}`, { key: hub.adminKey })).status).toBe(200);
    const keys = () => hub.store.listKeys(sam.userId).filter((key) => key.label.startsWith("cloud-pod-") && !key.revokedAt);
    expect(keys()).toEqual([]);
    await me();
    // A phone asks its container for a sign of life all day.
    expect((await call(hub, "GET", "/pods/me/health", { key: sam.key })).json).toEqual({ error: "An admin removed your always-on container." });
    const server = hub.listen(0, "127.0.0.1");
    expect((await fetch(`http://127.0.0.1:${server.port}/pods/me/ws?token=${sam.key}`, { headers: { connection: "Upgrade", upgrade: "websocket" } })).status).toBe(503);
    await Bun.sleep(20);
    expect(hub.store.syncCloud.getCloudPodByUser(sam.userId)).toBeNull();
    expect(calls).toEqual([...started, `DELETE /agent/pods/${sam.userId}`]);

    // Until someone asks for it. From then on it is kept running like any other.
    expect((await call(hub, "POST", "/api/cloud/pod/ensure", { key: sam.key, body: {} })).status).toBe(201);
    expect((await call(hub, "GET", "/pods/me/health", { key: sam.key })).status).toBe(200);
    expect(keys()).toHaveLength(1);
  });

  /** A server whose containers are kept as Docker keeps them: one has the environment it was made with, and starting it again does not change that. */
  function startAgent() {
    const containers = new Map<string, { key: string; running: boolean }>();
    const fail = { run: false, rm: false };
    let made = 0;
    const dir = mkdtempSync(join(tmpdir(), "helm-agent-join-"));
    const agent = createCloudAgentServer({
      region: host.region, agentToken: host.agentToken, stateDir: join(dir, "state"), podsRootDir: join(dir, "pods"), log: () => {},
      runtime: {
        async ensure({ containerName, hubApiKey }: EnsureContainerInput) {
          const old = containers.get(containerName);
          if (old) { old.running = true; return; }
          made++;
          containers.set(containerName, { key: hubApiKey, running: !fail.run });
          if (fail.run) throw new Error("docker run failed: port is already allocated");
        },
        async restart() {},
        async stop() {},
        async remove(name) { if (fail.rm) throw new Error("docker rm failed: device is busy"); containers.delete(name); },
        async inspectStatus(name) { const at = containers.get(name); return at ? at.running ? "running" : "stopped" : "missing"; },
      },
    });
    agents.push({ agent, dir });
    return { agent, containers, fail, made: () => made };
  }
  const agents: { agent: ReturnType<typeof createCloudAgentServer>; dir: string }[] = [];
  afterEach(async () => { for (const { agent, dir } of agents.splice(0)) { await agent.close(); rmSync(dir, { recursive: true, force: true }); } });

  test("a try that left a container behind does not leave it with a key that is over", async () => {
    const { agent, containers, fail, made } = startAgent();
    fail.run = true;
    const hub = startHub(async (req) => agent.fetch(req));
    const sam = await createUser(hub, "sam@acme.test");
    await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host });
    const status = () => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status;
    await call(hub, "GET", "/api/me", { key: sam.key });
    await until(() => status() === "error");
    const [first] = [...containers.values()].map((each) => each.key);

    fail.run = false;
    startCloudPod(hub.ctx, hub.store.getUser(sam.userId)!, {}, Date.now() + 11 * 60_000);
    // A phone that joins at the same moment waits for the same start.
    expect((await call(hub, "POST", "/api/cloud/pod/ensure", { key: sam.key, body: {} })).status).toBe(200);
    expect(status()).toBe("running");
    expect(made()).toBe(2);
    const [{ key, running }] = [...containers.values()] as [{ key: string; running: boolean }];
    expect(running).toBe(true);
    expect((await call(hub, "GET", "/api/me", { key })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { key: first! })).status).toBe(401);
  });

  test("a container that could not be removed stays on the list and keeps working, until it is replaced or its server is given up", async () => {
    const { agent, containers, fail } = startAgent();
    let down = false;
    const hub = startHub(async (req) => { if (down) throw new Error("Unable to connect"); return agent.fetch(req); });
    const sam = await createUser(hub, "sam@acme.test");
    const { id: hostId } = (await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host })).json.host;
    const ensure = () => call(hub, "POST", "/api/cloud/pod/ensure", { key: sam.key, body: {} });
    const remove = () => call(hub, "DELETE", `/api/admin/cloud/pods/${sam.userId}`, { key: hub.adminKey });
    const inside = () => [...containers.values()].map((each) => each.key);
    const works = async (key: string) => (await call(hub, "GET", "/api/me", { key })).status === 200;
    expect((await ensure()).status).toBe(201);
    const [first] = inside();

    for (const why of ["docker rm failed", "Unable to connect"]) {
      down = why === "Unable to connect";
      fail.rm = !down;
      const answer = await remove();
      expect(answer.status).toBe(502);
      expect(answer.json.error).toContain("The container was not removed and may still run.");
      expect(answer.json.error).toContain(why);
      expect(hub.store.syncCloud.getCloudPodByUser(sam.userId)).toMatchObject({ status: "error", lastError: answer.json.error });
      expect(await works(first!)).toBe(true);
      // Nothing brings it back against the admin's wish.
      startCloudPod(hub.ctx, hub.store.getUser(sam.userId)!, {}, Date.now() + 11 * 60_000);
      expect(hub.ctx.ensuringPods.size).toBe(0);
    }

    down = false;
    expect((await ensure()).json.pod.status).toBe("running");
    const [second] = inside();
    expect(inside()).toHaveLength(1);
    expect([await works(first!), await works(second!)]).toEqual([false, true]);

    // A server that is gone for good can be given up. If it comes back, its old container is not taken for a new one.
    down = true;
    expect((await remove()).status).toBe(502);
    await call(hub, "PATCH", `/api/admin/cloud/hosts/${hostId}`, { key: hub.adminKey, body: { enabled: false } });
    expect((await remove()).status).toBe(200);
    expect(hub.store.syncCloud.getCloudPodByUser(sam.userId)).toBeNull();
    expect(await works(second!)).toBe(false);
    down = false;
    await call(hub, "PATCH", `/api/admin/cloud/hosts/${hostId}`, { key: hub.adminKey, body: { enabled: true } });
    expect((await ensure()).status).toBe(201);
    expect(inside()).toHaveLength(1);
    expect(await works(inside()[0]!)).toBe(true);
  });

  test("a server that refuses does not hold anyone up, is asked again later, and no key is left behind", async () => {
    let full = true;
    const hub = startHub(async (req) => full && req.method === "POST" ? Response.json({ error: "disk full" }, { status: 500 }) : Response.json({ ok: true }));
    const sam = await createUser(hub, "sam@acme.test");
    await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host });
    expect((await call(hub, "GET", "/api/me", { key: sam.key })).status).toBe(200);
    await until(() => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status === "error");
    await call(hub, "GET", "/api/me", { key: sam.key });
    await Bun.sleep(20);
    const containerKeys = () => hub.store.listKeys(sam.userId).filter((key) => key.label.startsWith("cloud-pod-"));
    expect(containerKeys()).toHaveLength(1);

    full = false;
    startCloudPod(hub.ctx, hub.store.getUser(sam.userId)!, {}, Date.now() + 11 * 60_000);
    await until(() => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status === "running");
    expect(containerKeys().filter((key) => !key.revokedAt)).toHaveLength(1);
    expect(containerKeys()).toHaveLength(2);
  });
});
