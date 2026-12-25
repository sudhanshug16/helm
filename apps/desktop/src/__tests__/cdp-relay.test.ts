import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { chromium } from "playwright-core";
import {
  BLOCKED_CDP_METHODS, CdpRelay, encodeFrame, isBlockedCdpMethod, targetIdFor, websocketAccept, type RelayDebugger,
} from "../../electron/cdp-relay";
import { CHROMIUM_LAUNCH_HOOK_MS, TestChromium, findChromium } from "./helpers/chromium-debugger";
import { expectRejection } from "./helpers/rejection";

/* ------------------------------------------------------------------------ */
/* Fakes                                                                      */
/* ------------------------------------------------------------------------ */

type Listener = (...args: any[]) => void;

class FakeDebugger implements RelayDebugger {
  attached = false;
  attachCalls: string[] = [];
  detachCalls = 0;
  readonly sent: { method: string; params?: Record<string, unknown>; sessionId?: string }[] = [];
  readonly listeners = new Map<string, Set<Listener>>();
  reply: (method: string, params?: Record<string, unknown>) => unknown = () => ({ ok: true });

  isAttached() { return this.attached; }
  attach(version = "") { this.attachCalls.push(version); this.attached = true; }
  detach() { this.detachCalls++; this.attached = false; }
  async sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string) {
    this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
    return this.reply(method, params);
  }
  on(event: string, listener: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }
  removeListener(event: string, listener: Listener) { this.listeners.get(event)?.delete(listener); return this; }
  emit(method: string, params: Record<string, unknown>, sessionId = "") {
    for (const listener of this.listeners.get("message") ?? []) listener({}, method, params, sessionId);
  }
  emitDetach() { for (const listener of this.listeners.get("detach") ?? []) listener({}, "target closed"); }
}

const tab = (tabId: number, dbg = new FakeDebugger(), url = `https://example.com/${tabId}`) =>
  ({ tabId, debugger: dbg, url: () => url, title: () => `Tab ${tabId}` });

/** A tiny CDP WebSocket client (Bun's WHATWG WebSocket). */
class Client {
  readonly messages: any[] = [];
  private nextId = 1;
  private waiters: { match(m: any): boolean; resolve(m: any): void }[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      this.messages.push(msg);
      for (const waiter of [...this.waiters]) if (waiter.match(msg)) { this.waiters.splice(this.waiters.indexOf(waiter), 1); waiter.resolve(msg); }
    };
  }
  static async open(url: string): Promise<Client> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("ws failed")); });
    return new Client(ws);
  }
  waitFor(match: (m: any) => boolean): Promise<any> {
    const found = this.messages.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => this.waiters.push({ match, resolve }));
  }
  async call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return await this.waitFor((m) => m.id === id);
  }
  events(method: string) { return this.messages.filter((m) => m.method === method); }
  close() { this.ws.close(); }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/* ------------------------------------------------------------------------ */
/* Policy                                                                     */
/* ------------------------------------------------------------------------ */

describe("isBlockedCdpMethod", () => {
  test("blocks every cookie / storage / download method and whole storage domains", () => {
    for (const method of [
      "Network.getCookies", "Network.getAllCookies", "Network.setCookie", "Network.setCookies", "Network.deleteCookies",
      "Network.clearBrowserCookies", "Storage.getCookies", "Storage.setCookies", "Storage.clearCookies",
      "Storage.getStorageKeyForFrame", "Storage.getStorageKey", "Browser.setDownloadBehavior", "Page.setDownloadBehavior",
      "Browser.getHistograms", "DOMStorage.getDOMStorageItems", "DOMStorage.enable", "IndexedDB.requestData",
      "IndexedDB.requestDatabaseNames", "CacheStorage.requestEntries", "CacheStorage.requestCachedResponse",
    ]) expect(isBlockedCdpMethod(method)).toBe(true);
  });

  test("allows what Playwright needs to drive pages", () => {
    for (const method of [
      "Page.enable", "Page.navigate", "Runtime.evaluate", "Runtime.callFunctionOn", "Input.dispatchMouseEvent",
      "DOM.getContentQuads", "Network.enable", "Target.setAutoAttach", "Page.captureScreenshot", "Page.handleJavaScriptDialog",
      "Emulation.setFocusEmulationEnabled",
    ]) expect(isBlockedCdpMethod(method)).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* WebSocket transport                                                        */
/* ------------------------------------------------------------------------ */

describe("CdpRelay transport", () => {
  let relay: CdpRelay;
  afterEach(async () => { await relay?.stop(); });

  test("binds loopback behind a secret path", async () => {
    relay = new CdpRelay();
    const url = await relay.start();
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{48}$/);
    expect(await relay.start()).toBe(url);
  });

  test("answers /json/version and /json/list only under the secret", async () => {
    relay = new CdpRelay({ chromeVersion: "140.0.1.2", userAgent: "UA" });
    relay.addTab(tab(1));
    relay.addTab(tab(2), { exposed: false });
    const wsUrl = await relay.start();
    const version = await (await fetch(`${relay.httpUrl}/json/version`)).json();
    expect(version).toEqual({ Browser: "Chrome/140.0.1.2", "Protocol-Version": "1.3", "User-Agent": "UA", webSocketDebuggerUrl: wsUrl });
    const list = (await (await fetch(`${relay.httpUrl}/json/list`)).json()) as { id: string }[];
    expect(list.map((item) => item.id)).toEqual([targetIdFor(1)]);
    const origin = new URL(wsUrl).origin.replace("ws:", "http:");
    expect((await fetch(`${origin}/json/version`)).status).toBe(403);
    expect((await fetch(`${origin}/cdp/wrong-secret/json/version`)).status).toBe(403);
    expect((await fetch(`${relay.httpUrl}/json/version`, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  });

  test("rejects WebSocket upgrades with a wrong secret or a page Origin", async () => {
    relay = new CdpRelay();
    const wsUrl = await relay.start();
    const port = Number(new URL(wsUrl).port);
    const handshake = async (path: string, extra = "") => await new Promise<string>((resolve) => {
      const socket = netConnect(port, "127.0.0.1", () => {
        socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
      });
      socket.on("data", (chunk) => { resolve(chunk.toString()); socket.destroy(); });
      socket.on("close", () => resolve(""));
    });
    expect(await handshake("/cdp/nope")).toStartWith("HTTP/1.1 403");
    expect(await handshake(new URL(wsUrl).pathname, "Origin: https://evil.example\r\n")).toStartWith("HTTP/1.1 403");
    const ok = await handshake(new URL(wsUrl).pathname);
    expect(ok).toStartWith("HTTP/1.1 101");
    expect(ok).toContain(`Sec-WebSocket-Accept: ${websocketAccept("dGhlIHNhbXBsZSBub25jZQ==")}`);
    expect(websocketAccept("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="); // RFC 6455 §1.3
  });

  /** Raw socket client to exercise masking, fragmentation, extended lengths, ping and close. */
  async function rawClient(wsUrl: string): Promise<{ socket: Socket; frames: { opcode: number; payload: Buffer }[]; wait(n: number): Promise<void> }> {
    const url = new URL(wsUrl);
    const socket = netConnect(Number(url.port), "127.0.0.1");
    const frames: { opcode: number; payload: Buffer }[] = [];
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        upgraded = true;
        buffer = buffer.subarray(end + 4);
      }
      for (;;) {
        if (buffer.length < 2) return;
        let len = buffer[1]! & 0x7f;
        let offset = 2;
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer.length < offset + len) return;
        frames.push({ opcode: buffer[0]! & 0x0f, payload: Buffer.from(buffer.subarray(offset, offset + len)) });
        buffer = buffer.subarray(offset + len);
      }
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(`GET ${url.pathname} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AQIDBAUGBwgJCgsMDQ4PEA==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    const wait = async (n: number) => { for (let i = 0; i < 200 && frames.length < n; i++) await tick(); };
    return { socket, frames, wait };
  }

  const masked = (opcode: number, payload: Buffer, fin = true) => {
    const mask = Buffer.from([1, 2, 3, 4]);
    const len = payload.length;
    const header = len < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | len])
      : len < 0x10000 ? Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126]), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(len); return b; })()])
      : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
    const body = Buffer.from(payload);
    for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i & 3]!;
    return Buffer.concat([header, mask, body]);
  };

  test("reassembles fragmented masked frames, handles 16/64-bit lengths, ping and close", async () => {
    relay = new CdpRelay({ chromeVersion: "1.2.3.4" });
    const client = await rawClient(await relay.start());
    // Fragmented text message: "{"id":1,"method":"Browser.getVersion"}" split in three frames.
    const text = Buffer.from(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    client.socket.write(Buffer.concat([masked(0x1, text.subarray(0, 5), false), masked(0x0, text.subarray(5, 20), false), masked(0x0, text.subarray(20))]));
    await client.wait(1);
    expect(JSON.parse(client.frames[0]!.payload.toString()).result.product).toBe("Chrome/1.2.3.4");
    // 16-bit length (padding in params).
    client.socket.write(masked(0x1, Buffer.from(JSON.stringify({ id: 2, method: "Browser.getVersion", params: { pad: "x".repeat(1000) } }))));
    await client.wait(2);
    expect(JSON.parse(client.frames[1]!.payload.toString()).id).toBe(2);
    // 64-bit length.
    client.socket.write(masked(0x1, Buffer.from(JSON.stringify({ id: 3, method: "Browser.getVersion", params: { pad: "y".repeat(70_000) } }))));
    await client.wait(3);
    expect(JSON.parse(client.frames[2]!.payload.toString()).id).toBe(3);
    // Ping → pong with the same payload.
    client.socket.write(masked(0x9, Buffer.from("hi")));
    await client.wait(4);
    expect(client.frames[3]).toEqual({ opcode: 0xa, payload: Buffer.from("hi") });
    // Close → close echo.
    client.socket.write(masked(0x8, Buffer.from([0x03, 0xe8])));
    await client.wait(5);
    expect(client.frames[4]!.opcode).toBe(0x8);
    client.socket.destroy();
  });

  test("closes the connection on unmasked client frames", async () => {
    relay = new CdpRelay();
    const client = await rawClient(await relay.start());
    await tick();
    const payload = Buffer.from(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    client.socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    await client.wait(1);
    expect(client.frames[0]!.opcode).toBe(0x8);
    expect(client.frames[0]!.payload.readUInt16BE(0)).toBe(1002);
    client.socket.destroy();
  });

  test("encodeFrame picks 7, 16 and 64-bit lengths", () => {
    expect(encodeFrame(1, Buffer.alloc(125)).length).toBe(127);
    expect(encodeFrame(1, Buffer.alloc(126))[1]).toBe(126);
    expect(encodeFrame(1, Buffer.alloc(70_000))[1]).toBe(127);
  });
});

/* ------------------------------------------------------------------------ */
/* Protocol                                                                   */
/* ------------------------------------------------------------------------ */

describe("CdpRelay protocol", () => {
  let relay: CdpRelay;
  let client: Client;
  afterEach(async () => { client?.close(); await relay?.stop(); });

  test("Browser.getVersion has Chrome's shape", async () => {
    relay = new CdpRelay({ chromeVersion: "140.0.7339.0", userAgent: "Mozilla/5.0 Chrome/140" });
    client = await Client.open(await relay.start());
    expect((await client.call("Browser.getVersion")).result).toEqual({
      protocolVersion: "1.3", product: "Chrome/140.0.7339.0", revision: "", userAgent: "Mozilla/5.0 Chrome/140", jsVersion: "",
    });
  });

  test("auto-attach / discovery announce tabs; removal detaches and destroys", async () => {
    relay = new CdpRelay();
    relay.addTab(tab(1));
    client = await Client.open(await relay.start());
    await client.call("Target.setDiscoverTargets", { discover: true });
    expect(client.events("Target.targetCreated").map((m) => m.params.targetInfo)).toEqual([{
      targetId: "helm-tab-1", type: "page", title: "Tab 1", url: "https://example.com/1", attached: false, canAccessOpener: false,
      browserContextId: "helm-browser",
    }]);
    const reply = await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(reply.result).toEqual({});
    const attached = client.events("Target.attachedToTarget");
    expect(attached).toHaveLength(1);
    expect(attached[0].params).toMatchObject({ sessionId: "helm-session-1", waitingForDebugger: false, targetInfo: { targetId: "helm-tab-1", attached: true } });
    // Attach events precede the setAutoAttach reply, as in Chrome.
    expect(client.messages.indexOf(attached[0])).toBeLessThan(client.messages.indexOf(reply));

    relay.addTab(tab(2));
    await client.waitFor((m) => m.method === "Target.attachedToTarget" && m.params.sessionId === "helm-session-2");
    expect(client.events("Target.targetCreated")).toHaveLength(2);
    expect((await client.call("Target.getTargets")).result.targetInfos.map((t: any) => t.targetId)).toEqual(["helm-tab-1", "helm-tab-2"]);
    expect((await client.call("Target.getBrowserContexts")).result).toEqual({ browserContextIds: ["helm-browser"] });
    expect((await client.call("Target.getTargetInfo")).result.targetInfo.type).toBe("browser");

    relay.removeTab(1);
    await client.waitFor((m) => m.method === "Target.targetDestroyed");
    expect(client.events("Target.detachedFromTarget").map((m) => m.params)).toEqual([{ sessionId: "helm-session-1", targetId: "helm-tab-1" }]);
    expect(client.events("Target.targetDestroyed").map((m) => m.params)).toEqual([{ targetId: "helm-tab-1" }]);
    expect((await client.call("Target.getTargets")).result.targetInfos.map((t: any) => t.targetId)).toEqual(["helm-tab-2"]);
  });

  test("unexposed tabs stay invisible until exposeTab", async () => {
    relay = new CdpRelay();
    relay.addTab(tab(1), { exposed: false });
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(client.events("Target.attachedToTarget")).toHaveLength(0);
    expect((await client.call("Target.attachToTarget", { targetId: "helm-tab-1", flatten: true })).error.message).toContain("No target");
    expect(relay.exposeTab(1)).toBe(true);
    await client.waitFor((m) => m.method === "Target.attachedToTarget");
    expect(relay.exposeTab(99)).toBe(false);
  });

  test("forwards session commands to the tab debugger (attaching lazily) and events back", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    dbg.reply = (method) => (method === "Runtime.evaluate" ? { result: { value: 2 } } : {});
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(dbg.attachCalls).toEqual([]);
    const reply = await client.call("Runtime.evaluate", { expression: "1+1" }, "helm-session-1");
    expect(reply).toEqual({ id: reply.id, sessionId: "helm-session-1", result: { result: { value: 2 } } });
    expect(dbg.attachCalls).toEqual(["1.3"]);
    expect(dbg.sent).toEqual([{ method: "Runtime.evaluate", params: { expression: "1+1" } }]);

    // Target.getTargetInfo on the page session reports the virtual target, not Electron's.
    expect((await client.call("Target.getTargetInfo", {}, "helm-session-1")).result.targetInfo.targetId).toBe("helm-tab-1");

    dbg.emit("Page.loadEventFired", { timestamp: 1 });
    expect(await client.waitFor((m) => m.method === "Page.loadEventFired")).toEqual({ sessionId: "helm-session-1", method: "Page.loadEventFired", params: { timestamp: 1 } });

    // Debugger errors come back as CDP errors.
    dbg.reply = () => { throw new Error("No node with given id"); };
    const failed = await client.call("DOM.describeNode", { nodeId: 1 }, "helm-session-1");
    expect(failed.error).toEqual({ code: -32000, message: "No node with given id" });
    expect(failed.sessionId).toBe("helm-session-1");

    expect((await client.call("Runtime.evaluate", {}, "nope")).error.code).toBe(-32001);
  });

  test("routes flat child sessions (OOPIFs, workers) reported by the tab debugger", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, "helm-session-1");
    dbg.emit("Target.attachedToTarget", { sessionId: "CHILD", targetInfo: { targetId: "F1", type: "iframe" }, waitingForDebugger: true });
    expect((await client.waitFor((m) => m.method === "Target.attachedToTarget" && m.sessionId === "helm-session-1")).params.sessionId).toBe("CHILD");
    await client.call("Runtime.runIfWaitingForDebugger", {}, "CHILD");
    expect(dbg.sent.at(-1)).toEqual({ method: "Runtime.runIfWaitingForDebugger", params: {}, sessionId: "CHILD" });
    dbg.emit("Runtime.executionContextCreated", { context: { id: 5 } }, "CHILD");
    expect(await client.waitFor((m) => m.sessionId === "CHILD" && m.method === "Runtime.executionContextCreated")).toBeTruthy();
    // Blocked on child sessions too.
    expect((await client.call("Network.getCookies", {}, "CHILD")).error.message).toBe("CDP method Network.getCookies is blocked by Helm policy");
    dbg.emit("Target.detachedFromTarget", { sessionId: "CHILD" });
    await tick();
    expect((await client.call("Runtime.evaluate", {}, "CHILD")).error.code).toBe(-32001);
  });

  test("every blocked cookie / storage method is refused on browser and page sessions and never reaches the debugger", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const methods = [...BLOCKED_CDP_METHODS, "DOMStorage.enable", "DOMStorage.getDOMStorageItems", "IndexedDB.requestData", "CacheStorage.requestEntries"];
    for (const method of methods) {
      for (const sessionId of [undefined, "helm-session-1"]) {
        const reply = await client.call(method, { urls: ["https://example.com"] }, sessionId);
        expect(reply.error).toEqual({ code: -32601, message: `CDP method ${method} is blocked by Helm policy` });
        expect(reply.result).toBeUndefined();
      }
    }
    expect(dbg.sent).toEqual([]);
    expect(dbg.attachCalls).toEqual([]);
  });

  test("tab creation / closing through CDP is refused; Browser.close never closes tabs", async () => {
    relay = new CdpRelay();
    relay.addTab(tab(1));
    client = await Client.open(await relay.start());
    expect((await client.call("Target.createTarget", { url: "about:blank" })).error.message).toContain("not supported");
    expect((await client.call("Target.closeTarget", { targetId: "helm-tab-1" })).error.message).toContain("not supported");
    expect((await client.call("Browser.close")).result).toEqual({});
    expect(relay.hasTab(1)).toBe(true);
    expect((await client.call("SystemInfo.getProcessInfo")).error.code).toBe(-32601);
  });

  test("attachToBrowserTarget sessions (newCDPSession) attach / detach extra page sessions", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const { sessionId: browserSession } = (await client.call("Target.attachToBrowserTarget")).result;
    const { sessionId } = (await client.call("Target.attachToTarget", { targetId: "helm-tab-1", flatten: true }, browserSession)).result;
    expect(sessionId).toMatch(/^helm-session-1-\d+$/);
    const event = await client.waitFor((m) => m.method === "Target.attachedToTarget" && m.params.sessionId === sessionId);
    expect(event.sessionId).toBe(browserSession);
    dbg.emit("Page.frameNavigated", { frame: {} });
    await client.waitFor((m) => m.sessionId === sessionId && m.method === "Page.frameNavigated");
    expect((await client.call("Target.detachFromTarget", { sessionId }, browserSession)).result).toEqual({});
    expect((await client.waitFor((m) => m.method === "Target.detachedFromTarget" && m.params.sessionId === sessionId)).sessionId).toBe(browserSession);
  });

  test("releases a debugger it attached once its last client disconnects; re-attaches after an external detach", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Page.enable", {}, "helm-session-1");
    expect(dbg.attached).toBe(true);

    dbg.attached = false;
    dbg.emitDetach();
    await client.waitFor((m) => m.method === "Target.detachedFromTarget");
    await client.waitFor((m) => m.method === "Target.attachedToTarget" && client.events("Target.attachedToTarget").length === 2);

    await client.call("Page.enable", {}, "helm-session-1");
    expect(dbg.attachCalls).toEqual(["1.3", "1.3"]);
    client.close();
    for (let i = 0; i < 50 && relay.clientCount; i++) await tick();
    expect(dbg.attached).toBe(false);
    expect(dbg.detachCalls).toBe(1);
  });

  test("leaves a debugger attached by someone else alone", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    dbg.attached = true;
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Page.enable", {}, "helm-session-1");
    client.close();
    for (let i = 0; i < 50 && relay.clientCount; i++) await tick();
    expect(dbg.detachCalls).toBe(0);
    expect(dbg.attachCalls).toEqual([]);
  });

  test("unexposeTab detaches every session and the debugger, forgets child sessions, and allows a clean re-expose", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    relay.addTab(tab(2));
    client = await Client.open(await relay.start());
    await client.call("Target.setDiscoverTargets", { discover: true });
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Page.enable", {}, "helm-session-1");
    dbg.emit("Target.attachedToTarget", { sessionId: "WORKER", targetInfo: { targetId: "W1", type: "service_worker" }, waitingForDebugger: true });
    await client.waitFor((m) => m.method === "Target.attachedToTarget" && m.params.sessionId === "WORKER");
    expect(relay.childSessionCount(1)).toBe(1);
    expect(dbg.attached).toBe(true);

    expect(relay.unexposeTab(1)).toBe(true);
    await client.waitFor((m) => m.method === "Target.targetDestroyed");
    expect(client.events("Target.detachedFromTarget").map((m) => m.params)).toEqual([{ sessionId: "helm-session-1", targetId: "helm-tab-1" }]);
    expect(client.events("Target.targetDestroyed").map((m) => m.params)).toEqual([{ targetId: "helm-tab-1" }]);
    expect(dbg.attached).toBe(false);
    expect(dbg.detachCalls).toBe(1);
    expect(relay.childSessionCount(1)).toBe(0);
    expect(relay.isExposed(1)).toBe(false);
    expect(relay.hasTab(1)).toBe(true);
    expect(relay.exposedTabIds()).toEqual([2]);
    expect((await client.call("Page.enable", {}, "helm-session-1")).error.code).toBe(-32001);
    expect((await client.call("Runtime.evaluate", {}, "WORKER")).error.code).toBe(-32001);
    expect((await client.call("Target.getTargets")).result.targetInfos.map((t: any) => t.targetId)).toEqual(["helm-tab-2"]);
    // Idempotent.
    expect(relay.unexposeTab(1)).toBe(true);
    expect(client.events("Target.targetDestroyed")).toHaveLength(1);
    expect(relay.unexposeTab(99)).toBe(false);

    // Re-expose: announced again, a fresh session, and the debugger attaches lazily on the next command.
    expect(relay.exposeTab(1)).toBe(true);
    await client.waitFor((m) => m.method === "Target.attachedToTarget" && m.params.sessionId === "helm-session-1" && client.events("Target.attachedToTarget").filter((e) => e.params.sessionId === "helm-session-1").length === 2);
    expect(client.events("Target.targetCreated").filter((m) => m.params.targetInfo.targetId === "helm-tab-1")).toHaveLength(2);
    expect((await client.call("Page.enable", {}, "helm-session-1")).result).toEqual({ ok: true });
    expect(dbg.attachCalls).toEqual(["1.3", "1.3"]);
  });

  test("unexposeTab on a debugger attached by someone else undoes auto-attach and resumes paused children", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    dbg.attached = true;
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, "helm-session-1");
    dbg.emit("Target.attachedToTarget", { sessionId: "FRAME", targetInfo: { targetId: "F1", type: "iframe" }, waitingForDebugger: true });
    await client.waitFor((m) => m.params?.sessionId === "FRAME");
    dbg.sent.length = 0;
    relay.unexposeTab(1);
    await tick();
    expect(dbg.sent).toEqual([
      { method: "Target.setAutoAttach", params: { autoAttach: false, waitForDebuggerOnStart: false, flatten: true } },
      { method: "Runtime.runIfWaitingForDebugger", params: {}, sessionId: "FRAME" },
      { method: "Target.detachFromTarget", params: { sessionId: "FRAME" } },
    ]);
    expect(dbg.attached).toBe(true);
    expect(dbg.detachCalls).toBe(0);
    expect(relay.childSessionCount()).toBe(0);
  });

  test("a client detaching a paused child (service worker) resumes it first and never leaks the child session", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, "helm-session-1");
    dbg.emit("Target.attachedToTarget", { sessionId: "SW", targetInfo: { targetId: "S1", type: "service_worker" }, waitingForDebugger: true });
    dbg.emit("Target.attachedToTarget", { sessionId: "SW2", targetInfo: { targetId: "S2", type: "service_worker" }, waitingForDebugger: true });
    await client.waitFor((m) => m.params?.sessionId === "SW2");
    expect(relay.childSessionCount(1)).toBe(2);
    dbg.sent.length = 0;

    // Playwright drops a service worker it does not track: detach without runIfWaitingForDebugger.
    expect((await client.call("Target.detachFromTarget", { sessionId: "SW" }, "helm-session-1")).result).toEqual({ ok: true });
    expect(dbg.sent).toEqual([
      { method: "Runtime.runIfWaitingForDebugger", params: {}, sessionId: "SW" },
      { method: "Target.detachFromTarget", params: { sessionId: "SW" } },
    ]);
    expect(relay.childSessionCount(1)).toBe(1);

    // The browser already dropped it: still cleaned up, and the client gets a success.
    dbg.reply = (method) => { if (method === "Target.detachFromTarget") throw new Error("No session with given id"); return {}; };
    expect((await client.call("Target.detachFromTarget", { sessionId: "SW2" }, "helm-session-1")).result).toEqual({});
    expect(relay.childSessionCount(1)).toBe(0);
    expect((await client.call("Runtime.evaluate", {}, "SW2")).error.code).toBe(-32001);
  });

  test("child sessions are forgotten once the relay releases the debugger", async () => {
    relay = new CdpRelay();
    const dbg = new FakeDebugger();
    relay.addTab(tab(1, dbg));
    client = await Client.open(await relay.start());
    await client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await client.call("Page.enable", {}, "helm-session-1");
    dbg.emit("Target.attachedToTarget", { sessionId: "CHILD", targetInfo: { targetId: "F1", type: "iframe" }, waitingForDebugger: false });
    await client.waitFor((m) => m.params?.sessionId === "CHILD");
    expect(relay.childSessionCount()).toBe(1);
    client.close();
    for (let i = 0; i < 50 && relay.clientCount; i++) await tick();
    expect(dbg.attached).toBe(false);
    expect(relay.childSessionCount()).toBe(0);
  });
});

/* ------------------------------------------------------------------------ */
/* Real playwright-core connectOverCDP                                        */
/* ------------------------------------------------------------------------ */

const executable = findChromium();

describe.skipIf(!executable)("CdpRelay with real playwright-core and Chromium", () => {
  let chrome: TestChromium;
  let server: Server;
  let origin: string;
  let crossOrigin: string;
  let onFrameServed: (() => void) | undefined;

  beforeAll(async () => {
    chrome = await TestChromium.launch(executable!);
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/frame") {
        res.once("finish", () => onFrameServed?.());
        res.end(`<button onclick="document.body.dataset.clicked='yes'">Inside OOPIF</button>`);
        return;
      }
      res.end(`<title>Relay page</title><button onclick="document.title='clicked'">Go</button>
        <iframe src="${crossOrigin}/frame" width="300" height="80"></iframe>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    crossOrigin = `http://localhost:${port}`;
  }, CHROMIUM_LAUNCH_HOOK_MS);

  afterAll(async () => {
    await chrome?.close();
    server?.close();
  });

  test("connectOverCDP handshake, page actions, cross-origin iframe, and the cookie block", async () => {
    const frameServed = new Promise<void>((resolve) => { onFrameServed = resolve; });
    const dbg = await chrome.newPage(`${origin}/`);
    // Wait for both the top page and the cross-origin OOPIF (`localhost` can fall back IPv6→IPv4 on CI)
    // to finish loading before Playwright attaches, so Playwright never attaches mid-OOPIF-navigation.
    await frameServed;
    for (let i = 0; i < 100; i++) {
      const list = await fetch(`http://${new URL(dbg.wsUrl).host}/json/list`).then((r) => r.json()) as { id: string; title: string }[];
      if (list.find((t) => t.id === dbg.targetId)?.title === "Relay page") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 150));
    const browserLevel: string[] = [];
    const relay = new CdpRelay({
      chromeVersion: "140.0.0.0", userAgent: "Mozilla/5.0 Chrome/140.0.0.0",
      onClientCommand: (method, sessionId) => { if (!sessionId) browserLevel.push(method); },
    });
    relay.addTab({ tabId: 3, debugger: dbg, url: () => `${origin}/`, title: () => "Relay page" });
    const browser = await chromium.connectOverCDP(await relay.start(), { noDefaults: true, timeout: 15_000 } as never);
    try {
      // The exact browser-level handshake playwright-core 1.66 performs.
      expect(browserLevel).toEqual(["Browser.getVersion", "Target.setAutoAttach", "Target.getTargetInfo"]);
      expect(browser.version()).toBe("140.0.0.0");
      const [context] = browser.contexts();
      expect(context!.pages()).toHaveLength(1);
      const page = context!.pages()[0]!;
      expect(page.url()).toBe(`${origin}/`);
      await page.waitForLoadState("load");

      const snapshot = await page.ariaSnapshot({ mode: "ai" });
      expect(snapshot).toContain('button "Go" [ref=e2]');
      expect(snapshot).toMatch(/button "Inside OOPIF" \[ref=f\d+e\d+\]/);
      await page.locator("aria-ref=e2").click();
      expect(await page.title()).toBe("clicked");
      const frame = page.frames().find((f) => f.url().endsWith("/frame"))!;
      expect(frame).toBeDefined();
      // Let the OOPIF commit its first compositor frame so Viz hit-testing routes the click into it.
      await frame.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      const frameRef = /button "Inside OOPIF" \[ref=(f\d+e\d+)\]/.exec(snapshot)![1]!;
      // On slow headless Linux runners, Viz can finish syncing the OOPIF hit-test region
      // slightly after the first click; retry the real click briefly if needed.
      for (let attempt = 0; attempt < 6; attempt++) {
        await page.locator(`aria-ref=${frameRef}`).click();
        if (await frame.evaluate(() => document.body.dataset.clicked) === "yes") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(await frame.evaluate(() => document.body.dataset.clicked)).toBe("yes");
      // The iframe is out-of-process: its commands went over a flat child session.
      expect(dbg.methods.length).toBeGreaterThan(10);

      // Cookie / storage access through Playwright is refused by the relay.
      await expectRejection(context!.cookies(), /blocked by Helm policy/);
      await expectRejection(context!.addCookies([{ name: "a", value: "b", url: origin }]), /blocked by Helm policy/);
      const session = await context!.newCDPSession(page);
      await expectRejection(session.send("Network.getAllCookies"), /blocked by Helm policy/);
      await expectRejection(session.send("DOMStorage.getDOMStorageItems" as never, { storageId: { securityOrigin: origin, isLocalStorage: true } } as never), /blocked by Helm policy/);
      await session.detach();
      expect(dbg.methods).not.toContain("Network.getAllCookies");
      expect(dbg.methods).not.toContain("Storage.getCookies");
      expect(dbg.methods.some((method) => method.startsWith("DOMStorage."))).toBe(false);
    } finally {
      await browser.close();
      for (let i = 0; i < 50 && relay.clientCount; i++) await tick();
      expect(dbg.isAttached()).toBe(false);
      await relay.stop();
      dbg.close();
    }
  }, 60_000);
});
