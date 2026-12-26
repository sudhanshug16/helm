import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HubConfigSchema, newId, nowIso, type AgentId, type AgentRole, type HubStatus, type Task, type TaskId, type Thread, type ThreadId, helmAgentTemplate } from "@helm/protocol";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { DeepLinkQueue, deepLinkFromArgv, normalizeDeepLink, registerHelmProtocol } from "../../electron/deep-links";
import { CopyDebugLinkButton } from "../components/CopyDebugLinkButton";
import { copyChatDebugLink, hubUsable } from "../lib/chat-debug-link";
import { installDeepLinkBridge, routeDeepLink } from "../lib/deep-links";
import { useDeveloperMode } from "../lib/dev-mode";
import type { CallSystemFn } from "../lib/helm-client";
import { useHelmStore } from "../store/useHelmStore";
import { storeHarness } from "./helpers/store";

const HELM_ROLE = helmAgentTemplate();

const { renderState } = storeHarness();
afterEach(() => useDeveloperMode.getState().resetForTests());

const THREAD = "thr_01JABCDEFGHJKMNPQRSTVWXYZ0" as ThreadId;
const target = { kind: "thread", threadId: THREAD } as const;

function hub(over: { configured?: boolean; enabled?: boolean } = {}): HubStatus {
  return {
    configured: over.configured ?? true, connected: true, url: "https://hub.test", identity: null, lastSyncAt: null, lastEventPollAt: null,
    queuedEventsProcessed: 0, error: null, config: HubConfigSchema.parse({ url: "https://hub.test", enabled: over.enabled ?? true }),
  };
}

/** A fake pod: records calls, answers hub.status / debug.publishChat / debug.inspectChat. */
function fakePod(opts: { hub?: HubStatus | Error; publish?: Error } = {}) {
  const calls: string[] = [];
  const copied: string[] = [];
  const notices: string[] = [];
  const callSystem = (async (method: string) => {
    calls.push(method);
    if (method === "hub.status") {
      if (opts.hub instanceof Error) throw opts.hub;
      return opts.hub ?? hub({ configured: false });
    }
    if (method === "debug.publishChat") {
      if (opts.publish) throw opts.publish;
      return { uri: `helm://chat/thread/${THREAD}`, hubUrl: "https://hub.test/d/tok123", mdUrl: "https://hub.test/d/tok123.md", jsonUrl: "https://hub.test/d/tok123.json", token: "tok123", expiresAt: "2026-12-19T10:00:00.000Z" };
    }
    if (method === "debug.inspectChat") return { uri: `helm://chat/thread/${THREAD}`, snapshot: {}, markdown: "# Helm chat debug: x" };
    throw new Error(`unexpected ${method}`);
  }) as unknown as CallSystemFn;
  const deps = { callSystem, notify: (m: string) => notices.push(m), copy: async (text: string) => { copied.push(text); } };
  return { calls, copied, notices, deps };
}

describe("copyChatDebugLink", () => {
  test("primary click uploads to a configured Hub and copies the /d/<token> link", async () => {
    const pod = fakePod({ hub: hub() });
    const result = await copyChatDebugLink(target, "auto", pod.deps);
    expect(result).toMatchObject({ ok: true, copied: "hub", text: "https://hub.test/d/tok123" });
    expect(pod.calls).toEqual(["hub.status", "debug.publishChat"]);
    expect(pod.copied).toEqual(["https://hub.test/d/tok123"]);
    expect(pod.notices[0]).toContain("Copied Hub debug link");
  });

  test("primary click without a Hub (or with Hub disabled / unreadable) copies the local helm:// link", async () => {
    for (const status of [hub({ configured: false }), hub({ enabled: false }), new Error("offline")]) {
      const pod = fakePod({ hub: status });
      const result = await copyChatDebugLink(target, "auto", pod.deps);
      expect(result).toMatchObject({ ok: true, copied: "local", text: `helm://chat/thread/${THREAD}` });
      expect(pod.calls).not.toContain("debug.publishChat");
      expect(pod.notices[0]).toContain("Connect a Helm Hub");
    }
  });

  test("primary click falls back to the local link when the Hub upload fails", async () => {
    const pod = fakePod({ hub: hub(), publish: new Error("hub POST failed (502)") });
    const result = await copyChatDebugLink(target, "auto", pod.deps);
    expect(result).toMatchObject({ ok: true, copied: "local", error: "hub POST failed (502)" });
    expect(pod.copied).toEqual([`helm://chat/thread/${THREAD}`]);
    expect(pod.notices[0]).toBe("Hub upload failed (hub POST failed (502)). Copied the local helm:// link instead.");
  });

  test("menu: Hub link is explicit (no silent fallback), local link and Markdown report copy directly", async () => {
    const noHub = fakePod();
    expect(await copyChatDebugLink(target, "hub", noHub.deps)).toMatchObject({ ok: false, error: "hub_not_configured" });
    expect(noHub.copied).toEqual([]);
    expect(noHub.notices[0]).toContain("Settings → Hub");

    const failing = fakePod({ hub: hub(), publish: new Error("boom") });
    expect((await copyChatDebugLink(target, "hub", failing.deps)).ok).toBe(false);
    expect(failing.copied).toEqual([]);

    const local = fakePod();
    expect(await copyChatDebugLink({ kind: "studio", appId: "app_x", pageId: "pg_1" }, "local", local.deps)).toMatchObject({ copied: "local", text: "helm://chat/studio/app_x?page=pg_1" });
    expect(local.calls).toEqual([]);

    const md = fakePod();
    expect(await copyChatDebugLink(target, "markdown", md.deps)).toMatchObject({ ok: true, copied: "markdown", text: "# Helm chat debug: x" });
    expect(md.calls).toEqual(["debug.inspectChat"]);
    expect(md.notices[0]).toContain("Markdown");
  });

  test("clipboard failures are reported, not thrown", async () => {
    const pod = fakePod();
    const result = await copyChatDebugLink(target, "local", { ...pod.deps, copy: async () => { throw new Error("denied"); } });
    expect(result).toEqual({ ok: false, error: "clipboard" });
    expect(pod.notices).toEqual(["Couldn’t copy to the clipboard"]);
  });

  test("hubUsable needs a configured, enabled Hub", () => {
    expect(hubUsable(hub())).toBe(true);
    expect(hubUsable(hub({ enabled: false }))).toBe(false);
    expect(hubUsable(hub({ configured: false }))).toBe(false);
    expect(hubUsable(null)).toBe(false);
  });
});

describe("CopyDebugLinkButton", () => {
  test("returns nothing when Developer Mode is off; renders a compact icon button with an options chevron when on", () => {
    expect(renderToStaticMarkup(<CopyDebugLinkButton target={target} />)).toBe("");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<CopyDebugLinkButton target={target} />);
    expect(html).toContain('aria-label="Copy debug link"');
    expect(html).toContain('title="Copy debug link"');
    expect(html).toContain('aria-label="Debug link options"');
    expect(html).not.toContain('role="menu"');
    expect(renderToStaticMarkup(<CopyDebugLinkButton target={undefined} />)).toBe("");
  });

  test("menu offers Hub link, local link and Markdown report; Hub is disabled and explained without a Hub", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const off = renderToStaticMarkup(<CopyDebugLinkButton target={target} defaultOpen hubStatus={hub({ configured: false })} />);
    expect(off).toContain('role="menu"');
    for (const label of ["Copy Hub debug link", "Copy local helm:// link", "Copy debug report (Markdown)"]) expect(off).toContain(label);
    expect(off).toMatch(/<button type="button" role="menuitem"[^>]*disabled=""/);
    expect(off).toContain("Connect a Helm Hub in Settings → Hub");

    const on = renderToStaticMarkup(<CopyDebugLinkButton target={target} defaultOpen hubStatus={hub()} />);
    expect(on).not.toContain('disabled=""');
    expect(on).toContain("opens anywhere · 7 days");
  });
});

describe("chat headers carry the debug link", () => {
  const role: AgentRole = { ...HELM_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
  const base = { roleId: role.id, title: "Main", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } as const;

  test("Board task drawer header", () => {
    const taskId = newId("task") as TaskId;
    const taskThread = { ...base, id: newId("thread") as ThreadId, kind: "task_thread", taskId, title: "T-1" } as Thread;
    const task = {
      id: taskId, key: "T-1", title: "Ship it", description: "", status: "working", priority: "medium", labels: [], ownerRoleId: role.id,
      threadId: taskThread.id, createdAt: nowIso(), updatedAt: nowIso(),
    } as unknown as Task;
    renderState({ mode: "live", roles: [role], threads: [taskThread], tasks: [task], messages: {}, messageCursors: {}, breadcrumbs: {} });
    const offHtml = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(offHtml).not.toContain("data-copy-debug-link");
    // Only one divider (between prev/next and close), no orphaned debug-link divider.
    const offHeader = offHtml.match(/<header[^]*?<\/header>/)?.[0] ?? "";
    expect(offHeader.match(/w-px bg-line/g)?.length).toBe(1);

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(html).toContain(`data-copy-debug-link="helm://chat/thread/${taskThread.id}"`);
  });
});

describe("helm://chat deep links", () => {
  const thread = (over: Partial<Thread>): Thread => ({
    id: THREAD, roleId: "agt_00000000000000000000000001" as Thread["roleId"], title: "t", kind: "side_chat", status: "active",
    autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(), ...over,
  } as Thread);

  test("store routes threads to Agents, task threads to their Board task, Studio chats to the App", () => {
    useHelmStore.setState({ mode: "live", threads: [thread({})] });
    expect(useHelmStore.getState().openDeepLink(`helm://chat/thread/${THREAD}`)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: THREAD });

    useHelmStore.setState({ threads: [thread({ kind: "task_thread", taskId: "tsk_01JABCDEFGHJKMNPQRSTVWXYZ0" as Thread["taskId"] })] });
    useHelmStore.getState().openDeepLink(`helm://chat/thread/${THREAD}?run=run_1`);
    expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId: "tsk_01JABCDEFGHJKMNPQRSTVWXYZ0" });

    useHelmStore.getState().openDeepLink("helm://chat/studio/app_01ABC?page=pg_home");
    const state = useHelmStore.getState();
    expect(state).toMatchObject({ section: "apps", appsMode: "apps", studioLink: { appId: "app_01ABC", pageId: "pg_home" } });
    state.clearStudioLink(state.studioLink!.nonce);
    expect(useHelmStore.getState().studioLink).toBeUndefined();

    expect(useHelmStore.getState().openDeepLink("https://example.com")).toBe(false);
  });

  test("an unknown thread still navigates but tells the user it isn't on this pod", () => {
    useHelmStore.setState({ mode: "live", threads: [], notices: [] });
    useHelmStore.getState().openDeepLink(`helm://chat/thread/${THREAD}`);
    expect(useHelmStore.getState().notices.at(-1)).toContain("isn’t on the connected pod");
  });

  test("links that arrive before the pod is live wait for it", () => {
    useHelmStore.setState({ mode: "connecting", section: "board" });
    routeDeepLink(`helm://chat/thread/${THREAD}`);
    expect(useHelmStore.getState().section).toBe("board");
    useHelmStore.setState({ mode: "live", threads: [thread({})] });
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: THREAD });
  });

  test("the bridge drains buffered links, then follows live ones", async () => {
    useHelmStore.setState({ mode: "live", threads: [thread({})] });
    let listener: ((p: { url: string }) => void) | undefined;
    const uninstall = installDeepLinkBridge({
      take: async () => ["helm://chat/studio/app_cold"],
      onLink: (fn) => { listener = fn; return () => { listener = undefined; }; },
    });
    await Bun.sleep(0);
    expect(useHelmStore.getState().studioLink?.appId).toBe("app_cold");
    listener?.({ url: `helm://chat/thread/${THREAD}` });
    expect(useHelmStore.getState().threadId).toBe(THREAD);
    uninstall();
    expect(listener).toBeUndefined();
  });

  test("Electron main: argv parsing, buffering until the shell is ready, and protocol registration policy", () => {
    expect(deepLinkFromArgv(["/opt/Helm/helm", "--no-sandbox", `helm://chat/thread/${THREAD}`])).toBe(`helm://chat/thread/${THREAD}`);
    expect(deepLinkFromArgv(["helm", "helm://evil/x", "https://x"])).toBeUndefined();
    expect(normalizeDeepLink(`helm://chat/thread/${"a".repeat(2000)}`)).toBeUndefined();

    const sent: string[] = [];
    const queue = new DeepLinkQueue((url) => { sent.push(url); return true; });
    expect(queue.push("helm://chat/studio/app_1")).toBe(true);
    expect(queue.push("javascript:alert(1)")).toBe(false);
    expect(sent).toEqual([]);
    expect(queue.take()).toEqual(["helm://chat/studio/app_1"]);
    queue.push(`helm://chat/thread/${THREAD}`);
    expect(sent).toEqual([`helm://chat/thread/${THREAD}`]);
    queue.reset();
    queue.push("helm://chat/studio/app_2");
    expect(sent).toHaveLength(1);
    expect(queue.take()).toEqual(["helm://chat/studio/app_2"]);

    const registered: unknown[][] = [];
    const app = (isPackaged: boolean) => ({ isPackaged, setAsDefaultProtocolClient: (...args: unknown[]) => { registered.push(args); return true; } });
    expect(registerHelmProtocol(app(false), {}, ["electron", "main.cjs"])).toBe(false);
    expect(registerHelmProtocol(app(true), {}, ["Helm"])).toBe(true);
    expect(registerHelmProtocol(app(true), { HELM_REGISTER_PROTOCOL: "0" }, ["Helm"])).toBe(false);
    expect(registerHelmProtocol(app(false), { HELM_REGISTER_PROTOCOL: "1" }, ["electron", "/repo/main.cjs"], "/bin/electron")).toBe(true);
    expect(registered).toEqual([["helm"], ["helm", "/bin/electron", ["/repo/main.cjs"]]]);
  });
});
