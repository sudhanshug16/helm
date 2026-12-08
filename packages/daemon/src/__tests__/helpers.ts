import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FLAGSHIP_MODEL, HelmServerFrame, type HelmStreamEvent } from "@helm/protocol";
import { MockLlmProvider, type MockScript } from "../llm/router";
import { createHelmDaemon, type HelmDaemon, type HelmDaemonOptions } from "../server";
import { silentLogger } from "../util/log";
import type { DaemonConfigInput } from "../config";

export const OWNER_TOKEN = "owner-token-for-tests";
export const CHROME_TOKEN = "chrome-token-for-tests";
export const MESH_TOKEN = "mesh-token-for-tests";

export interface TestDaemon {
  daemon: HelmDaemon;
  llm: MockLlmProvider;
  url: string;
  rpc<T = any>(method: string, params?: unknown, headers?: Record<string, string>): Promise<T>;
  rpcRaw(method: string, params?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  stop(): Promise<void>;
}

const dirs: string[] = [];

export async function startDaemon(
  opts: { script?: MockScript; config?: DaemonConfigInput } & Omit<HelmDaemonOptions, "config"> = {},
): Promise<TestDaemon> {
  const dataDir = mkdtempSync(join(tmpdir(), "helmd-test-"));
  dirs.push(dataDir);
  const llm = new MockLlmProvider(opts.script ?? [{ text: "ok" }], { id: "anthropic" });
  const daemon = await createHelmDaemon({
    logger: silentLogger,
    background: false,
    playwrightLoader: () => Promise.reject(new Error("playwright not installed in tests")),
    learnerSettleMs: 60_000,
    ...opts,
    // Deterministic seeded Main agent (no ACP harness detection on the test machine).
    mainAgentModel: opts.mainAgentModel ?? DEFAULT_FLAGSHIP_MODEL,
    llmProviders: { anthropic: llm, ...opts.llmProviders },
    config: {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      dbPath: ":memory:",
      ownerToken: OWNER_TOKEN,
      chromeToken: CHROME_TOKEN,
      meshToken: MESH_TOKEN,
      tailscale: false,
      enablePlaywright: !!(opts.cdpBrowser || opts.cdpTransport || opts.playwrightLoader),
      podName: "test-pod",
      syncIntervalMs: 60_000,
      ...opts.config,
    },
    env: opts.env ?? {},
  });
  const url = daemon.url;
  let n = 0;
  const rpcRaw = async (method: string, params?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ id: `t-${++n}`, method, params }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return {
    daemon,
    llm,
    url,
    rpcRaw,
    async rpc(method, params, headers) {
      const { body } = await rpcRaw(method, params, headers);
      if (!body.ok) throw new Error(`${method}: ${body.error.code} ${body.error.message}`);
      return body.result;
    },
    async stop() {
      await daemon.stop();
    },
  };
}

export function cleanupDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** Open a `/ws/events`-style socket and collect frames. */
export async function openStream(url: string, path = "/ws/events", headers?: Record<string, string>) {
  const frames: HelmServerFrame[] = [];
  const waiters: { pred: (f: HelmServerFrame) => boolean; resolve: (f: HelmServerFrame) => void }[] = [];
  const ws = headers
    ? new WebSocket(url.replace(/^http/, "ws") + path, { headers } as unknown as string[])
    : new WebSocket(url.replace(/^http/, "ws") + path);
  ws.onmessage = (ev) => {
    const frame = HelmServerFrame.parse(JSON.parse(String(ev.data)));
    frames.push(frame);
    for (const w of [...waiters]) {
      if (w.pred(frame)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(frame);
      }
    }
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
  });
  const waitFor = (pred: (f: HelmServerFrame) => boolean, timeoutMs = 5000) =>
    new Promise<HelmServerFrame>((resolve, reject) => {
      const found = frames.find(pred);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
      waiters.push({ pred, resolve: (f) => (clearTimeout(timer), resolve(f)) });
    });
  const waitEvent = <T extends HelmStreamEvent["type"]>(type: T, pred: (e: Extract<HelmStreamEvent, { type: T }>) => boolean = () => true, timeoutMs = 5000) =>
    waitFor((f) => f.kind === "event" && f.event.type === type && pred(f.event as Extract<HelmStreamEvent, { type: T }>), timeoutMs).then(
      (f) => (f as Extract<HelmServerFrame, { kind: "event" }>).event as Extract<HelmStreamEvent, { type: T }>,
    );
  return { ws, frames, waitFor, waitEvent, send: (v: unknown) => ws.send(JSON.stringify(v)), close: () => ws.close() };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => T | Promise<T>, timeoutMs = 5000, everyMs = 20): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error("until: timed out");
    await sleep(everyMs);
  }
}
