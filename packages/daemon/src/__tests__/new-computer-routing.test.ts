import { afterEach, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_MODEL, helmAgentTemplate, type AcpPreset, type AgentRun, type PodId } from "@helm/protocol";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
import type { Harness } from "../acp/access";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";
import { installFakeCli, makeMember } from "./hub-helper";

type Tool = "agy" | "claude" | "codex" | "gemini" | "opencode";
type Login = "ok" | "expired" | "none" | "started-expired";

const PRESET: Record<Tool, Harness> = {
  agy: "antigravity-acp",
  claude: "claude-acp",
  codex: "codex-acp",
  gemini: "gemini-acp",
  opencode: "opencode",
};

const LABEL: Record<Tool, string> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
};

const ALL_TOOLS: readonly Tool[] = ["agy", "claude", "codex", "gemini", "opencode"];
const FAST = { beatMs: 120, idleBeatMs: 200, silentMs: 1_500, gapMs: 10_000 };

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

interface ComputerSpec {
  name: string;
  logins?: Partial<Record<Tool, Login>>;
  installed?: readonly Tool[];
  probeDelayMs?: number;
  probeHarnesses?: boolean;
}

function setLogin(home: string, tool: Tool, state: Login): void {
  writeFileSync(join(home, `${tool}-login`), state);
  if (tool === "gemini" && state !== "none") {
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "oauth_creds.json"), "{}");
  }
  if (tool === "opencode" && state !== "none") {
    const dir = join(home, ".local", "share", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api", key: "test" } }));
  }
}

async function startPair(first: ComputerSpec, second: ComputerSpec) {
  const work = mkdtempSync(join(tmpdir(), "helm-new-computer-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const hub = createHubServer({ dataDir: join(work, "hub"), env: {}, log: () => {} });
  hub.listen(0);
  cleanups.push(() => hub.close());
  const key = await makeMember(hub, { email: "owner@example.com", name: "Owner" });

  const boot = async (spec: ComputerSpec): Promise<{ t: TestDaemon; home: string; podId: PodId }> => {
    const dir = join(work, spec.name);
    const bin = join(dir, "bin");
    const home = join(dir, "home");
    const dataDir = join(dir, "data");
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    for (const tool of spec.installed ?? ALL_TOOLS) installFakeCli(bin, tool);
    for (const [tool, state] of Object.entries(spec.logins ?? {})) setLogin(home, tool as Tool, state as Login);
    const t = await startDaemon({
      config: { podName: spec.name, dataDir, dbPath: join(dataDir, "helm.db") },
      env: {
        PATH: bin,
        HOME: home,
        HUB_KEY: key,
        ...(spec.probeDelayMs ? { FAKE_CLI_PROBE_DELAY_MS: String(spec.probeDelayMs) } : {}),
      },
      probeHarnesses: spec.probeHarnesses ?? true,
      runTiming: FAST,
    });
    cleanups.push(() => t.stop());
    const cfg = await t.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true, syncData: true, cloudFolderEnabled: false } });
    expect(cfg.connected).toBe(true);
    return { t, home, podId: t.daemon.core.podId };
  };

  // Start the already-signed-in computer first so its capabilities are synced to the Hub.
  const b = await boot(second);
  const a = await boot(first);
  return { work, hub, a, b };
}

function setAgentHarness(t: TestDaemon, tool: Tool): void {
  const helm = t.daemon.core.getRole(t.daemon.core.getDefaultRoleId()!)!;
  t.daemon.core.upsertRole({
    id: helm.id,
    role: { ...helm, modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: PRESET[tool] } },
  });
}

function runOn(t: TestDaemon, runId: string): AgentRun | undefined {
  return t.daemon.core.runs.get(runId);
}

function repliesOf(t: TestDaemon, threadId: string, runId: string): string[] {
  return t.daemon.core.threads.transcript(threadId).filter((m) => m.runId === runId && m.authorType === "agent").map((m) => m.content);
}

function systemNotes(t: TestDaemon, threadId: string): string[] {
  return t.daemon.core.threads.transcript(threadId).filter((m) => m.authorType === "system").map((m) => m.content);
}

describe("two computers: routing when a harness is not signed in on a new computer", () => {
  test.each(ALL_TOOLS)("routes existing and brand-new chats to the signed-in computer for %s", async (tool) => {
    const { a, b } = await startPair(
      { name: "new-mac", logins: {} },
      { name: "studio", logins: { [tool]: "ok" } },
    );
    setAgentHarness(a.t, tool);
    // Wait for both computers' harness probes + run_pod sync + Hub presence.
    await until(() =>
      a.t.daemon.continuity.online().includes(b.podId)
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes(PRESET[tool])
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, null) !== null,
    12_000);
    expect(a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, { harnesses: [] }).harnesses).not.toContain(PRESET[tool]);

    // 1) Existing main chat
    const main = a.t.daemon.core.ensureRoleMainThread(a.t.daemon.core.getDefaultRoleId()!);
    const first = await a.t.rpc<{ runId: string }>("threads.send", { threadId: main.id, content: "Hello from existing chat" });
    await until(() => runOn(a.t, first.runId)?.status === "completed", 12_000);
    expect(runOn(a.t, first.runId)?.podId).toBe(b.podId);
    expect(repliesOf(a.t, main.id, first.runId)).toEqual([`${tool} with its own login`]);

    // 2) Brand-new chat
    const created = await a.t.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: "Brand new" });
    const brandNew = await a.t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Hello from brand new chat" });
    await until(() => runOn(a.t, brandNew.runId)?.status === "completed", 12_000);
    expect(runOn(a.t, brandNew.runId)?.podId).toBe(b.podId);
    expect(repliesOf(a.t, created.thread.id, brandNew.runId)).toEqual([`${tool} with its own login`]);
  }, 30_000);

  test("when helmd just started and has not finished checking tools yet, a brand-new chat still routes to the signed-in computer", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-startup-route-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const hub = createHubServer({ dataDir: join(work, "hub"), env: {}, log: () => {} });
    hub.listen(0);
    cleanups.push(() => hub.close());
    const key = await makeMember(hub, { email: "owner@example.com", name: "Owner" });

    // Start Studio first with agy signed in and ready.
    const studioDir = join(work, "studio");
    mkdirSync(join(studioDir, "bin"), { recursive: true });
    mkdirSync(join(studioDir, "home"), { recursive: true });
    mkdirSync(join(studioDir, "data"), { recursive: true });
    installFakeCli(join(studioDir, "bin"), "agy");
    setLogin(join(studioDir, "home"), "agy", "ok");
    const studio = await startDaemon({
      config: { podName: "studio", dataDir: join(studioDir, "data"), dbPath: join(studioDir, "data", "helm.db") },
      env: { PATH: join(studioDir, "bin"), HOME: join(studioDir, "home"), HUB_KEY: key },
      probeHarnesses: true,
      runTiming: FAST,
    });
    cleanups.push(() => studio.stop());
    await studio.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true, syncData: true, cloudFolderEnabled: false } });
    setAgentHarness(studio, "agy");
    await until(() => studio.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${studio.daemon.core.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"), 10_000);
    await studio.daemon.hubSync.syncNow();

    // Start new-mac with a slow agy probe (not signed in), so harnessesChecked is STILL false when the user writes!
    const macDir = join(work, "new-mac");
    mkdirSync(join(macDir, "bin"), { recursive: true });
    mkdirSync(join(macDir, "home"), { recursive: true });
    mkdirSync(join(macDir, "data"), { recursive: true });
    installFakeCli(join(macDir, "bin"), "agy");
    const mac = await startDaemon({
      config: { podName: "new-mac", dataDir: join(macDir, "data"), dbPath: join(macDir, "data", "helm.db") },
      env: { PATH: join(macDir, "bin"), HOME: join(macDir, "home"), HUB_KEY: key, FAKE_CLI_PROBE_DELAY_MS: "700" },
      probeHarnesses: true,
      runTiming: FAST,
    });
    cleanups.push(() => mac.stop());
    await mac.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true, syncData: true, cloudFolderEnabled: false } });
    // Sync studio's role and run_pod into new-mac while new-mac's own harness probe is still running!
    await until(() =>
      mac.daemon.continuity.online().includes(studio.daemon.core.podId)
      && mac.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${studio.daemon.core.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"),
    5_000);
    expect((mac.daemon as unknown as { harnessesChecked: boolean }).harnessesChecked).toBe(false);

    // Send a brand-new chat IMMEDIATELY while helmd still doesn't know whether agy is signed in here!
    const created = await mac.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: "Immediate chat" });
    const sent = await mac.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "First message right after startup" });
    await until(() => runOn(mac, sent.runId)?.status === "completed", 12_000);
    expect(runOn(mac, sent.runId)?.podId).toBe(studio.daemon.core.podId);
    expect(repliesOf(mac, created.thread.id, sent.runId)).toEqual(["agy with its own login"]);
  }, 30_000);

  test.each(ALL_TOOLS)("when sign-in turns out to be missing as the turn begins (%s), moves to the signed-in computer and says so in the chat", async (tool) => {
    // new-mac appears signed in during startup probe (`expired`), but fails login as soon as the turn begins (nothing done yet).
    const { a, b } = await startPair(
      { name: "new-mac", logins: { [tool]: "expired" } },
      { name: "studio", logins: { [tool]: "ok" } },
    );
    setAgentHarness(a.t, tool);
    await until(() =>
      a.t.daemon.continuity.online().includes(b.podId)
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, { harnesses: [] }).harnesses.includes(PRESET[tool])
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes(PRESET[tool]),
    12_000);

    const created = await a.t.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: `Fallback ${tool}` });
    const sent = await a.t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Please help" });
    await until(() => runOn(a.t, sent.runId)?.status === "completed", 12_000);

    // Run moved from new-mac (epoch 1) to studio (epoch 2) and completed there.
    expect(runOn(a.t, sent.runId)).toMatchObject({ podId: b.podId, epoch: 2, status: "completed" });
    expect(repliesOf(a.t, created.thread.id, sent.runId)).toEqual([`${tool} with its own login`]);
    // And the chat says why it moved!
    const notes = systemNotes(a.t, created.thread.id);
    expect(notes).toContainEqual(`${LABEL[tool]} is not signed in on new-mac; moved this turn to studio.`);
    // Next turn goes straight to studio at epoch 1 because new-mac stopped advertising the harness.
    const next = await a.t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Second message" });
    await until(() => runOn(a.t, next.runId)?.status === "completed", 12_000);
    expect(runOn(a.t, next.runId)).toMatchObject({ podId: b.podId, epoch: 1 });
  }, 30_000);

  test("if work already started before a login error, the turn does not move or repeat on another computer", async () => {
    const { a, b } = await startPair(
      { name: "new-mac", logins: { agy: "started-expired" } },
      { name: "studio", logins: { agy: "ok" } },
    );
    setAgentHarness(a.t, "agy");
    await until(() =>
      a.t.daemon.continuity.online().includes(b.podId)
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp")
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"),
    12_000);

    const created = await a.t.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: "Already started" });
    const sent = await a.t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Do work" });
    await until(() => runOn(a.t, sent.runId)?.status === "failed", 12_000);
    expect(runOn(a.t, sent.runId)?.podId).toBe(a.podId);
    expect(systemNotes(a.t, created.thread.id)).toEqual([]);
  }, 20_000);

  test.each(ALL_TOOLS)("when no computer can run %s, the error names the tool, the computer, and Helm Settings (not the harness's own words)", async (tool) => {
    const work = mkdtempSync(join(tmpdir(), `helm-no-login-${tool}-`));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const bin = join(work, "bin");
    const home = join(work, "home");
    const dataDir = join(work, "data");
    mkdirSync(bin);
    mkdirSync(home);
    mkdirSync(dataDir);
    installFakeCli(bin, tool);
    // Signed out (or expired without Hub).
    if (tool === "claude" || tool === "codex" || tool === "gemini") setLogin(home, tool, "expired");
    const t = await startDaemon({
      config: { podName: "mac-mini", dataDir, dbPath: join(dataDir, "helm.db") },
      env: { PATH: bin, HOME: home },
      probeHarnesses: false,
      runTiming: FAST,
    });
    cleanups.push(() => t.stop());
    setAgentHarness(t, tool);

    const created = await t.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: `No login ${tool}` });
    const sent = await t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Hello" });
    const run = await t.daemon.runtime.waitForRun(sent.runId);
    expect(run.status).toBe("failed");
    expect(run.error).toContain(LABEL[tool]);
    expect(run.error).toContain("mac-mini");
    expect(run.error).toContain("Settings › Helm Hub");
    expect(run.error).toContain("Hub's AI accounts");
    expect(run.error).toContain("Settings › Pods & Mesh");
    expect(run.error).not.toContain("run it once in a terminal");
    expect(run.error).not.toContain("codex login");
    expect(run.error).not.toContain("/login");
    expect(run.error).not.toContain("ProviderAuthError");
  }, 20_000);

  test("a chat pinned to a computer without sign-in stays there and says how to fix it or pick another computer under Run on", async () => {
    const { a, b } = await startPair(
      { name: "new-mac", logins: {} },
      { name: "studio", logins: { agy: "ok" } },
    );
    setAgentHarness(a.t, "agy");
    await until(() =>
      a.t.daemon.continuity.online().includes(b.podId)
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"),
    12_000);

    const created = await a.t.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: "Pinned", pinnedPodId: a.podId });
    const sent = await a.t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Hello" });
    const run = await a.t.daemon.runtime.waitForRun(sent.runId);
    expect(run.status).toBe("failed");
    expect(run.podId).toBe(a.podId);
    expect(run.error).toContain("Antigravity is not signed in on new-mac");
    expect(run.error).toContain("kept on new-mac");
    expect(run.error).toContain("Run on");
    expect(run.error).toContain("Settings › Pods & Mesh");
  }, 20_000);

  test("an empty opencode auth.json is treated as signed out and routes to the signed-in computer", async () => {
    const { a, b } = await startPair(
      { name: "new-mac", logins: {} },
      { name: "studio", logins: { opencode: "ok" } },
    );
    // Simulate a logged-out opencode leaving an empty `{}` auth.json on disk.
    const ocDir = join(a.home, ".local", "share", "opencode");
    mkdirSync(ocDir, { recursive: true });
    writeFileSync(join(ocDir, "auth.json"), "{}\n");
    await (a.t.daemon as unknown as { checkHarnesses(): Promise<void> }).checkHarnesses();
    setAgentHarness(a.t, "opencode");
    await until(() =>
      a.t.daemon.continuity.online().includes(b.podId)
      && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes("opencode"),
    12_000);
    expect(a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, { harnesses: [] }).harnesses).not.toContain("opencode");
    const created = await a.t.rpc<{ thread: { id: string } }>("threads.create", { kind: "side_chat", title: "Empty auth.json" });
    const sent = await a.t.rpc<{ runId: string }>("threads.send", { threadId: created.thread.id, content: "Hello" });
    await until(() => runOn(a.t, sent.runId)?.status === "completed", 12_000);
    expect(runOn(a.t, sent.runId)?.podId).toBe(b.podId);
  }, 20_000);
});
