import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FLAGSHIP_MODEL, HelmServerFrame, type HelmStreamEvent } from "@helm/protocol";
import { MockLlmProvider, type LlmRequest, type MockScript } from "../llm/router";
import { CHAT_TITLE_SYSTEM } from "../agents/chat-titler";
import { createHelmDaemon, type HelmDaemon, type HelmDaemonOptions } from "../server";
import { HarnessAccess } from "../acp/access";
import type { Env } from "../acp/presets";
import { silentLogger } from "../util/log";
import type { DaemonConfigInput } from "../config";

export const OWNER_TOKEN = "owner-token-for-tests";
export const CHROME_TOKEN = "chrome-token-for-tests";
export const MESH_TOKEN = "mesh-token-for-tests";

/** Deterministic stand-ins for internal completions (no model involved). */
export interface InternalStub {
  /** `chat_title` completions (Chat Titler); the default answers "Test chat title". */
  title: (req: LlmRequest) => { title: string };
  titleCalls: LlmRequest[];
}

/** Wrap a mock script so internal completions (chat titles) never consume or confuse it. */
export function withInternalStub(script: MockScript, stub: InternalStub): MockScript {
  let i = 0;
  return (req) => {
    if (req.system.startsWith(CHAT_TITLE_SYSTEM.slice(0, 40))) {
      stub.titleCalls.push(req);
      return { text: JSON.stringify(stub.title(req)) };
    }
    const n = i++;
    if (typeof script === "function") return script(req, n);
    return script[Math.min(n, script.length - 1)] ?? { text: "" };
  };
}

/** Harnesses run with the computer's own login: no Hub. */
export const ownAccess = (env: Env): HarnessAccess => new HarnessAccess({ env, clientVersion: "test", logger: silentLogger });

export interface TestDaemon {
  daemon: HelmDaemon;
  llm: MockLlmProvider;
  /** Deterministic internal-completion answers (override `title` per test). */
  internal: InternalStub;
  url: string;
  rpc<T = any>(method: string, params?: unknown, headers?: Record<string, string>): Promise<T>;
  rpcRaw(method: string, params?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  stop(): Promise<void>;
}

const dirs: string[] = [];

export async function startDaemon(
  opts: {
    script?: MockScript;
    config?: DaemonConfigInput;
    /**
     * `mock` (default): internal completions (chat titles, memory
     * writer) go to the scripted mock LLM, never to a real harness found on the machine.
     */
    internalModel?: "mock" | "real";
  } & Omit<HelmDaemonOptions, "config"> = {},
): Promise<TestDaemon> {
  const dataDir = mkdtempSync(join(tmpdir(), "helmd-test-"));
  dirs.push(dataDir);
  const internal: InternalStub = { title: () => ({ title: "Test chat title" }), titleCalls: [] };
  const llm = new MockLlmProvider(withInternalStub(opts.script ?? [{ text: "ok" }], internal), { id: "anthropic" });
  const setScript = llm.setScript.bind(llm);
  llm.setScript = (script: MockScript) => setScript(withInternalStub(script, internal));
  const daemon = await createHelmDaemon({
    logger: silentLogger,
    background: false,
    memoryWriterSettleMs: 60_000,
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
      enablePlaywright: !!(opts.cdpBrowser || opts.cdpTransport),
      podName: "test-pod",
      syncIntervalMs: 60_000,
      ...opts.config,
    },
    env: { ...(opts.env ?? {}), HELM_TEST_INTERNAL_LLM: "test" },
  });
  if ((opts.internalModel ?? "mock") === "mock") {
    daemon.runtime.setInternalModel({ mode: "cloud", provider: "anthropic", model: "claude-haiku-5-5", apiKeyEnvOrRef: "env:HELM_TEST_INTERNAL_LLM", fallback: false });
  }
  const url = daemon.url;
  let n = 0;
  const rpcRaw = async (method: string, params?: unknown, headers?: Record<string, string>) => {
    const reqHeaders: Record<string, string> = headers === undefined
      ? { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}` }
      : { "content-type": "application/json", ...headers };
    const res = await fetch(`${url}/api/rpc`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({ id: `t-${++n}`, method, params }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return {
    daemon,
    llm,
    internal,
    url,
    rpcRaw,
    async rpc(method, params, headers) {
      const hasAuth = headers && Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
      const authHeaders = hasAuth ? headers : { authorization: `Bearer ${OWNER_TOKEN}`, ...headers };
      const { body } = await rpcRaw(method, params, authHeaders);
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
  const resolvedHeaders = headers ?? (path.includes("token=") ? undefined : { authorization: `Bearer ${OWNER_TOKEN}` });
  const ws = resolvedHeaders
    ? new WebSocket(url.replace(/^http/, "ws") + path, { headers: resolvedHeaders } as unknown as string[])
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
  const waitFor = (pred: (f: HelmServerFrame) => boolean, timeoutMs = 15_000) =>
    new Promise<HelmServerFrame>((resolve, reject) => {
      const found = frames.find(pred);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
      waiters.push({ pred, resolve: (f) => (clearTimeout(timer), resolve(f)) });
    });
  const waitEvent = <T extends HelmStreamEvent["type"]>(type: T, pred: (e: Extract<HelmStreamEvent, { type: T }>) => boolean = () => true, timeoutMs = 15_000) =>
    waitFor((f) => f.kind === "event" && f.event.type === type && pred(f.event as Extract<HelmStreamEvent, { type: T }>), timeoutMs).then(
      (f) => (f as Extract<HelmServerFrame, { kind: "event" }>).event as Extract<HelmStreamEvent, { type: T }>,
    );
  return { ws, frames, waitFor, waitEvent, send: (v: unknown) => ws.send(JSON.stringify(v)), close: () => ws.close() };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => T | Promise<T>, timeoutMs = 15_000, everyMs = 20): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error("until: timed out");
    await sleep(everyMs);
  }
}
