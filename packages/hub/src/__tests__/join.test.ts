/** Joining: the page an invite link opens, downloads, who has joined, and the container that starts by itself. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHubJoinLink, type HubPerson } from "@helm/protocol";
import { sweepAccounts } from "../accounts";
import { issueApiKey } from "../auth";
import { createCloudAgentServer } from "../cloud-agent/server";
import { startCloudPod } from "../cloud-start";
import type { FetchLike } from "../context";
import { createDownloads, RELEASES_PAGE, systemOf } from "../downloads";
import { createHubServer, type HubServer } from "../server";
import { FakePodman } from "./fake-podman";
import { acceptInvite, call, createUser } from "./helpers";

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

/** Runs the page's own script, as a browser does that opened `link`. */
async function openPage(hub: HubServer, link: string, ua = UA.mac) {
  const url = new URL(link), page = await call(hub, "GET", url.pathname, { headers: { "user-agent": ua } });
  const ids = [...page.text.matchAll(/ id="([\w-]+)"/g)].map((m) => m[1]!);
  type El = { textContent: string; href: string; value: string; hidden: boolean; disabled: boolean; dataset: Record<string, string | undefined>; listeners: Record<string, (ev: unknown) => unknown>; addEventListener(type: string, run: (ev: unknown) => unknown): void };
  const els = new Map(ids.map((id): [string, El] => [id, { textContent: "", href: "", value: id === "device" ? "Browser" : "", hidden: id !== "loading", disabled: false, dataset: { program: / data-program="(\w+)"/.exec(page.text)?.[1] }, listeners: {}, addEventListener(type, run) { this.listeners[type] = run; } }]));
  const stored = new Map<string, string>(), asked: [string, unknown][] = [];
  const script = page.text.split("<script>")[1]!.split("</script>")[0]!;
  new Function("document", "location", "fetch", "history", "sessionStorage", "navigator", script)(
    { getElementById: (id: string) => els.get(id) ?? null, addEventListener() {} }, { hash: url.hash, pathname: url.pathname, href: link },
    async (path: string, init: RequestInit) => { asked.push([path, JSON.parse(String(init.body))]); return hub.fetch(new Request(`http://hub.local${path}`, init)); },
    { replaceState() {} }, { setItem: (k: string, v: string) => stored.set(k, v) }, {},
  );
  const settle = () => Bun.sleep(20);
  await settle();
  return { page, asked, stored, text: (id: string) => els.get(id)!.textContent, href: (id: string) => els.get(id)!.href, shown: () => ["loading", "problem", "open", "done"].filter((id) => !els.get(id)!.hidden), submit: async () => { await els.get("here")!.listeners.submit!({ preventDefault() {} }); await settle(); } };
}
const invite = async (hub: HubServer, email: string, name?: string) => (await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email, name } })).json.invite.url as string;

describe("the page of an invite link", () => {
  test("names the Hub and the person, offers the right download, and opens Helm with the link", async () => {
    const hub = startHub(), link = await invite(hub, "sam@acme.test", "Sam"), { token } = parseHubJoinLink(link)!;
    const opened = await openPage(hub, link);
    expect(opened.page.text).toContain("Join hub.acme.test");
    expect(opened.page.text).toContain("Settings › Company");
    expect(opened.page.text).not.toContain("Settings, Helm Hub");
    expect(opened.page.text).toContain('href="download/mac"');
    expect(opened.shown()).toEqual(["open"]);
    expect(opened.text("who")).toBe("Sam (sam@acme.test)");
    expect(opened.text("link")).toBe(link);
    expect(parseHubJoinLink(opened.href("helm"))).toEqual(parseHubJoinLink(link));
    // Only read: a chat app that previews the link must not use it up. And the token is in no address the Hub sees.
    expect(opened.asked).toEqual([["/api/invites/read", { token }]]);
    expect(opened.page.text).not.toContain(token);
    expect(opened.page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(opened.page.headers.get("cache-control")).toBe("no-store");
    expect(opened.page.headers.get("content-security-policy")).toContain("default-src 'none'");

    // Somebody who only wants the dashboard signs this browser in.
    await opened.submit();
    expect(opened.shown()).toEqual(["done"]);
    expect((await call(hub, "GET", "/api/me", { key: opened.stored.get("helm-hub-key")! })).json.email).toBe("sam@acme.test");
    const again = await openPage(hub, link);
    expect([again.shown(), again.text("problem-text")]).toEqual([["problem"], expect.stringContaining("was already used on")]);
    expect((await openPage(hub, "https://hub.acme.test/join")).text("problem-text")).toContain("not complete");
  });

  test("each system gets what exists for it", async () => {
    const hub = startHub(), link = await invite(hub, "sam@acme.test");
    const linux = await openPage(hub, link, UA.linux);
    expect(linux.page.text).toContain('href="download/linux"');
    // In quotes that every shell knows, as a # can start a comment.
    expect(linux.text("cli")).toBe(`helm hub login "${link}"`);
    expect((await openPage(hub, link, UA.android)).page.text).toContain('href="download/android"');
    expect((await openPage(hub, link, UA.iphone)).page.text).toContain("no Helm download for iPhone");
    const windows = await openPage(hub, link, UA.windows);
    expect(windows.text("cli")).toBe(`helm hub login "${link}"`);
    expect(windows.page.text).toContain('href="download/windows"');
    expect(windows.page.text).toContain('href="download/windows-zip"');
    expect(windows.page.text).toContain("SmartScreen");
    const linuxArm = await openPage(hub, link, "Mozilla/5.0 (X11; Linux aarch64)");
    expect(linuxArm.page.text).toContain('href="download/linux-arm64"');
    expect(linuxArm.page.text).toContain('href="download/deb-arm64"');
    expect(systemOf("Mozilla/5.0 (X11; Linux aarch64)")).toBe("linux-arm64");
    expect(systemOf("Mozilla/5.0 (X11; Linux armv7l)")).toBe("other");
    expect(systemOf("")).toBe("other");
  });

  test("an invite and the person's own account name the same Hub, and another Hub is another one", async () => {
    const ids: string[][] = [];
    for (const hub of [startHub(), startHub()]) {
      const sam = await createUser(hub, "sam@acme.test");
      const me = async () => (await call(hub, "GET", "/api/me", { key: sam.key })).json.hubId as string;
      const { token } = parseHubJoinLink((await call(hub, "POST", "/api/me/invites", { key: sam.key })).json.invite.url)!;
      ids.push([await me(), (await call(hub, "POST", "/api/invites/read", { body: { token } })).json.hubId, await me()]);
    }
    expect(ids[0]![0]).toStartWith("hub_");
    expect(new Set(ids[0]).size).toBe(1);
    expect(new Set(ids[1]).size).toBe(1);
    expect(ids[0]![0]).not.toBe(ids[1]![0]!);
  });
});

describe("downloads", () => {
  const asset = (version: string, name: string) => ({ name, browser_download_url: `https://github.com/sudhanshug16/helm/releases/download/v${version}/${name}` });
  const releases = [
    { draft: true, assets: [asset("0.3.0", "Helm_0.3.0_aarch64.dmg")] },
    { assets: [asset("0.2.1", "Helm_0.2.1_amd64.AppImage"), asset("0.2.1", "Helm_0.2.1_amd64.AppImage.sha256"), asset("0.2.1", "Helm_0.2.1_aarch64.AppImage"), asset("0.2.1", "Helm_0.2.1_arm64.deb"), asset("0.2.1", "Helm_0.2.1_x64.exe"), asset("0.2.1", "Helm_0.2.1_x64.zip"), asset("0.2.1", "helm-android-0.2.1-sideload.apk")] },
    { assets: [asset("0.2.0", "Helm_0.2.0_aarch64.dmg"), asset("0.2.0", "Helm_0.2.0_amd64.AppImage"), { name: "Helm_0.2.0_amd64.deb", browser_download_url: "https://evil.example/x.deb" }] },
  ];

  test("go to the newest build of each system, asked for once", async () => {
    let asked = 0;
    const find = createDownloads(async () => { asked++; return Response.json(releases); });
    expect(await find("mac")).toEndWith("/v0.2.0/Helm_0.2.0_aarch64.dmg");
    expect(await find("linux")).toEndWith("/v0.2.1/Helm_0.2.1_amd64.AppImage");
    expect(await find("linux-arm64")).toEndWith("/v0.2.1/Helm_0.2.1_aarch64.AppImage");
    expect(await find("deb-arm64")).toEndWith("/v0.2.1/Helm_0.2.1_arm64.deb");
    expect(await find("windows")).toEndWith("/v0.2.1/Helm_0.2.1_x64.exe");
    expect(await find("windows-zip")).toEndWith("/v0.2.1/Helm_0.2.1_x64.zip");
    expect(await find("android")).toEndWith("/helm-android-0.2.1-sideload.apk");
    expect([await find("deb"), await find("constructor")]).toEqual([RELEASES_PAGE, RELEASES_PAGE]);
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
    await invite(hub, "new@acme.test", "Nia");
    expect((await call(hub, "GET", "/api/admin/people", { key: sam.key })).status).toBe(403);
    const log = (daysAgo: number, estimatedCostUsd: number) => hub.store.logUsage({
      userId: sam.userId, kind: "llm", provider: "anthropic", model: "m", inputTokens: 1, outputTokens: 1, audioSeconds: 0, estimatedCostUsd,
      createdAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    });
    log(1, 2); log(10, 5); log(40, 100);
    // The container of someone who never joined asks the Hub all day.
    const nia = hub.store.getUserByEmail("new@acme.test")!;
    await call(hub, "GET", "/api/me", { key: issueApiKey(hub.store, nia.id, "cloud-pod-ap-south-1", "cloud").key });

    const people = (await call(hub, "GET", "/api/admin/people", { key: hub.adminKey })).json.people as HubPerson[];
    const [s, n] = ["Sam", "Nia"].map((name) => people.find((person) => person.name === name)!);
    expect(s).toMatchObject({ spend7dUsd: 2, spend30dUsd: 7, requests30d: 2, role: "member", cloudPod: null });
    expect(s!.joinedAt).toBeString();
    expect(s!.lastSeenAt).toBeString();
    expect(n).toMatchObject({ joinedAt: null, lastSeenAt: null, lastAgentUseAt: null, spend30dUsd: 0 });
  });
});

describe("the always-on container", () => {
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };
  const host = { region: "ap-south-1", label: "Mumbai", endpointUrl: "http://agent.test:4300", agentToken: "agent-token-1" };

  test("starts by itself once an admin gives a server, and stays off when an admin removes it", async () => {
    const calls: string[] = [];
    const hub = startHub(async (req) => {
      const path = new URL(req.url).pathname;
      if (path !== "/agent/health") calls.push(`${req.method} ${path}`);
      return Response.json({ ok: true, maxPods: 5 });
    });
    const sam = await createUser(hub, "sam@acme.test");
    const me = () => call(hub, "GET", "/api/me", { key: sam.key });
    expect((await me()).status).toBe(200);
    await Bun.sleep(20);
    expect(calls).toEqual([]);

    expect((await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host })).status).toBe(201);
    await Promise.all([me(), me(), me()]);
    await until(() => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status === "running");
    const started = ["POST /agent/pods/ensure"];
    expect(calls).toEqual(started);
    expect((await me()).json.cloudPod.status).toBe("running");

    expect((await call(hub, "DELETE", `/api/admin/cloud/pods/${sam.userId}`, { key: hub.adminKey })).status).toBe(200);
    const keys = () => hub.store.listKeys(sam.userId).filter((key) => key.kind === "cloud" && !key.revokedAt);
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

  /** A server with the real agent, on a fake Podman. */
  function startAgent() {
    const podman = new FakePodman(), dir = mkdtempSync(join(tmpdir(), "helm-agent-join-"));
    const agent = createCloudAgentServer({
      region: host.region, agentToken: host.agentToken, stateDir: join(dir, "state"), podsRootDir: join(dir, "pods"), log: () => {}, podman: podman.run, startTimeoutMs: 1000, maxPods: 9, diskSpace: () => ({ free: 900e9, total: 1000e9 }),
      fetch: async () => Response.json({ activeRuns: 0 }),
    });
    agents.push({ agent, dir });
    const inside = () => [...podman.containers].filter(([name]) => !name.endsWith("-browser")).map(([, { running, env }]) => ({ running, key: /HELM_HUB_API_KEY=(\S+)/.exec(env)![1]! }));
    return { agent, podman, inside };
  }
  const agents: { agent: ReturnType<typeof createCloudAgentServer>; dir: string }[] = [];
  afterEach(async () => { for (const { agent, dir } of agents.splice(0)) { await agent.close(); rmSync(dir, { recursive: true, force: true }); } });

  test("a start that failed is tried again, with a container whose key works", async () => {
    const { agent, podman, inside } = startAgent();
    const hub = startHub(async (req) => agent.fetch(req));
    const sam = await createUser(hub, "sam@acme.test");
    podman.broken = sam.userId.toLowerCase();
    await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host });
    const status = () => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status;
    await call(hub, "GET", "/api/me", { key: sam.key });
    await until(() => status() === "error");

    podman.broken = "";
    startCloudPod(hub.ctx, hub.store.getUser(sam.userId)!, {}, Date.now() + 11 * 60_000);
    // A phone that joins at the same moment waits for the same start.
    expect((await call(hub, "POST", "/api/cloud/pod/ensure", { key: sam.key, body: {} })).status).toBe(200);
    expect(status()).toBe("running");
    expect(inside()).toMatchObject([{ running: true }]);
    expect((await call(hub, "GET", "/api/me", { key: inside()[0]!.key })).status).toBe(200);
  });

  test("a container that could not be removed stays on the list, and nothing brings it back until someone asks", async () => {
    const { agent, podman, inside } = startAgent();
    let down = false;
    const hub = startHub(async (req) => { if (down) throw new Error("Unable to connect"); return agent.fetch(req); });
    const sam = await createUser(hub, "sam@acme.test");
    await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host });
    const ensure = () => call(hub, "POST", "/api/cloud/pod/ensure", { key: sam.key, body: {} });
    const works = async (key: string) => (await call(hub, "GET", "/api/me", { key })).status === 200;
    expect((await ensure()).status).toBe(201);
    const first = inside()[0]!.key;

    down = true;
    const answer = await call(hub, "DELETE", `/api/admin/cloud/pods/${sam.userId}`, { key: hub.adminKey });
    expect([answer.status, answer.json.error]).toEqual([502, expect.stringContaining("Unable to connect")]);
    expect(hub.store.syncCloud.getCloudPodByUser(sam.userId)).toMatchObject({ status: "error", lastError: answer.json.error });
    expect(await works(first)).toBe(true);
    down = false;
    const runs = podman.did("run").length;
    startCloudPod(hub.ctx, hub.store.getUser(sam.userId)!, {}, Date.now() + 11 * 60_000);
    expect(hub.ctx.ensuringPods.size).toBe(0);
    expect((await call(hub, "GET", "/pods/me/health", { key: sam.key })).json).toEqual({ error: "An admin removed your always-on container." });
    // Nor does signing out a device, which gives other containers a new key and start.
    const phone = await acceptInvite(hub, (await call(hub, "POST", "/api/me/invites", { key: sam.key })).json.invite.url, "Phone");
    await call(hub, "DELETE", `/api/me/keys/${hub.store.listKeys(sam.userId).find((key) => key.label === "Phone")!.id}`, { key: sam.key });
    expect([await works(phone), await works(first)]).toEqual([false, false]);
    await sweepAccounts(hub.ctx);
    await until(() => inside()[0]!.running === false);
    expect(podman.did("run")).toHaveLength(runs);

    expect((await ensure()).json.pod.status).toBe("running");
    expect(inside()).toHaveLength(1);
    expect(await works(inside()[0]!.key)).toBe(true);
  });

  test("a server that refuses does not hold anyone up, is asked again later, and no key is left behind", async () => {
    let full = true;
    const hub = startHub(async (req) => full && req.method === "POST" ? Response.json({ error: "disk full" }, { status: 500 }) : Response.json({ ok: true, maxPods: 5 }));
    const sam = await createUser(hub, "sam@acme.test");
    await call(hub, "POST", "/api/admin/cloud/hosts", { key: hub.adminKey, body: host });
    expect((await call(hub, "GET", "/api/me", { key: sam.key })).status).toBe(200);
    await until(() => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status === "error");
    await call(hub, "GET", "/api/me", { key: sam.key });
    await Bun.sleep(20);
    const containerKeys = () => hub.store.listKeys(sam.userId).filter((key) => key.kind === "cloud");
    expect(containerKeys()).toHaveLength(1);

    full = false;
    startCloudPod(hub.ctx, hub.store.getUser(sam.userId)!, {}, Date.now() + 11 * 60_000);
    await until(() => hub.store.syncCloud.getCloudPodByUser(sam.userId)?.status === "running");
    expect(containerKeys().filter((key) => !key.revokedAt)).toHaveLength(1);
    expect(containerKeys()).toHaveLength(2);
  });
});
