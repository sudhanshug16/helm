import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FLAGSHIP_MODEL, HelmServerFrame, type HelmStreamEvent } from "@helm/protocol";
import { MockLlmProvider, type LlmRequest, type MockScript, type MockTurn } from "../llm/router";
import { AUTHZ_JUDGE_SYSTEM, type AuthzJudgeReply } from "../policy/authz-judge";
import { HABIT_LEARNER_SYSTEM, type HabitLearnerReply } from "../policy/habit-learner";
import { CHAT_TITLE_SYSTEM } from "../agents/chat-titler";
import { createHelmDaemon, type HelmDaemon, type HelmDaemonOptions } from "../server";
import { silentLogger } from "../util/log";
import type { DaemonConfigInput } from "../config";

export const OWNER_TOKEN = "owner-token-for-tests";
export const CHROME_TOKEN = "chrome-token-for-tests";
export const MESH_TOKEN = "mesh-token-for-tests";

/** An owner message that greenlights the pending action ("yes", "go ahead", "send it"). */
export const GREENLIGHT_RE = /\[Owner\][^\n]*\b(yes|yep|go ahead|send it|do it|ship it|approved?|confirmed?|please do)\b/i;
export const REFUSED_RE = /\[Owner\]\s*(no|nope|don'?t|do not|stop|cancel)\b/i;

/** Deterministic stand-ins for the internal `authz_judge` / `habit_learner` completions (no model involved). */
export interface AuthzStub {
  judge: (req: LlmRequest) => AuthzJudgeReply;
  learner: (req: LlmRequest) => HabitLearnerReply;
  judgeCalls: LlmRequest[];
  learnerCalls: LlmRequest[];
  /** `chat_title` completions (Chat Titler); the default answers "Test chat title". */
  title: (req: LlmRequest) => { title: string };
  titleCalls: LlmRequest[];
}

const userText = (req: LlmRequest) => req.messages.flatMap((m) => m.content.map((b) => (b.type === "text" ? b.text : ""))).join("\n");

/** Default judge: allow only when the newest human message is an [Owner] greenlight; deny on a refusal; else ask in chat. */
export function defaultJudge(req: LlmRequest): AuthzJudgeReply {
  const convo = userText(req).split("## Recent conversation")[1] ?? "";
  const owner = convo.split("\n").filter((l) => l.startsWith("[Owner]") || l.startsWith("[Teammate")).at(-1) ?? "";
  if (REFUSED_RE.test(owner)) return { verdict: "deny", basis: "user_refused", reason: "the owner said no" };
  if (GREENLIGHT_RE.test(owner)) return { verdict: "allow", basis: "chat_explicit", reason: "the owner said go ahead" };
  return { verdict: "needs_confirmation", basis: "none", reason: "no explicit go-ahead from the owner" };
}

/** Default learner: record the approval on its exact target (no generalization). */
export function defaultLearner(req: LlmRequest): HabitLearnerReply {
  const m = /greenlit this high-impact action in chat: ([\w.*-]+) on (\S+)/.exec(userText(req));
  return m ? { action: "record_approval", actionKey: m[1]!, targetPattern: m[2]!, contextSummary: `${m[1]} on ${m[2]}` } : { action: "none", actionKey: "", targetPattern: "", contextSummary: "" };
}

/** Wrap a mock script so internal judge / learner completions never consume or confuse it. */
export function withAuthzStub(script: MockScript, stub: AuthzStub): MockScript {
  let i = 0;
  return (req, callIndex) => {
    if (req.system.startsWith(AUTHZ_JUDGE_SYSTEM.slice(0, 40))) {
      stub.judgeCalls.push(req);
      return { text: JSON.stringify(stub.judge(req)) };
    }
    if (req.system.startsWith(HABIT_LEARNER_SYSTEM.slice(0, 40))) {
      stub.learnerCalls.push(req);
      return { text: JSON.stringify(stub.learner(req)) };
    }
    if (req.system.startsWith(CHAT_TITLE_SYSTEM.slice(0, 40))) {
      stub.titleCalls.push(req);
      return { text: JSON.stringify(stub.title(req)) };
    }
    void callIndex;
    const n = i++;
    if (typeof script === "function") return script(req, n);
    return (script[Math.min(n, script.length - 1)] ?? { text: "" }) as MockTurn;
  };
}

export interface TestDaemon {
  daemon: HelmDaemon;
  llm: MockLlmProvider;
  /** Deterministic judge / learner answers (override `judge` / `learner` per test). */
  authz: AuthzStub;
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
     * `mock` (default): internal completions (judge, learner, memory
     * writer) go to the scripted mock LLM, never to a real harness found on the machine.
     */
    internalModel?: "mock" | "real";
  } & Omit<HelmDaemonOptions, "config"> = {},
): Promise<TestDaemon> {
  const dataDir = mkdtempSync(join(tmpdir(), "helmd-test-"));
  dirs.push(dataDir);
  const authz: AuthzStub = { judge: defaultJudge, learner: defaultLearner, judgeCalls: [], learnerCalls: [], title: () => ({ title: "Test chat title" }), titleCalls: [] };
  const llm = new MockLlmProvider(withAuthzStub(opts.script ?? [{ text: "ok" }], authz), { id: "anthropic" });
  const setScript = llm.setScript.bind(llm);
  llm.setScript = (script: MockScript) => setScript(withAuthzStub(script, authz));
  const daemon = await createHelmDaemon({
    logger: silentLogger,
    background: false,
    playwrightLoader: () => Promise.reject(new Error("playwright not installed in tests")),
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
      enablePlaywright: !!(opts.cdpBrowser || opts.cdpTransport || opts.playwrightLoader),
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
    authz,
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
