import { afterEach, expect, test } from "bun:test";
import { DESKTOP_CALLS, type DesktopLinkDown } from "@helm/protocol";
import { OWNER_TOKEN, startDaemon, CHROME_TOKEN, type TestDaemon } from "./helpers";

let daemon: TestDaemon | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => { for (const socket of sockets.splice(0)) socket.close(); await daemon?.stop(); daemon = undefined; });

const wait = async (check: () => unknown) => { for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(10); } throw new Error("never happened"); };

async function dial(token: string) {
  const socket = new WebSocket(`${daemon!.url.replace("http", "ws")}/ws/desktop`);
  sockets.push(socket);
  const got: DesktopLinkDown[] = [];
  let code: number | undefined;
  socket.onmessage = (event) => got.push(JSON.parse(String(event.data)));
  socket.onclose = (event) => { code = event.code; };
  await new Promise((done, bad) => { socket.onopen = done; socket.onerror = bad; });
  socket.send(JSON.stringify({ type: "hello", token, version: "1.2.3", platform: "darwin" }));
  return { socket, got, code: () => code, answer: (result: unknown) => {
    const call = got.findLast((frame) => frame.type === "call") as Extract<DesktopLinkDown, { type: "call" }>;
    socket.send(JSON.stringify({ type: "result", id: call.id, ok: true, result }));
  } };
}

const call = (body: unknown, headers: Record<string, string> = {}) => fetch(`${daemon!.url}/api/desktop/call`, {
  method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: daemon!.url, "x-helm-app-key": "k", ...headers },
});

test("a Helm page reaches the app, with its key passed on for the app to check", async () => {
  daemon = await startDaemon();
  expect((await call({ method: "app.status" })).status).toBe(503);
  const app = await dial(OWNER_TOKEN);
  await wait(() => app.got.some((frame) => frame.type === "ready"));
  expect(await (await fetch(`${daemon.url}/api/desktop/status`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } })).json()).toEqual({ connected: true, version: "1.2.3", platform: "darwin" });
  const answer = call({ method: "pointAsk.set", params: { enabled: true, shortcut: "Command+J" } });
  await wait(() => app.got.some((frame) => frame.type === "call"));
  expect(app.got.at(-1)).toMatchObject({ method: "pointAsk.set", params: { enabled: true, shortcut: "Command+J" }, key: "k" });
  app.answer({ ok: true });
  expect(await (await answer).json()).toEqual({ result: { ok: true } });
});

test("other pages on this computer, and callers without an address or key, are refused", async () => {
  daemon = await startDaemon();
  const app = await dial(OWNER_TOKEN);
  await wait(() => app.got.length);
  const port = new URL(daemon.url).port;
  for (const origin of ["http://localhost:3000", "http://127.0.0.1:1", `http://localhost:${port}`, `https://127.0.0.1:${port}`, "https://evil.test", "null"]) {
    const status = (await call({ method: "app.status" }, { origin })).status;
    expect([401, 403]).toContain(status);
  }
  const bare = await fetch(`${daemon.url}/api/desktop/call`, { method: "POST", body: JSON.stringify({ method: "app.status" }), headers: { "x-helm-app-key": "k", authorization: `Bearer ${OWNER_TOKEN}` } });
  expect(bare.status).toBe(403);
  expect((await call({ method: "app.status" }, { "x-helm-app-key": "" })).status).toBe(403);
  expect(app.got.some((frame) => frame.type === "call")).toBe(false);
});

test("only listed calls with the right details are relayed, and none of them captures anything", async () => {
  daemon = await startDaemon();
  const app = await dial(OWNER_TOKEN);
  await wait(() => app.got.length);
  for (const body of [{ method: "dictation.start" }, { method: "toString" }, { method: "clips.start" }, { method: "clips.setup" }, { method: "recorder.open", params: { start: true } }, { method: "microphone.name", params: { name: " ", deviceId: "a" } }, { method: "microphone.set", params: { deviceId: "a", setup: "b" } }, { method: "clips.export", params: { id: "../x", format: "mp4" } },
    { method: "clips.export", params: { id: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", format: "mp4", path: "/tmp/x" } }, { method: "app.setMode", params: { ardia: false } }, { method: "recordings.retry", params: { id: "../x" } }, { method: "cloudFolder.open", params: { path: "/" } }, { method: "browserSettings.open", params: { url: "ardia://settings/passwords" } },
    { method: "permissions.request", params: { kind: "disk" } }, { method: "app.status", params: { extra: 1 } }, { method: "search.open", params: { sent: 1, dark: true, tabs: [{ id: "1", title: "", url: "", cookies: "x" }] } }, { method: "search.tabs" }, {}]) {
    expect((await call(body)).status).toBe(400);
  }
  expect(app.got.some((frame) => frame.type === "call")).toBe(false);
  // Adding to this list needs a look at docs/app-link.md in helm-for-ardia: no call may start a capture.
  expect(Object.keys(DESKTOP_CALLS).sort()).toEqual(["app.status", "browserSettings.open", "chat.onScreen", "cli.install", "cli.status", "clips.export", "cloudFolder.open", "diagnostics.get", "dictation.hotkey", "dictation.sync",
    "hotkeys.pause", "logs.open", "microphone.forget", "microphone.get", "microphone.name", "microphone.set", "permissions.get", "permissions.openSettings", "permissions.request",
    "pointAsk.get", "pointAsk.set", "pointAsk.start", "recorder.open", "recordings.delete", "recordings.list", "recordings.retry", "search.more", "search.open", "telemetry.get", "telemetry.set"]);
});

test("only the app itself can sign in, and never a page", async () => {
  daemon = await startDaemon();
  for (const token of ["wrong", CHROME_TOKEN]) {
    const other = await dial(token);
    await wait(() => other.code() !== undefined);
    expect(other.code()).toBe(4004);
  }
  const page = await fetch(`${daemon.url}/ws/desktop`, { headers: { origin: daemon.url, upgrade: "websocket", connection: "upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
  expect(page.status).toBe(403);
  expect((await call({ method: "app.status" })).status).toBe(503);
});

test("the app leaving fails its open calls, and a newer app takes over", async () => {
  daemon = await startDaemon();
  const first = await dial(OWNER_TOKEN);
  await wait(() => first.got.length);
  const open = call({ method: "permissions.request", params: { kind: "microphone" } });
  await wait(() => first.got.some((frame) => frame.type === "call"));
  const second = await dial(OWNER_TOKEN);
  await wait(() => second.got.length);
  expect((await open).status).toBe(503);
  await wait(() => first.code() === 4006);
  const next = call({ method: "app.status" });
  await wait(() => second.got.some((frame) => frame.type === "call"));
  second.answer("second");
  expect(await (await next).json()).toEqual({ result: "second" });
});

test("a chat to show reaches only clients that asked for it, and the app hears it was shown", async () => {
  daemon = await startDaemon();
  const thread = daemon.daemon.core.createThread({ title: "Ask", kind: "side_chat" });
  const listen = async (topics: string[]) => {
    const socket = new WebSocket(`${daemon!.url.replace("http", "ws")}/ws?token=${OWNER_TOKEN}`);
    sockets.push(socket);
    const events: any[] = [];
    socket.onmessage = (event) => { const frame = JSON.parse(String(event.data)); if (frame.kind === "event") events.push(frame.event); };
    await new Promise((done) => { socket.onopen = done; });
    socket.send(JSON.stringify({ kind: "subscribe", topics }));
    return events;
  };
  const plugin = await listen(["thread", "desktop"]), older = await listen([]);
  const app = await dial(OWNER_TOKEN);
  await wait(() => app.got.length && older.length);
  app.socket.send(JSON.stringify({ type: "show_chat", id: "s1", threadId: thread.id }));
  await wait(() => plugin.some((event) => event.type === "desktop.show_chat"));
  const event = plugin.find((item) => item.type === "desktop.show_chat");
  expect(event.threadId).toBe(thread.id);
  const shown = () => fetch(`${daemon!.url}/api/desktop/shown`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}` }, body: JSON.stringify({ requestId: event.requestId }) }).then((res) => res.json());
  expect(await shown()).toEqual({ ok: true });
  expect(await shown()).toEqual({ ok: false });
  await wait(() => app.got.some((frame) => frame.type === "shown" && frame.id === "s1"));
  expect(app.got).toContainEqual({ type: "browser", connected: true });
  app.socket.send(JSON.stringify({ type: "show_page", id: "p1", path: "/app/?popout=section:apps&bare=1#app=a1" }));
  await wait(() => plugin.some((item) => item.type === "desktop.show_page" && item.path.endsWith("#app=a1")));
  expect(older.some((item) => item.type.startsWith("desktop."))).toBe(false);
  // Nothing but Helm's own pages: anything else ends the link.
  app.socket.send(JSON.stringify({ type: "show_page", id: "p2", path: "//evil.example/app/" }));
  await new Promise((done) => { app.socket.onclose = done; });
  expect(plugin.filter((item) => item.type === "desktop.show_page")).toHaveLength(1);
});

test("the browser's tabs go to the app and nowhere else, and an open tab is shown by its id alone", async () => {
  daemon = await startDaemon();
  const heard: string[] = [];
  for (const topics of [[], ["thread", "desktop"]]) {
    const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/ws?token=${OWNER_TOKEN}`);
    sockets.push(socket);
    socket.onmessage = (event) => { heard.push(String(event.data)); };
    await new Promise((done) => { socket.onopen = done; });
    socket.send(JSON.stringify({ kind: "subscribe", topics }));
  }
  const app = await dial(OWNER_TOKEN);
  await wait(() => app.got.length && heard.length >= 2);
  const said: string[] = [], keep = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of Object.keys(keep) as (keyof typeof keep)[]) console[name] = (...words: unknown[]) => { said.push(Bun.inspect(words)); };
  try {
    const answer = call({ method: "search.open", params: { sent: 1, dark: false, tabs: [{ id: "t1", title: "zebracrossing", url: "https://zebracrossing.test/" }] } });
    await wait(() => app.got.some((frame) => frame.type === "call"));
    app.answer({ open: true });
    // Nothing comes back but that it is open.
    expect(await (await answer).json()).toEqual({ result: { open: true } });
    app.socket.send(JSON.stringify({ type: "show_tab", id: "s1", tab: "t1" }));
    await wait(() => heard.some((text) => text.includes("desktop.show_tab")));
  } finally { Object.assign(console, keep); }
  expect(heard.filter((text) => text.includes("desktop.show_tab"))).toHaveLength(1);
  const kept = daemon.daemon.core.db.raw.serialize().toString("latin1");
  expect(kept).toContain("CREATE TABLE");
  expect([...heard, ...said, kept].filter((text) => text.includes("zebracrossing"))).toEqual([]);
});
