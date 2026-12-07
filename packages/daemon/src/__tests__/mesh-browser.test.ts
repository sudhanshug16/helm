import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BrowserActionResult, CHROME_EXT_PROTOCOL_VERSION, ChromeExtMessage, type BrowserTabInfo } from "@helm/protocol";
import { CHROME_TOKEN, cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

let a: TestDaemon;
let b: TestDaemon;

beforeAll(async () => {
  b = await startDaemon({ config: { podName: "pod-b" }, coreOptions: { seedDefaults: false } });
  a = await startDaemon({ config: { podName: "pod-a", peers: [b.url] } });
});
afterAll(async () => {
  await a.stop();
  await b.stop();
  cleanupDirs();
});

/** A fake Chrome companion speaking the relay protocol of apps/chrome-extension. */
async function fakeExtension(url: string, token = CHROME_TOKEN) {
  const received: ChromeExtMessage[] = [];
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws/chrome-ext`);
  const send = (m: ChromeExtMessage) => ws.send(JSON.stringify(ChromeExtMessage.parse(m)));
  let paused = false;
  ws.onmessage = (ev) => {
    const msg = ChromeExtMessage.parse(JSON.parse(String(ev.data)));
    received.push(msg);
    if (msg.type === "ping") send({ type: "pong", nonce: msg.nonce });
    if (msg.type === "list_tabs") send({ type: "tabs", requestId: msg.requestId, tabs: [tab] });
    if (msg.type === "human_takeover" && msg.initiatedBy === "agent") paused = msg.active;
    if (msg.type === "action") {
      const { request } = msg;
      const result: BrowserActionResult =
        paused
          ? { requestId: request.id, ok: false, error: "Human takeover is active" }
          : request.action.kind === "snapshot_aria"
            ? { requestId: request.id, ok: true, ariaSnapshot: '- heading "Example Domain" [level=1]\n- link "More information" [ref=e1]', url: tab.url, title: tab.title }
            : { requestId: request.id, ok: true, url: request.action.kind === "navigate" ? request.action.url : tab.url, title: tab.title };
      send({ type: "action_result", result: { ...result, durationMs: 3 } });
    }
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = reject;
  });
  const tab: BrowserTabInfo = { tabId: 7, windowId: 1, url: "https://example.com/", title: "Example Domain", active: true, delegated: true, delegatedAt: new Date().toISOString() };
  send({ type: "hello", protocolVersion: CHROME_EXT_PROTOCOL_VERSION, extensionVersion: "0.1.0", browser: "chrome", token });
  const waitFor = (type: ChromeExtMessage["type"]) => until(() => received.find((m) => m.type === type));
  return { ws, received, send, tab, waitFor, close: () => ws.close() };
}

describe("Chrome extension relay hub", () => {
  test("rejects a bad pairing token", async () => {
    const ext = await fakeExtension(b.url, "wrong");
    const failed = await ext.waitFor("auth_failed");
    expect(failed).toMatchObject({ type: "auth_failed" });
    ext.close();
  });

  test("hello/auth_ok, tab delegation, ARIA snapshot action, human takeover, stop_all", async () => {
    const ext = await fakeExtension(b.url);
    const ok = await ext.waitFor("auth_ok");
    expect(ok).toMatchObject({ type: "auth_ok", podId: b.daemon.core.podId });
    ext.send({ type: "delegate_tab", tab: ext.tab });
    await until(() => b.daemon.extHub.tabs().length === 1);

    const status = await b.rpc("browser.status");
    expect(status.capabilities).toContain("chrome_extension");
    expect(status.chrome.delegatedTabs).toBe(1);

    const r = await b.rpc("browser.action", { mode: "user-chrome", action: { kind: "snapshot_aria" } });
    expect(r).toMatchObject({ ok: true, via: "chrome_extension", podId: b.daemon.core.podId, tabId: 7 });
    expect(r.ariaSnapshot).toContain("[ref=e1]");

    // Agent asks the human to take over → the tab pauses; routing reports humanTakeover instead of failing over.
    await b.rpc("browser.takeover", { tabId: 7, reason: "captcha" });
    const take = await ext.waitFor("human_takeover");
    expect(take).toMatchObject({ initiatedBy: "agent", active: true, tabId: 7 });
    const paused = await b.rpc("browser.action", { mode: "user-chrome", tabId: 7, action: { kind: "click", ref: "e1" } });
    expect(paused.humanTakeover).toBe(true);
    // Human resumes from the popup.
    ext.send({ type: "human_takeover", tabId: 7, initiatedBy: "human", reason: "Human resumed automation", active: false });
    await until(() => b.daemon.extHub.tabs()[0]?.paused === false);

    ext.close();
    await until(() => !b.daemon.extHub.connected);
  });

  test("requires an unambiguous tab for an explicit browser action", async () => {
    const first = await fakeExtension(b.url);
    const second = await fakeExtension(b.url);
    try {
      await Promise.all([first.waitFor("auth_ok"), second.waitFor("auth_ok")]);
      first.send({ type: "delegate_tab", tab: first.tab });
      second.send({ type: "delegate_tab", tab: second.tab });
      await until(() => b.daemon.extHub.tabs().length === 2);
      const explicit = await b.rpcRaw("browser.action", { mode: "auto", tabId: first.tab.tabId, action: { kind: "snapshot_aria" } });
      expect(explicit.body.ok).toBe(false);

      const implicit = await b.rpc("browser.action", { mode: "user-chrome", action: { kind: "snapshot_aria" } });
      expect(implicit).toMatchObject({ ok: true, tabId: first.tab.tabId });
      expect([...first.received, ...second.received].filter((frame) => frame.type === "action")).toHaveLength(1);
    } finally {
      first.close();
      second.close();
      await until(() => !b.daemon.extHub.connected);
    }
  });
});

describe("two live helmd pods", () => {
  test("op-log sync converges bidirectionally", async () => {
    const { task: ta } = await a.rpc("tasks.create", { title: "Created on A" });
    await a.rpc("mesh.sync");
    // B (seeded nothing) now has A's roles + task.
    expect((await b.rpc("tasks.list", {})).items.map((x: { id: string }) => x.id)).toContain(ta.id);
    expect((await b.rpc("agents.list")).roles.length).toBe((await a.rpc("agents.list")).roles.length);

    const { task: tb } = await b.rpc("tasks.create", { title: "Created on B" });
    await b.rpc("tasks.update", { id: ta.id, patch: { priority: "urgent" } });
    await a.rpc("mesh.sync");
    const onA = (await a.rpc("tasks.list", {})).items as { id: string; priority: string }[];
    expect(onA.map((x) => x.id)).toContain(tb.id);
    expect(onA.find((x) => x.id === ta.id)!.priority).toBe("urgent");
    const onB = (await b.rpc("tasks.list", {})).items as { id: string }[];
    expect(onB.length).toBe(onA.length);

    // Both pods know each other; one anchor.
    const statusA = await a.rpc("mesh.status");
    const statusB = await b.rpc("mesh.status");
    expect(statusA.mode).toBe("mesh");
    expect(statusA.pods.map((p: { id: string }) => p.id).sort()).toEqual(statusB.pods.map((p: { id: string }) => p.id).sort());
    const expectedAnchor = [a.daemon.core.podId, b.daemon.core.podId].sort()[0];
    expect(statusA.anchorPodId).toBe(expectedAnchor);
    expect(statusB.anchorPodId).toBe(expectedAnchor);
  });

  test("mesh endpoints require the mesh token and a valid body signature", async () => {
    expect((await fetch(`${b.url}/api/mesh/ops?cursors={}`)).status).toBe(401);
    const body = JSON.stringify({ ops: [] });
    const unsigned = await fetch(`${b.url}/api/mesh/ops`, { method: "POST", headers: { "x-helm-mesh-token": "mesh-token-for-tests", "content-type": "application/json" }, body });
    expect(unsigned.status).toBe(401);
  });

  test("mesh client requires a signature on successful peer acknowledgements", async () => {
    const peer = Bun.serve({
      hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ cursor: {} }),
    });
    try {
      await expect(a.daemon.mesh.postToPeer(peer.url.origin, "/api/mesh/ops", { ops: [] })).rejects.toThrow("peer response signature invalid");
    } finally {
      peer.stop(true);
    }
  });

  test("browser router fails over to a peer pod advertising the user's Chrome", async () => {
    const ext = await fakeExtension(b.url);
    await ext.waitFor("auth_ok");
    ext.send({ type: "delegate_tab", tab: ext.tab });
    await until(() => b.daemon.extHub.tabs().length === 1);
    await a.rpc("mesh.sync"); // A learns B's browser capability via heartbeat

    expect((await a.rpc("browser.status")).capabilities).toEqual([]);
    const r = await a.rpc("browser.action", { mode: "auto", action: { kind: "navigate", url: "https://example.org/" } });
    expect(r.ok).toBe(true);
    expect(r.podId).toBe(b.daemon.core.podId);
    expect(r.via).toBe("chrome_extension");
    expect(r.url).toBe("https://example.org/");
    expect(r.attempts.map((x: { podId: string }) => x.podId)).toContain(a.daemon.core.podId);

    // Affinity routes straight to the named pod.
    const pinned = await a.rpc("browser.action", { mode: "user-chrome", affinityPodId: b.daemon.core.podId, action: { kind: "snapshot_aria" } });
    expect(pinned.podId).toBe(b.daemon.core.podId);

    // When B's extension goes away, A has nowhere to go.
    ext.close();
    await until(() => !b.daemon.extHub.connected);
    const { body } = await a.rpcRaw("browser.action", { mode: "user-chrome", action: { kind: "snapshot_aria" } });
    expect(body.ok).toBe(false);
    expect(body.error.message).toContain("no browser available");
  });
});
