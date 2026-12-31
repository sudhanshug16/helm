/** Joining a Hub with a link: a real Hub behind a small fake of `/api/invites/*`, and real daemons. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubMasterTemplateInput } from "@helm/protocol";
import { issueApiKey, sha256Hex } from "../../../hub/src/auth";
import { hubId } from "../../../hub/src/context";
import { createHubServer } from "../../../hub/src/server";
import { HubClient } from "../hub/client";
import { hubCliCredentialsPath, runHubCli } from "../hub/cli-hub";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const undo of cleanups.splice(0).reverse()) await undo(); });
afterAll(cleanupDirs);

const TEMPLATE: HubMasterTemplateInput = {
  version: "1.0.0", name: "Acme",
  mcpServers: [{ id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp", oauth: { enabled: true } }],
  memory: { workingBlocks: [{ id: "release", title: "guide:release", content: "# Release\nHow we release." }] },
  habits: [{ id: "plain", text: "Write to customers in plain language." }],
};

/** A Hub with invites for Sam (`link`, once) and for whoever `inviteFor` names. */
async function startHub() {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-join-"));
  const hub = createHubServer({ dataDir, dbPath: ":memory:", env: {}, log: () => {} });
  const admin = (method: string, path: string, body: unknown) =>
    hub.fetch(new Request(`http://hub.local${path}`, { method, headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  let accepted = 0;
  const token = "inviteToken_0123456789";
  const invites = new Map([[token, { name: "Sam", email: "sam@acme.test" }]]);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (!pathname.startsWith("/api/invites/")) return hub.fetch(req);
      const asked = pathname.split("/")[3]!, person = invites.get(asked);
      if (!person) return Response.json({ error: "gone" }, { status: 410 });
      if (req.method === "GET") return Response.json({ hubId: hubId(hub.ctx), hubName: "Acme", ...person, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      accepted++;
      invites.delete(asked);
      const { deviceName } = await req.json() as { deviceName: string };
      const user = hub.store.getUserByEmail(person.email) ?? hub.store.createUser({ ...person, role: "member", allowedProviders: [], monthlyTokenLimit: null });
      return Response.json({ hubUrl: "https://somewhere-else.example", key: issueApiKey(hub.store, user.id, deviceName).key });
    },
  });
  hub.ctx.publicUrl = `http://127.0.0.1:${server.port}`;
  cleanups.push(async () => { await server.stop(true); await hub.close(); rmSync(dataDir, { recursive: true, force: true }); });
  expect((await admin("PUT", "/api/admin/template", TEMPLATE)).status).toBe(200);
  const inviteFor = (name: string) => {
    const next = `${name}Token_0123456789`;
    invites.set(next, { name, email: `${name.toLowerCase()}@acme.test` });
    return `${hub.ctx.publicUrl}/join/${next}`;
  };
  return { hub, url: hub.ctx.publicUrl, link: `${hub.ctx.publicUrl}/join/${token}`, inviteFor, accepted: () => accepted };
}
/** `dataDir`: keeps its files there, as the installed helmd does. */
async function computer(fetch?: typeof globalThis.fetch, dataDir?: string): Promise<TestDaemon> {
  const files = mkdtempSync(join(tmpdir(), "helm-join-files-"));
  cleanups.push(() => rmSync(files, { recursive: true, force: true }));
  const daemon = await startDaemon({ env: { HELM_CLOUD_WORKSPACE_DIR: files }, ...(fetch ? { fetch } : {}), ...(dataDir ? { config: { dataDir, dbPath: join(dataDir, "helm.db") } } : {}) });
  const { stop } = daemon;
  let stopped: Promise<void> | undefined;
  daemon.stop = () => (stopped ??= stop());
  cleanups.push(daemon.stop);
  return daemon;
}
/** `helm hub login` on a computer, with its own home folder. `pod`: the helmd that runs there. */
function terminal(answer?: string) {
  const homeDir = mkdtempSync(join(tmpdir(), "helm-cli-join-"));
  cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
  const dataDir = join(homeDir, ".helm");
  const lines: string[] = [], asked: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const login = (args: string[], pod?: TestDaemon) => runHubCli(["login", ...args], {
    homeDir, dataDir, env: {}, daemonUrl: pod?.url ?? null, daemonToken: OWNER_TOKEN, stdout: say, stderr: say,
    ...(answer === undefined ? {} : { promptLine: async (text: string) => { asked.push(text); return answer; } }),
  });
  return { dataDir, login, asked, file: join(dataDir, "hub-cli.json"), text: () => lines.join("\n") };
}

describe("joining a Hub with a link", () => {
  test("a new computer connects and gets what the company set up; a second one joins with a device link", async () => {
    const { url, link, accepted, hub } = await startHub();
    const first = await computer();
    expect(await first.rpc("hub.invite", { link })).toMatchObject({ hubName: "Acme", name: "Sam", email: "sam@acme.test", hubUrl: url });
    expect(accepted()).toBe(0);
    expect((await first.rpc("hub.status")).configured).toBe(false);

    const status = await first.rpc("hub.join", { link });
    expect(status).toMatchObject({ configured: true, connected: true, identity: { email: "sam@acme.test" } });
    // The Hub the person agreed to, whatever the answer says.
    expect(status.url).toBe(url);
    expect(JSON.stringify(status)).not.toContain("hk_");
    expect((await first.rpc("habits.list")).habits.map((habit: { contextSummary: string }) => habit.contextSummary)).toEqual(["Write to customers in plain language."]);
    expect(first.daemon.core.skills.getBySlug("release")?.body).toContain("How we release.");

    hub.store.createProvider({ slug: "claude", name: "Claude Team", type: "claude" });
    const list = await first.rpc("hub.template.get");
    expect(list).toMatchObject({ appliedVersion: "1.0.0", agents: ["Claude Team"], error: null });
    expect(list.checklist).toMatchObject([{ kind: "mcp", refId: "tracker", done: false, title: "Sign in to Tracker" }]);

    const device = await first.rpc("hub.deviceLink");
    expect(device.url).toStartWith(`${url}/join/device/`);
    const second = await computer();
    expect(await second.rpc("hub.join", { link: device.url })).toMatchObject({ connected: true, identity: { email: "sam@acme.test" } });
    // The same row on both, so syncing them never shows the habit twice.
    const ids = await Promise.all([first, second].map(async (pod) => (await pod.rpc("habits.list")).habits.map((habit: { id: string }) => habit.id)));
    expect(ids[0]).toHaveLength(1);
    expect(ids[1]).toEqual(ids[0]);
  }, 30_000);

  test("a used or wrong link changes nothing", async () => {
    const { link } = await startHub();
    const pod = await computer();
    await pod.rpc("hub.join", { link });
    const other = await computer();
    expect((await other.rpcRaw("hub.join", { link })).body).toMatchObject({ ok: false, error: { code: "unavailable", message: "This link no longer works. Ask for a new one." } });
    expect((await other.rpcRaw("hub.join", { link: "https://example.com/" })).body).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect((await other.rpc("hub.status")).configured).toBe(false);
    expect(other.daemon.secrets.has("hub_api_key")).toBe(false);
  }, 30_000);

  test("a link of someone else on the same Hub is refused before it is used, also after a restart and from the command line", async () => {
    const { link, inviteFor, accepted, hub } = await startHub();
    const sams = await computer();
    await sams.rpc("hub.join", { link });
    const bobs = inviteFor("Bob");
    // What this Helm knows of its account when the Hub signed it out, or it just started.
    (sams.daemon.hubClient as unknown as { identityCache: null }).identityCache = null;
    for (const method of ["hub.invite", "hub.join"]) {
      const { body } = await sams.rpcRaw(method, { link: bobs });
      expect(body).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringContaining("This link is for bob@acme.test, but this Helm holds the chats and secrets of sam@acme.test.") } });
    }
    const cli = terminal("yes");
    expect(await cli.login([bobs, "--yes"], sams)).not.toBe(0);
    expect(cli.text()).toContain("holds the chats and secrets of sam@acme.test");
    expect(accepted()).toBe(1);
    expect(hub.store.getUserByEmail("bob@acme.test")).toBeNull();
    // Sam's own link still works, for example after this computer was signed out.
    expect(await sams.rpc("hub.join", { link: inviteFor("Sam") })).toMatchObject({ connected: true, identity: { email: "sam@acme.test" } });
  }, 30_000);

  test("another way to write the address of the same Hub does not get around that", async () => {
    const { link, url, inviteFor, accepted } = await startHub();
    // One Hub that answers on http and https, at its names and ports, with and without the dot.
    const asked: string[] = [];
    const sams = await computer(((input: string, init?: RequestInit) => {
      const at = new URL(input);
      if (!/^(hub\.acme\.test\.?|10\.1\.2\.3|acme-hub)$/.test(at.hostname)) return fetch(input, init);
      asked.push(at.origin);
      return fetch(`${url}${at.pathname.replace(/^\/+/, "/")}${at.search}`, init);
    }) as typeof fetch);
    const at = (base: string, to: string) => to.replace(url, base);
    await sams.rpc("hub.join", { link: at("https://hub.acme.test", link) });
    const key = sams.daemon.secrets.resolveRef("secret:hub_api_key");
    const bobs = inviteFor("Bob");
    const refused = async (to: string, why: string) => {
      for (const method of ["hub.invite", "hub.join"]) {
        expect((await sams.rpcRaw(method, { link: to })).body).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringContaining(why) } });
      }
    };
    for (const base of ["https://hub.acme.test", "https://hub.acme.test.", "https://hub.acme.test/", "https://HUB.acme.test:443", "https://hub.acme.test:8443", "https://hub.acme.test.:8443", "https://10.1.2.3", "https://acme-hub:4343",
      // Another name over http: only the Hub can tell that it is the same one.
      "http://10.1.2.3:4343", "http://acme-hub"]) await refused(at(base, bobs), "This link is for bob@acme.test");
    // Not even their own link takes this computer from https to http, and nothing is asked over http at the Hub's name.
    const own = inviteFor("Sam");
    for (const base of ["http://hub.acme.test", "http://hub.acme.test:4343", "http://hub.acme.test.:4343"]) for (const to of [bobs, own]) await refused(at(base, to), "This link starts with http://");
    expect(asked.filter((origin) => origin.startsWith("http://hub."))).toEqual([]);
    await refused(at("http://10.1.2.3:4343", own), "This link starts with http://");
    // The command the join page tells people to run stops too, and does not use the link up.
    const cli = terminal("yes");
    expect(await cli.login([at("http://hub.acme.test:4343", bobs), "--yes"], sams)).not.toBe(0);
    expect(cli.text()).toContain("This link starts with http://");
    expect(existsSync(cli.file)).toBe(false);
    expect(accepted()).toBe(1);
    expect(sams.daemon.secrets.resolveRef("secret:hub_api_key")).toBe(key);
    expect(await sams.rpc("hub.status")).toMatchObject({ url: "https://hub.acme.test", connected: true, identity: { email: "sam@acme.test" } });
    // Their own link at another https address is nothing to warn about.
    const other = at("https://hub.acme.test:8443", own);
    expect(await sams.rpc("hub.invite", { link: other })).toMatchObject({ leaves: null });
    expect(await sams.rpc("hub.join", { link: other })).toMatchObject({ url: "https://hub.acme.test:8443", connected: true });
  }, 30_000);

  test("a Hub that takes the link and then does not answer has this computer's account all the same", async () => {
    const { link, inviteFor } = await startHub();
    let down = false;
    const pod = await computer(((input: string, init?: RequestInit) => down && new URL(input).pathname === "/api/me" ? Promise.reject(new Error("down")) : fetch(input, init)) as typeof fetch);
    down = true;
    expect(await pod.rpc("hub.join", { link })).toMatchObject({ configured: true, connected: false });
    expect((await pod.rpcRaw("hub.invite", { link: inviteFor("Bob") })).body).toMatchObject({ ok: false, error: { code: "conflict" } });
  }, 30_000);

  test("a computer that knows only the address of its Hub says that it leaves it", async () => {
    const { link } = await startHub();
    const pod = await computer(((input: string, init?: RequestInit) => new URL(input).hostname === "old.example" ? Promise.reject(new Error("down")) : fetch(input, init)) as typeof fetch);
    pod.daemon.secrets.set("hub_api_key", "hk_old");
    await pod.rpc("hub.configure", { config: { url: "https://old.example", enabled: true } });
    expect(await pod.rpc("hub.invite", { link })).toMatchObject({ leaves: { url: "https://old.example", email: "" } });
  }, 30_000);

  test("each computer keeps its own key when they sync, so one can be signed out", async () => {
    const { link, hub } = await startHub();
    const [first, second] = [await computer(), await computer()];
    await first.rpc("hub.join", { link });
    await second.rpc("hub.join", { link: (await first.rpc("hub.deviceLink")).url });
    first.daemon.secrets.set("goes_along", "yes");
    for (const pod of [first, second, first]) await pod.daemon.hubSync.syncNow();
    expect(second.daemon.secrets.resolveRef("secret:goes_along")).toBe("yes");
    const [mine, lost] = [first, second].map((pod) => pod.daemon.secrets.resolveRef("secret:hub_api_key")!);
    expect(mine).not.toBe(lost);
    hub.store.revokeKey(hub.store.findActiveKeyByHash(sha256Hex(lost!))!.id);
    await Promise.all([first, second].map((pod) => pod.daemon.hubClient.refreshIdentity()));
    expect([first, second].map((pod) => pod.daemon.hubClient.isConnected)).toEqual([true, false]);
  }, 30_000);

  test("a computer that moves to another Hub leaves the keys of the old account behind", async () => {
    const [old, next] = [await startHub(), await startHub()];
    const [moving, there] = [await computer(), await computer()];
    await moving.rpc("hub.join", { link: old.link });
    await moving.daemon.hubSync.syncNow();

    await there.rpc("hub.join", { link: next.link });
    there.daemon.secrets.set("tracker_login", "signed-in");
    await there.daemon.hubSync.syncNow();
    const link = next.inviteFor("Sam");
    // The same email, but another Hub.
    expect(await moving.rpc("hub.invite", { link })).toMatchObject({ leaves: { url: old.url, email: "sam@acme.test" } });
    await moving.rpc("hub.join", { link });
    expect((await moving.daemon.hubSync.syncNow()).secrets).toMatchObject({ merged: true });
    expect(moving.daemon.secrets.resolveRef("secret:tracker_login")).toBe("signed-in");
  }, 30_000);

  test("the first computer of an account on a new Hub does not bring the mesh token of the old account", async () => {
    const [old, next] = [await startHub(), await startHub()];
    const pod = await computer();
    const token = async (hub: typeof old) => {
      await pod.rpc("hub.join", { link: hub.link });
      return (await pod.daemon.hubSync.announceMesh())!.meshToken;
    };
    expect(await token(old)).not.toBe(await token(next));
  }, 30_000);

  test("a new container uses the key it was started with, not the one an earlier container stored", async () => {
    const { url } = await startHub();
    const pod = await computer();
    const start = (key: string) => {
      const client = new HubClient({ core: pod.daemon.core, secrets: pod.daemon.secrets });
      client.bootstrapFromEnv({ HELM_HUB_URL: url, HELM_HUB_API_KEY: key }, pod.daemon.secrets);
      return client.getActiveConnection()?.apiKey;
    };
    expect([start("hk_first"), start("hk_second")]).toEqual(["hk_first", "hk_second"]);
  });

  test("helm hub login takes the link", async () => {
    const { link, url } = await startHub();
    const homeDir = mkdtempSync(join(tmpdir(), "helm-cli-join-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    const deps = { homeDir, dataDir: join(homeDir, ".helm"), env: {}, daemonUrl: null, stdout: (line: string) => { lines.push(line); }, stderr: (line: string) => { lines.push(line); } };
    const lines: string[] = [];
    expect(await runHubCli(["login", link], deps)).toBe(0);
    expect(lines.join("\n")).toContain("Sam <sam@acme.test>");
    const file = hubCliCredentialsPath(deps);
    expect(existsSync(file)).toBe(true);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { url: string; apiKey: string };
    expect(saved.url).toBe(url);
    expect(saved.apiKey).toStartWith("hk_");
    expect(lines.join("\n")).not.toContain(saved.apiKey);
    expect(await runHubCli(["login", link], deps)).not.toBe(0);
    expect(lines.join("\n")).toContain("This link no longer works");
  });

  test("helm hub login lets a running helmd join, which takes what the company set up", async () => {
    const { link, url, accepted } = await startHub();
    const cli = terminal();
    const pod = await computer(undefined, cli.dataDir);
    expect(await cli.login([link], pod)).toBe(0);
    expect(accepted()).toBe(1);
    expect(cli.text()).toContain("Helm on this computer has joined.");
    expect(await pod.rpc("hub.status")).toMatchObject({ url, connected: true, identity: { email: "sam@acme.test" } });
    expect((await pod.rpc("hub.template.get")).appliedVersion).toBe("1.0.0");
    // One key for the computer, not two.
    expect(JSON.parse(readFileSync(cli.file, "utf8")).apiKey).toBe(pod.daemon.secrets.resolveRef("secret:hub_api_key"));
    expect(cli.text()).not.toContain("hk_");
  }, 30_000);

  test("helm hub login asks before it takes helmd to another account", async () => {
    const [old, next] = [await startHub(), await startHub()];
    const pod = await computer();
    await pod.rpc("hub.join", { link: old.link });
    const [script, no, yes] = [terminal(), terminal("no"), terminal("yes")];
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try { expect(await script.login([next.link], pod)).not.toBe(0); } finally { process.stdin.isTTY = tty; }
    expect(script.text()).toContain("Add --yes if you want this");
    expect(await no.login([next.link], pod)).not.toBe(0);
    expect(no.asked[0]).toContain(`This computer leaves ${new URL(old.url).host}, where you are sam@acme.test.`);
    expect(next.accepted()).toBe(0);
    expect((await pod.rpc("hub.status")).url).toBe(old.url);
    expect(await yes.login([next.link], pod)).toBe(0);
    expect((await pod.rpc("hub.status")).url).toBe(next.url);
  }, 30_000);

  test("a login from before helmd started brings the company's template, but no other account to chats that are here", async () => {
    const { link, inviteFor } = await startHub();
    const cli = terminal();
    expect(await cli.login([link])).toBe(0);
    expect(cli.text()).toContain("It connects when helmd starts");
    const first = await computer(undefined, cli.dataDir);
    for (let i = 0; i < 200 && !(await first.rpc("habits.list")).habits.length; i++) await Bun.sleep(10);
    expect((await first.rpc("hub.template.get")).appliedVersion).toBe("1.0.0");
    expect((await first.daemon.hubClient.refreshIdentity())?.email).toBe("sam@acme.test");

    await first.rpc("hub.configure", { config: { url: "", enabled: false } });
    await first.stop();
    expect(await cli.login([inviteFor("Bob")])).toBe(0);
    const again = await computer(undefined, cli.dataDir);
    expect((await again.rpc("hub.status")).url).toBe("");
    await again.stop();
    expect(await cli.login([inviteFor("Sam")])).toBe(0);
    expect((await (await computer(undefined, cli.dataDir)).rpc("hub.status")).configured).toBe(true);
  }, 30_000);
});
