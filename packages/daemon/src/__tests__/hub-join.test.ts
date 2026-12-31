/** Joining a Hub with a link: a real Hub behind a small fake of `/api/invites/*`, and real daemons. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubMasterTemplateInput } from "@helm/protocol";
import { createHubServer } from "../../../hub/src/server";
import { hubCliCredentialsPath, runHubCli } from "../hub/cli-hub";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const undo of cleanups.splice(0).reverse()) await undo(); });
afterAll(cleanupDirs);

const TEMPLATE: HubMasterTemplateInput = {
  version: "1.0.0", name: "Acme",
  mcpServers: [{ id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp", oauth: { enabled: true } }],
  memory: { workingBlocks: [{ id: "release", title: "guide:release", content: "# Release\nHow we release." }] },
  habits: [{ id: "plain", text: "Write to customers in plain language." }],
};

async function startHub() {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-join-"));
  const hub = createHubServer({ dataDir, dbPath: ":memory:", env: {}, log: () => {} });
  const admin = (method: string, path: string, body: unknown) =>
    hub.fetch(new Request(`http://hub.local${path}`, { method, headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  let accepted = 0;
  const token = "inviteToken_0123456789";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (!pathname.startsWith("/api/invites/")) return hub.fetch(req);
      if (accepted || !pathname.startsWith(`/api/invites/${token}`)) return Response.json({ error: "gone" }, { status: 410 });
      if (req.method === "GET") return Response.json({ hubName: "Acme", name: "Sam", email: "sam@acme.test", expiresAt: new Date(Date.now() + 60_000).toISOString() });
      accepted++;
      const { deviceName } = await req.json() as { deviceName: string };
      const made = await (await admin("POST", "/api/admin/users", { email: "sam@acme.test", name: "Sam", keyLabel: deviceName })).json() as { apiKey: { key: string } };
      return Response.json({ hubUrl: "https://somewhere-else.example", key: made.apiKey.key });
    },
  });
  hub.ctx.publicUrl = `http://127.0.0.1:${server.port}`;
  cleanups.push(async () => { await server.stop(true); await hub.close(); rmSync(dataDir, { recursive: true, force: true }); });
  expect((await admin("PUT", "/api/admin/template", TEMPLATE)).status).toBe(200);
  return { hub, url: hub.ctx.publicUrl, link: `${hub.ctx.publicUrl}/join/${token}`, accepted: () => accepted };
}
async function computer(): Promise<TestDaemon> {
  const daemon = await startDaemon();
  cleanups.push(() => daemon.stop());
  return daemon;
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
});
