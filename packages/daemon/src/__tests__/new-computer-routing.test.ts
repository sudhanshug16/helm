import { afterEach, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_MODEL, NOBODY, type AgentRun, type PodId } from "@helm/protocol";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
import { HarnessAccess, type Harness } from "../acp/access";
import { silentLogger } from "../util/log";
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
  const hub = createHubServer({ dataDir: join(work, "hub"), env: { HELM_RUN_TIMING: JSON.stringify(FAST) }, log: () => {} });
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
      && a.t.daemon.core.settings.get<{ harnesses: string[] } | null>(`run_pod.${a.podId}`, null) !== null,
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
    const hub = createHubServer({ dataDir: join(work, "hub"), env: { HELM_RUN_TIMING: JSON.stringify(FAST) }, log: () => {} });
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
    expect(run.error).toContain("Settings › Company");
    expect(run.error).toContain("company's AI accounts");
    expect(run.error).toContain("Settings › Computers");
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
    // Keep new-mac on its own logins so the missing local sign-in message (rather than the Hub's "no provider" message) is shown.
    await a.t.rpc("hub.configure", { config: { agentMode: "never" } });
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
    expect(run.error).toContain("Settings › Computers");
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

  test("a newly started computer that has not checked its tools yet does not claim a NOBODY schedule turn", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-nobody-startup-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const hub = createHubServer({ dataDir: join(work, "hub"), env: { HELM_RUN_TIMING: JSON.stringify(FAST) }, log: () => {} });
    hub.listen(0);
    cleanups.push(() => hub.close());
    const key = await makeMember(hub, { email: "owner@example.com", name: "Owner" });

    const mkPod = async (name: string, opts: { login?: Login; delayMs?: number; probe?: boolean }) => {
      const dir = join(work, name);
      mkdirSync(join(dir, "bin"), { recursive: true });
      mkdirSync(join(dir, "home"), { recursive: true });
      mkdirSync(join(dir, "data"), { recursive: true });
      installFakeCli(join(dir, "bin"), "agy");
      if (opts.login) setLogin(join(dir, "home"), "agy", opts.login);
      const t = await startDaemon({
        config: { podName: name, dataDir: join(dir, "data"), dbPath: join(dir, "data", "helm.db") },
        env: { PATH: join(dir, "bin"), HOME: join(dir, "home"), HUB_KEY: key, ...(opts.delayMs ? { FAKE_CLI_PROBE_DELAY_MS: String(opts.delayMs) } : {}) },
        probeHarnesses: opts.probe ?? true,
        runTiming: FAST,
      });
      cleanups.push(() => t.stop());
      await t.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true, syncData: true, cloudFolderEnabled: false } });
      return t;
    };

    const studio = await mkPod("studio", { login: "ok" });
    setAgentHarness(studio, "agy");
    await until(() => studio.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${studio.daemon.core.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"), 10_000);
    await studio.daemon.hubSync.syncNow();

    // New computer has a slow probe and is not signed in, yet it is placed first in the owner's order.
    const mac = await mkPod("new-mac", { delayMs: 800 });
    await until(() => mac.daemon.continuity.online().includes(studio.daemon.core.podId), 5_000);
    mac.daemon.core.setRunPlacement({ order: [mac.daemon.core.podId, studio.daemon.core.podId], off: [] });
    expect((mac.daemon as unknown as { harnessesChecked: boolean }).harnessesChecked).toBe(false);

    // Queue a NOBODY schedule turn right away while new-mac still has not finished probing.
    const chat = mac.daemon.core.createThread({ title: "Daily" });
    const trig = mac.daemon.core.saveTrigger({ name: "Daily", when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Report", threadId: chat.id });
    const run = mac.daemon.core.startOnce({
      threadId: chat.id, key: `${trig.id}@2027-01-01T09:00:00.000Z`, triggerId: trig.id,
      dueAt: new Date(Date.now() + 1_000).toISOString(), podId: NOBODY,
      message: { content: "Report", authorType: "system", authorId: trig.id, authorName: trig.name },
    })!;

    await until(() => runOn(studio, run.id)?.status === "completed", 12_000);
    expect(runOn(studio, run.id)).toMatchObject({ podId: studio.daemon.core.podId, status: "completed" });
    expect(repliesOf(studio, chat.id, run.id)).toEqual(["agy with its own login"]);
  }, 30_000);

  test("a NOBODY schedule turn claimed by a computer with expired sign-in moves once to a signed-in computer, and never bounces endlessly if both fail", async () => {
    // Case 1: new-mac has stale sign-in, studio is signed in -> moves once to studio and completes once.
    {
      const { a, b } = await startPair(
        { name: "new-mac", logins: { agy: "expired" } },
        { name: "studio", logins: { agy: "ok" } },
      );
      setAgentHarness(a.t, "agy");
      a.t.daemon.core.setRunPlacement({ order: [a.podId, b.podId], off: [] });
      await until(() =>
        a.t.daemon.continuity.online().includes(b.podId)
        && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp")
        && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"),
      12_000);
      const chat = a.t.daemon.core.createThread({ title: "Sched 1" });
      const trig = a.t.daemon.core.saveTrigger({ name: "Daily", when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Check", threadId: chat.id });
      const run = a.t.daemon.core.startOnce({
        threadId: chat.id, key: `${trig.id}@due1`, triggerId: trig.id,
        dueAt: new Date(Date.now() + 1_000).toISOString(), podId: NOBODY,
        message: { content: "Check", authorType: "system", authorId: trig.id, authorName: trig.name },
      })!;
      await until(() => runOn(a.t, run.id)?.status === "completed", 12_000);
      expect(runOn(a.t, run.id)).toMatchObject({ podId: b.podId, status: "completed" });
      expect(repliesOf(a.t, chat.id, run.id)).toEqual(["agy with its own login"]);
      expect(systemNotes(a.t, chat.id)).toContainEqual("Antigravity is not signed in on new-mac; moved this turn to studio.");
    }

    // Case 2: BOTH computers have expired sign-in -> hands off once (new-mac -> studio), then fails cleanly without bouncing back.
    {
      const { a, b } = await startPair(
        { name: "new-mac", logins: { agy: "expired" } },
        { name: "studio", logins: { agy: "expired" } },
      );
      setAgentHarness(a.t, "agy");
      a.t.daemon.core.setRunPlacement({ order: [a.podId, b.podId], off: [] });
      await until(() =>
        a.t.daemon.continuity.online().includes(b.podId)
        && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${a.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp")
        && a.t.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${b.podId}`, { harnesses: [] }).harnesses.includes("antigravity-acp"),
      12_000);
      const chat = a.t.daemon.core.createThread({ title: "Sched 2" });
      const trig = a.t.daemon.core.saveTrigger({ name: "Daily", when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Check", threadId: chat.id });
      const run = a.t.daemon.core.startOnce({
        threadId: chat.id, key: `${trig.id}@due2`, triggerId: trig.id,
        dueAt: new Date(Date.now() + 1_000).toISOString(), podId: NOBODY,
        message: { content: "Check", authorType: "system", authorId: trig.id, authorName: trig.name },
      })!;
      await until(() => runOn(a.t, run.id)?.status === "failed", 12_000);
      expect(runOn(a.t, run.id)).toMatchObject({ podId: b.podId, status: "failed" });
      expect(runOn(a.t, run.id)?.error).toContain("Antigravity is not signed in on studio");
      // Exactly one handoff note (new-mac -> studio), never bounced back to new-mac.
      const handoffs = systemNotes(a.t, chat.id).filter((n) => n.includes("moved this turn to"));
      expect(handoffs).toEqual(["Antigravity is not signed in on new-mac; moved this turn to studio."]);
    }
  }, 45_000);

  test("Antigravity sign-in probe runs at startup, on sign-in file change, after refusal, or hourly — and timeout keeps what was known", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-agy-probe-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const bin = join(work, "bin");
    const home = join(work, "home");
    const log = join(work, "probes.log");
    const modeFile = join(work, "mode");
    mkdirSync(bin);
    mkdirSync(home);
    // Tiny fake `agy` binary that logs every `acp` invocation and answers ok / auth_error / crash (simulating timeout/no answer).
    const agyScript = join(bin, "agy");
    writeFileSync(agyScript, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "probe\\n");
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode === "timeout") process.exit(2);
for await (const chunk of Bun.stdin.stream()) {
  for (const line of new TextDecoder().decode(chunk).split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    else if (msg.method === "session/new") {
      if (mode === "signed_out") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Antigravity (ACP) needs you to sign in first" } }));
      else console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));
    }
  }
}
`, { mode: 0o755 });

    const countProbes = () => (readFileSync(log, "utf8").match(/probe/g) ?? []).length;
    let clock = 1_000_000;
    const access = new HarnessAccess({
      env: { PATH: bin, HOME: home },
      clientVersion: "test",
      logger: silentLogger,
      now: () => clock,
    });
    cleanups.push(() => access.stop());

    // 1. Startup probe runs once and learns signed_in = true.
    writeFileSync(modeFile, "ok");
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(true);
    expect(countProbes()).toBe(1);

    // 2. Repeated harness checks within an hour do NOT re-probe `agy acp`.
    clock += 10 * 60_000;
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(true);
    clock += 45 * 60_000;
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(true);
    expect(countProbes()).toBe(1);

    // 3. After an hour, a probe that gives no answer (timeout/crash) keeps what was known (`true`).
    clock += 10 * 60_000; // total 65 min since startup
    writeFileSync(modeFile, "timeout");
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(true);
    expect(countProbes()).toBe(2);

    // 4. Changing an Antigravity sign-in file triggers an immediate re-probe.
    writeFileSync(modeFile, "signed_out");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), '{"updated":1}');
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(false);
    expect(countProbes()).toBe(3);

    // 5. While signed out, normal harness checks still do NOT re-probe every 2 min.
    clock += 5 * 60_000;
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(false);
    expect(countProbes()).toBe(3);

    // 6. After a refusal (`markRefused`), next refresh re-probes right away.
    writeFileSync(modeFile, "ok");
    access.markRefused("antigravity-acp");
    await access.refresh();
    expect(countProbes()).toBe(4);
    // Once refusal cooldown expires, the refreshed `true` result is active without another probe.
    clock += 11 * 60_000;
    expect((await access.refresh()).some((h) => h.preset === "antigravity-acp")).toBe(true);
    expect(countProbes()).toBe(4);
  }, 20_000);
});
