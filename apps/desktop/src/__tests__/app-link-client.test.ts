import { afterEach, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { AppLinkClient, sameKey, type AppCallHandlers } from "../../electron/app-link";

let server: Server<unknown> | undefined, client: AppLinkClient | undefined;
afterEach(() => { client?.stop(); server?.stop(true); });
const wait = async (check: () => unknown) => { for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(10); } throw new Error("never happened"); };

function link(options: { key?: string; token?: string } = {}) {
  const got: any[] = [], ran: string[] = [];
  let socket: ServerWebSocket<unknown> | undefined;
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => srv.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 }),
    websocket: { open: (ws) => { socket = ws; }, message: (ws, text) => { const frame = JSON.parse(String(text)); got.push(frame); if (frame.type === "hello") ws.send('{"type":"ready"}'); } } });
  const handlers = new Proxy({}, { get: (_target, name) => (params: unknown) => { ran.push(String(name)); return { name, params }; } }) as AppCallHandlers;
  client = new AppLinkClient({ url: `http://127.0.0.1:${server.port}`, version: "1", platform: "darwin", token: () => "token" in options ? options.token : "owner", key: () => "key" in options ? options.key : "right", handlers, retryMs: 20 });
  client.start();
  return { got, ran, send: (frame: unknown) => socket!.send(JSON.stringify(frame)), drop: () => socket!.close(), results: () => got.filter((frame) => frame.type === "result") };
}

test("signs in, runs listed calls with the right key, and refuses everything else", async () => {
  const app = link();
  await wait(() => app.got.length);
  expect(app.got[0]).toEqual({ type: "hello", token: "owner", version: "1", platform: "darwin" });
  app.send({ type: "call", id: "1", method: "permissions.request", params: { kind: "microphone" }, key: "right" });
  app.send({ type: "call", id: "2", method: "app.status", params: {}, key: "wrong" });
  app.send({ type: "call", id: "3", method: "dictation.start", params: {}, key: "right" });
  app.send({ type: "call", id: "4", method: "app.setMode", params: { ardia: true }, key: "right" });
  await wait(() => app.results().length === 4);
  expect(app.results().map((frame) => [frame.id, frame.ok]).sort()).toEqual([["1", true], ["2", false], ["3", false], ["4", false]]);
  expect(app.ran).toEqual(["permissions.request"]);
});

test("without a key of its own the app refuses every call", async () => {
  const app = link({ key: undefined });
  await wait(() => app.got.length);
  app.send({ type: "call", id: "1", method: "app.status", params: {}, key: "" });
  await wait(() => app.results().length);
  expect(app.results()[0].ok).toBe(false);
  expect(sameKey("", "")).toBe(false);
  expect(sameKey("abc", "abcd")).toBe(false);
});

test("crash reporting is switched only by a plain yes or no", async () => {
  const app = link();
  await wait(() => app.got.length);
  for (const [id, params] of [["1", { enabled: "no" }], ["2", {}], ["3", { enabled: false }]] as const) app.send({ type: "call", id, method: "telemetry.set", params, key: "right" });
  await wait(() => app.results().length === 3);
  expect(app.results().map((frame) => [frame.id, frame.ok]).sort()).toEqual([["1", false], ["2", false], ["3", true]]);
  expect(app.ran).toEqual(["telemetry.set"]);
});

test("a flood of calls is cut off", async () => {
  const app = link();
  await wait(() => app.got.length);
  for (let i = 0; i < 60; i++) app.send({ type: "call", id: String(i), method: "app.status", params: {}, key: "right" });
  await wait(() => app.results().length === 60);
  expect(app.ran.length).toBe(40);
});

test("comes back after a dropped connection, and says when a chat was shown", async () => {
  const app = link();
  await wait(() => app.got.length === 1);
  app.drop();
  await wait(() => app.got.length === 2);
  await Bun.sleep(30);
  const shown = client!.showChat("thr_00000000000000000000000001");
  await wait(() => app.got.some((frame) => frame.type === "show_chat"));
  app.send({ type: "shown", id: app.got.find((frame) => frame.type === "show_chat").id });
  expect(await shown).toBe(true);
  expect(await client!.showChat("thr_00000000000000000000000001", 50)).toBe(false);
});

test("without a token it waits instead of connecting", async () => {
  const app = link({ token: undefined });
  await Bun.sleep(80);
  expect(app.got).toEqual([]);
  expect(await client!.showChat("x")).toBe(false);
});

test("the browser's tabs are taken only with the right key, and are not in the app's log", async () => {
  const app = link(), said: string[] = [], keep = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  await wait(() => app.got.length);
  for (const name of Object.keys(keep) as (keyof typeof keep)[]) console[name] = (...words: unknown[]) => { said.push(Bun.inspect(words)); };
  try {
    const params = { sent: 1, dark: false, tabs: [{ id: "t1", title: "zebracrossing", url: "https://zebracrossing.test/" }] };
    app.send({ type: "call", id: "1", method: "search.open", params, key: "wrong" });
    app.send({ type: "call", id: "2", method: "search.open", params, key: "right" });
    await wait(() => app.results().length === 2);
  } finally { Object.assign(console, keep); }
  expect(app.ran).toEqual(["search.open"]);
  expect(said.join()).not.toContain("zebracrossing");
  void client!.showTab("t1");
  await wait(() => app.got.some((frame) => frame.type === "show_tab"));
  expect(app.got.at(-1)).toMatchObject({ type: "show_tab", tab: "t1" });
});
