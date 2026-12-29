import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { gunzipSync } from "node:zlib";
import { acceptsGzip, gzipJson, isCompressible, isLocalCaller, MIN_GZIP_BYTES } from "../util/rpc-gzip";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const REMOTE_IP = "100.64.0.7";
const TAILNET_HOST = "100.75.158.99:4242";

describe("isLocalCaller", () => {
  const h = (headers: Record<string, string>) => new Headers(headers);

  test("the desktop on this machine is local", () => {
    for (const [ip, host] of [["127.0.0.1", "127.0.0.1:4242"], ["::1", "[::1]:4242"], ["::ffff:127.0.0.1", "localhost:4242"]] as const) {
      expect(isLocalCaller(h({ host }), ip)).toBe(true);
    }
  });

  test("a remote address is not, whatever Host it sends", () => {
    expect(isLocalCaller(h({ host: TAILNET_HOST }), REMOTE_IP)).toBe(false);
    expect(isLocalCaller(h({ host: "localhost:4242" }), REMOTE_IP)).toBe(false);
    expect(isLocalCaller(h({ host: "localhost:4242" }), undefined)).toBe(false);
  });

  test("a remote client behind a local proxy is not local, though its connection is loopback", () => {
    // `tailscale serve` keeps the public Host and adds X-Forwarded-For.
    expect(isLocalCaller(h({ host: "pod.example.ts.net", "x-forwarded-for": REMOTE_IP }), "127.0.0.1")).toBe(false);
    expect(isLocalCaller(h({ host: "pod.example.ts.net" }), "127.0.0.1")).toBe(false);
    // Proxies that rewrite Host to the upstream still announce themselves.
    for (const name of ["x-forwarded-for", "forwarded", "via"]) expect(isLocalCaller(h({ host: "127.0.0.1:4242", [name]: "x" }), "127.0.0.1")).toBe(false);
  });

  test("a local app using the pod's own Tailscale URL is local", () => {
    expect(isLocalCaller(h({ host: TAILNET_HOST }), "100.75.158.99", "100.75.158.99")).toBe(true);
    expect(isLocalCaller(h({ host: TAILNET_HOST }), REMOTE_IP, "100.75.158.99")).toBe(false);
  });
});

test("acceptsGzip reads the header clients really send, and honours q=0", () => {
  for (const yes of ["gzip", "gzip, deflate, br", "gzip, deflate, br, zstd", "br, GZIP;q=0.5", "x-gzip"]) expect(acceptsGzip(yes)).toBe(true);
  for (const no of [null, "", "identity", "br", "gzip;q=0", "gzip; q=0.0, identity", "*"]) expect(acceptsGzip(no)).toBe(false);
});

test("replies that carry credentials or connection settings are never compressed", () => {
  for (const method of [
    "mesh.join_info", "browser.pairing", "mcp.oauth.start", "mcp.servers.list", "connectors.list", "hub.status", "secrets.list",
    "secrets.requests.list", "debug.inspectChat", "debug.publishChat", "system.diagnostics_bundle", "tools.call", "cli.list",
    "events.list", "automations.get", "slack.session.status", undefined, "constructor",
  ]) expect(isCompressible(method)).toBe(false);
  for (const method of ["threads.messages", "threads.list", "tasks.list"]) expect(isCompressible(method)).toBe(true);
});

describe("gzipJson", () => {
  test("compresses off the event loop: timers keep firing during a large reply", async () => {
    const body = { items: Array.from({ length: 60_000 }, (_, i) => ({ id: `task_${i}`, title: `Task ${i} ${Math.sin(i)}`, note: "some repeated text here" })) };
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    const pending = gzipJson(body, 200, "gzip");
    // The synchronous part (stringify) has run by now; everything counted below happens while gzip works.
    ticks = 0;
    const res = await pending;
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(await res.arrayBuffer()).toString()).toBe(JSON.stringify(body));
  });

  test("sends the original when gzip would not make it smaller", async () => {
    const body = Array.from(crypto.getRandomValues(new Uint16Array(3000)), (n) => String.fromCharCode(0x4e00 + (n % 20_000))).join("");
    const res = await gzipJson(body, 200, "gzip");
    const bytes = Buffer.from(await res.arrayBuffer());
    const text = res.headers.get("content-encoding") === "gzip" ? gunzipSync(bytes).toString() : bytes.toString();
    expect(text).toBe(JSON.stringify(body));
    expect(bytes.length).toBeLessThanOrEqual(Buffer.byteLength(JSON.stringify(body)));
  });
});

describe("POST /api/rpc", () => {
  let d: TestDaemon;
  let threadId: string;
  beforeAll(async () => {
    d = await startDaemon();
    threadId = d.daemon.core.createThread({ title: "Long", kind: "side_chat" }).id;
    for (let i = 0; i < 12; i++) d.daemon.core.replyToThread(threadId, { content: `Message ${i}: naïve 日本語 🎉 ${"lorem ipsum dolor ".repeat(30)}`, authorType: "owner", authorId: "owner" });
  });
  afterAll(async () => {
    await d.stop();
    cleanupDirs();
  });

  /** One raw HTTP/1.1 exchange, so nothing decodes or adds headers behind the test's back. */
  const raw = (method: string, params: unknown, headers: Record<string, string>, verb = "POST") =>
    new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
      const body = JSON.stringify({ id: "r1", method, params });
      const chunks: Buffer[] = [];
      const socket = connect(d.daemon.port, "127.0.0.1", () => {
        const all = { host: `127.0.0.1:${d.daemon.port}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), connection: "close", ...headers };
        socket.write(`${verb} /api/rpc HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${body}`);
      });
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.on("error", reject);
      socket.on("close", () => {
        const all = Buffer.concat(chunks);
        const split = all.indexOf("\r\n\r\n");
        const [first = "", ...lines] = all.subarray(0, split).toString().split("\r\n");
        resolve({
          status: Number(first.split(" ")[1]),
          headers: Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]).filter(([k]) => k !== "date")),
          body: all.subarray(split + 4),
        });
      });
    });
  const proxied = { host: "pod.example.ts.net", "x-forwarded-for": REMOTE_IP, authorization: `Bearer ${OWNER_TOKEN}` };
  const messages = () => ["threads.messages", { threadId, limit: 40 }] as const;

  test("a loopback caller gets the same bytes and headers whether or not it accepts gzip", async () => {
    const plain = await raw(...messages(), {});
    const browser = await raw(...messages(), { "accept-encoding": "gzip, deflate, br, zstd" });
    expect(browser).toEqual(plain);
    expect(plain.headers).toEqual({ "content-type": "application/json", "content-length": String(plain.body.length), "x-frame-options": "DENY" });
  });

  test("a remote caller through a local proxy gets gzip that decodes to the same bytes", async () => {
    const plain = await raw(...messages(), {});
    const packed = await raw(...messages(), { ...proxied, "accept-encoding": "gzip" });
    expect(packed.status).toBe(200);
    expect(packed.headers).toMatchObject({ "content-encoding": "gzip", vary: "accept-encoding", "content-type": "application/json", "content-length": String(packed.body.length) });
    expect(gunzipSync(packed.body).equals(plain.body)).toBe(true);
    expect(packed.body.length * 2).toBeLessThan(plain.body.length);
  });

  test("a remote caller by address gets gzip too, and CORS headers survive", async () => {
    const res = await d.daemon.app.fetch(new Request("http://100.75.158.99:4242/api/rpc", {
      method: "POST", body: JSON.stringify({ id: "r1", method: messages()[0], params: messages()[1] }),
      headers: { host: TAILNET_HOST, origin: "http://localhost:5173", "accept-encoding": "gzip, deflate", authorization: `Bearer ${OWNER_TOKEN}` },
    }), { ip: REMOTE_IP });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(res.headers.get("vary")).toBe("accept-encoding, origin");
  });

  test("a remote caller without Accept-Encoding (plain curl) gets readable JSON", async () => {
    const plain = await raw(...messages(), {});
    for (const headers of [{}, { "accept-encoding": "identity" }, { "accept-encoding": "gzip;q=0" }] as Record<string, string>[]) {
      const res = await raw(...messages(), { ...proxied, ...headers });
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers.vary).toBe("accept-encoding");
      expect(res.body).toEqual(plain.body);
    }
  });

  test("small, secret-bearing, failed and unauthorized replies stay uncompressed", async () => {
    const gz = { ...proxied, "accept-encoding": "gzip" };
    const small = await raw("projects.list", {}, gz);
    expect(small.body.length).toBeLessThan(MIN_GZIP_BYTES);
    for (const res of [small, await raw("mesh.join_info", {}, gz), await raw("tools.list", {}, gz), await raw("threads.messages", { threadId: "nope" }, gz),
      await raw(...messages(), { ...gz, authorization: "Bearer wrong" })]) {
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(() => JSON.parse(res.body.toString())).not.toThrow();
    }
  });

  test("other routes are untouched for a remote caller that accepts gzip", async () => {
    const headers = { ...proxied, "accept-encoding": "gzip" };
    const stop = new AbortController();
    const sse = await fetch(`${d.url}/api/events/stream`, { headers, signal: stop.signal });
    expect(sse.headers.get("content-type")).toBe("text/event-stream");
    expect(sse.headers.get("content-encoding")).toBeNull();
    stop.abort();
    const { attachment } = await (async () => {
      const form = new FormData();
      form.append("file", new File(["text ".repeat(2000)], "notes.txt", { type: "text/plain" }));
      return await (await fetch(`${d.url}/api/attachments/upload`, { method: "POST", body: form, headers })).json() as { attachment: { id: string } };
    })();
    for (const path of ["/health", `/api/attachments/${attachment.id}`, `/v1/debug/chat?ref=${threadId}`]) {
      const res = await fetch(`${d.url}${path}`, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      await res.arrayBuffer();
    }
    expect((await raw(...messages(), headers, "HEAD")).headers["content-encoding"]).toBeUndefined();
  });

  test("Bun's fetch, which pods and tests use, decodes it transparently", async () => {
    const [method, params] = messages();
    const remote = await d.rpcRaw(method, params, proxied);
    const local = await d.rpcRaw(method, params);
    expect(remote.body.result).toEqual(local.body.result);
    expect(remote.body.result.items).toHaveLength(12);
  });
});
