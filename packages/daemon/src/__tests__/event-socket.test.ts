import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { connect, type Socket } from "node:net";
import type { HelmStreamEvent } from "@helm/protocol";
import { EventHub, type EventFrame } from "../stream/event-hub";
import { cleanupDirs, openStream, startDaemon, until, type TestDaemon } from "./helpers";

const MB = 1024 * 1024;
/** Bun's send buffer (16 MB) plus what the kernel takes for a loopback socket that nobody reads. */
const OVERFLOW = 32 * MB;

let t: TestDaemon;
const raws: RawClient[] = [];
let lastServerSocket: ServerWebSocket;
const hub = () => (t.daemon as unknown as { hub: EventHub }).hub;
const subscribers = () => (hub() as unknown as { listeners: Set<unknown> }).listeners.size;

const durable = (i: number, chars = 0) =>
  ({ type: "pod.status", podId: `pod_${i}`, status: "online", pad: "é".repeat(chars) }) as unknown as HelmStreamEvent;
const liveOnly = (delta: string) =>
  ({ type: "message.delta", threadId: "t", runId: "r", messageId: "m", delta }) as unknown as HelmStreamEvent;

/** A WebSocket client over plain TCP, so a test can stop reading and see the exact bytes on the wire. */
class RawClient {
  readonly texts: string[] = [];
  closed = false;
  private buffer: Buffer[] = [];
  private size = 0;

  private constructor(private readonly socket: Socket) {
    socket.on("data", (chunk) => this.read(chunk));
    socket.on("close", () => (this.closed = true));
    socket.on("error", () => {});
  }

  static async open(query = ""): Promise<RawClient> {
    const port = Number(new URL(t.url).port);
    const socket = connect(port, "127.0.0.1");
    const client = new RawClient(socket);
    raws.push(client);
    socket.write(`GET /ws/events${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await until(() => client.texts.some((text) => text.includes('"kind":"hello"')));
    return client;
  }

  /** Subscribed clients only: resolves once the daemon has handled the subscribe. */
  static async subscribed(query = ""): Promise<RawClient> {
    const client = await RawClient.open(query);
    const before = subscribers();
    client.send({ kind: "subscribe", topics: [] });
    await until(() => subscribers() === before + 1);
    return client;
  }

  send(value: unknown): void {
    const payload = Buffer.from(JSON.stringify(value));
    const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0xfe, payload.length >> 8, payload.length & 255]);
    this.socket.write(Buffer.concat([head, Buffer.alloc(4), payload]));
  }
  stall(): void { this.socket.pause(); }
  resume(): void { this.socket.resume(); }
  destroy(): void { this.socket.destroy(); }
  get frames(): EventFrame[] {
    return this.texts.map((text) => JSON.parse(text)).filter((frame) => frame.kind === "event");
  }

  private handshake = false;
  private read(chunk: string | Buffer): void {
    if (typeof chunk === "string") return;
    this.buffer.push(chunk);
    this.size += chunk.length;
    if (this.size < this.need) return;
    let data = Buffer.concat(this.buffer);
    if (!this.handshake) {
      const end = data.indexOf("\r\n\r\n");
      if (end < 0) return;
      this.handshake = true;
      data = data.subarray(end + 4);
    }
    this.need = 0;
    for (;;) {
      if (data.length < 2) break;
      let length = data[1]! & 127, offset = 2;
      if (length === 126) { if (data.length < 4) break; length = data.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (data.length < 10) break; length = Number(data.readBigUInt64BE(2)); offset = 10; }
      if (data.length < offset + length) { this.need = offset + length; break; }
      if ((data[0]! & 15) === 1) this.texts.push(data.toString("utf8", offset, offset + length));
      data = data.subarray(offset + length);
    }
    this.buffer = [data];
    this.size = data.length;
  }
  private need = 0;
}

/** Publish `bytes` of live-only events in 100 KB pieces, letting sockets drain in between. */
async function publishLive(bytes: number, done: () => boolean = () => false): Promise<number> {
  const chunk = "x".repeat(100_000);
  let sent = 0;
  while (sent < bytes && !done()) {
    t.daemon.hub.publish(liveOnly(chunk));
    sent += chunk.length;
    if (sent % 1_000_000 === 0) await Bun.sleep(1);
  }
  return sent;
}

beforeAll(async () => {
  t = await startDaemon();
  const daemon = t.daemon as unknown as { wsOpen(ws: ServerWebSocket): void };
  const wsOpen = daemon.wsOpen;
  daemon.wsOpen = function (ws) {
    lastServerSocket = ws;
    wsOpen.call(this, ws);
  };
});
afterEach(() => {
  for (const raw of raws.splice(0)) raw.destroy();
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

describe("a client that stops reading", () => {
  test("is closed on the first dropped event and cleaned up, resumes without a durable gap, and never affects a healthy client", async () => {
    const base = subscribers();
    const registered = async () => (await t.daemon.updates.localStatus()).clients.map((c) => c.clientId);
    const clientId = "0b0e0e6e-8f0c-4b0a-9a55-1c2d3e4f5a6b";
    const healthy = await RawClient.subscribed();
    const stalled = await RawClient.subscribed(`?clientId=${clientId}&clientKind=desktop&clientVersion=1.0.0&clientPlatform=linux`);
    expect(await registered()).toContain(clientId);
    const since = hub().lastSeq;
    stalled.stall();

    const published: EventFrame[] = [];
    for (let i = 0; i < OVERFLOW / 100_000; i++) {
      published.push(hub().publish(liveOnly("x".repeat(100_000))));
      if (i % 10 === 0) published.push(hub().publish(durable(i)));
      if (i % 10 === 0) await Bun.sleep(1);
    }
    expect(subscribers()).toBe(base + 1);
    expect(await registered()).not.toContain(clientId);

    // The healthy neighbour got every frame, in order.
    await until(() => healthy.frames.at(-1)?.seq === hub().lastSeq);
    const seqs = healthy.frames.filter((f) => f.seq > since).map((f) => f.seq);
    expect(seqs).toEqual(Array.from({ length: hub().lastSeq - since }, (_, i) => since + 1 + i));
    expect(healthy.closed).toBe(false);

    // Once it reads again, the stalled one sees a gapless prefix and then the close.
    stalled.resume();
    await until(() => stalled.closed);
    const got = stalled.frames.filter((f) => f.seq > since).map((f) => f.seq);
    expect(got).toEqual(Array.from({ length: got.length }, (_, i) => since + 1 + i));
    const again = await RawClient.open();
    again.send({ kind: "subscribe", topics: [], sinceSeq: got.at(-1) ?? since });
    const expected = published.filter((f) => f.event.type === "pod.status" && f.seq > (got.at(-1) ?? since)).map((f) => f.seq);
    expect(expected.length).toBeGreaterThan(0);
    await until(() => again.frames.filter((f) => f.event.type === "pod.status").length >= expected.length);
    expect(again.frames.filter((f) => f.event.type === "pod.status").map((f) => f.seq)).toEqual(expected);
  }, 20_000);

  test("is closed when an RPC result is dropped, so the caller is not left waiting", async () => {
    const client = await RawClient.subscribed();
    const base = subscribers();
    const server = lastServerSocket;
    client.stall();
    // Fill the socket to just past the limit; the next send is the one that is dropped.
    await publishLive(OVERFLOW, () => server.getBufferedAmount() > 16 * MB);
    expect(server.getBufferedAmount()).toBeGreaterThan(16 * MB);
    expect(subscribers()).toBe(base);
    client.send({ kind: "rpc", request: { id: "late", method: "system.health", params: {} } });
    await until(() => subscribers() === base - 1);
    client.resume();
    await until(() => client.closed);
    expect(client.texts.some((text) => text.includes('"late"'))).toBe(false);
  }, 20_000);

  test("is closed when it stalls during a replay and live events pile up behind it", async () => {
    const since = hub().lastSeq;
    for (let i = 0; i < 300; i++) t.daemon.hub.publish(durable(i, 10_000));
    const base = subscribers();
    const client = await RawClient.open();
    client.stall();
    client.send({ kind: "subscribe", topics: [], sinceSeq: since });
    await until(() => subscribers() === base + 1);
    const sent = await publishLive(2 * OVERFLOW, () => subscribers() === base);
    expect(subscribers()).toBe(base);
    // The replay itself does not use up the allowance for live events.
    expect(sent).toBeGreaterThan(16 * MB);
  }, 20_000);
});

describe("replay", () => {
  test("larger than the socket limit arrives whole, before newer live events, on one connection", async () => {
    const since = hub().lastSeq;
    const expected: string[] = [];
    for (let i = 0; i < 2500; i++) expected.push(JSON.stringify(hub().publish(durable(i, 8_000))));
    expect(expected.reduce((n, text) => n + Buffer.byteLength(text), 0)).toBeGreaterThan(2 * 16 * MB);
    const client = await RawClient.open();
    const before = subscribers();
    client.send({ kind: "subscribe", topics: [], sinceSeq: since });
    await until(() => subscribers() === before + 1);
    const received = client.frames.length;
    expect(received).toBeLessThan(expected.length);
    expected.push(JSON.stringify(hub().publish(liveOnly("during the replay"))), JSON.stringify(hub().publish(durable(0))));
    // A topic change half-way keeps what is still queued.
    client.send({ kind: "subscribe", topics: ["pod"] });
    await until(() => client.texts.length > expected.length + 1, 15_000);
    expect(client.closed).toBe(false);
    // The replies in progress come after the replay and before anything newer.
    const texts = client.texts.slice(1);
    expect(texts.splice(2500, 1)[0]).toContain('"type":"message.live"');
    expect(texts).toEqual(expected);
    // Caught up: live events go straight out again.
    const last = JSON.stringify(hub().publish(durable(1)));
    await until(() => client.texts.at(-1) === last);
  }, 30_000);
});

describe("wire format", () => {
  test("one serialisation per publish, shared by every subscriber, with the bytes JSON.stringify gives", () => {
    const own = new EventHub();
    let calls = 0;
    const event = { type: "message.delta", delta: { toJSON: () => (calls++, "é\u2028🙂") } } as unknown as HelmStreamEvent;
    const texts: string[] = [];
    own.publish(event);
    expect(calls).toBe(0); // nobody asked
    for (let i = 0; i < 3; i++) own.subscribe((_frame, json) => texts.push(json()));
    const frame = own.publish(event);
    expect(calls).toBe(1);
    expect(texts).toEqual(Array(3).fill(JSON.stringify(frame)));
  });

  test("WebSocket and SSE clients receive exactly the serialised frame", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${t.url}/api/events/stream`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    let sse = "";
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        sse += new TextDecoder().decode(value);
      }
    })().catch(() => {});
    const client = await RawClient.subscribed();
    await until(() => sse.includes("event: hello"));
    const frames = [hub().publish(liveOnly("é\u2028🙂\n")), hub().publish(durable(1, 3)), hub().publish({ type: "heartbeat" } as HelmStreamEvent)];
    const block = (f: EventFrame) => `${f.event.type === "heartbeat" ? "" : `id: ${f.seq}\n`}event: ${f.event.type}\ndata: ${JSON.stringify(f)}\n\n`;
    await until(() => client.texts.length >= 4 && sse.includes("event: heartbeat"));
    expect(client.texts.slice(-3)).toEqual(frames.map((f) => JSON.stringify(f)));
    expect(sse.endsWith(frames.map(block).join(""))).toBe(true);
    ctrl.abort();
  });
});

test("openStream clients still get RPC results over the socket", async () => {
  const s = await openStream(t.url);
  s.send({ kind: "rpc", request: { id: "ok", method: "system.health", params: {} } });
  s.send({ kind: "rpc", request: { id: "bad" } });
  expect(await s.waitFor((f) => f.kind === "rpc_result" && f.response.id === "ok")).toMatchObject({ response: { ok: true } });
  expect(await s.waitFor((f) => f.kind === "rpc_result" && f.response.id === "bad")).toMatchObject({ response: { ok: false } });
  s.close();
});
