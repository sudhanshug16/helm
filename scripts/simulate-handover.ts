#!/usr/bin/env bun
/**
 * Plays a turn that outlives its computer, with a real Hub and three real helmd processes: "laptop" takes the message,
 * its lid closes, and "cloud" or "desk" goes on. No model is asked: the agent is this file again (`agent` mode), an ACP
 * harness that streams text and runs slow shell tools, and that keeps to the rules helmd gives an agent that goes on.
 *
 *   bun scripts/simulate-handover.ts                  everything on this computer, in temp folders, on random ports
 *   bun scripts/simulate-handover.ts --only=warned,pinned   some of the scenarios (--list names them)
 *   bun scripts/simulate-handover.ts --no-mesh        connected through the Hub only, and not directly as well
 *   --helmd=PATH   use this helmd instead of compiling one     --keep   leave the temp folder (its path is printed)
 *
 * Other computers. `--pod=JSON`, up to three times, in the order laptop, cloud, desk; what is not given runs here:
 *   { "name": "cloud", "url": "http://127.0.0.1:4301",       how this script reaches it (it needs no login there, or "tokenEnv")
 *     "peerUrl": "http://10.0.0.5:4242",                     how the other pods reach it (default: url)
 *     "stop": "docker pause x", "cont": "docker unpause x",  close and open its lid
 *     "kill": "docker kill x", "start": "docker start x",    kill -9 and start again
 *     "cut": "docker network disconnect n x", "heal": "docker network connect n x",   nobody reaches it, and it nobody
 *     "localRpc": "docker exec -i x curl -sd @- -H content-type:application/json http://127.0.0.1:4242/api/rpc",
 *                                                            sends stdin as an RPC from that computer itself (power.*)
 *     "read": "docker exec x cat",                           prints a file of it, whose path is added
 *     "dir": "/tmp/sim", "agent": ["/sim/agent", "agent"] }  a folder there, and how to start this file there
 * (`bun build --compile scripts/simulate-handover.ts` makes a file that needs no bun.) Start its helmd with the same
 * HELM_RUN_TIMING, and the Hub too. `--hub=JSON`: { "url", "adminKeyEnv", "stop", "cont" }, for a Hub that already runs.
 *
 * HELM_RUN_TIMING, SIM_STEP_MS and SIM_WAIT_MS change the pace.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, request, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* ---------------------------------- the agent ---------------------------------- */

/** What the owner's message asks for. */
interface Plan {
  token: string;
  /** Each step writes its line into the ledger: "early", then it takes its time, or "late", after that. */
  steps: number;
  stepMs: number;
  effect: "early" | "late";
  /** The message has a file that the agent reads before anything else. */
  reads?: boolean;
}

const planOf = (text: string): Plan | undefined => {
  const json = [...text.matchAll(/PLAN:(\{.*?\}):END/g)].at(-1)?.[1];
  return json ? JSON.parse(json) as Plan : undefined;
};
const stepCommand = ({ token, stepMs, effect }: Plan, n: number, pod: string, dir: string): string => {
  const write = `echo "${n} ${pod}" >> ${join(dir, `ledger-${token}`)}`;
  const wait = `sleep ${stepMs / 1000}`;
  return `${effect === "early" ? `${write}; ${wait}` : `${wait}; ${write}`} # step ${n}.`;
};

/** An ACP harness on stdio. `log` gets a line for everything it does. */
function runAgent(pod: string, dir: string): void {
  mkdirSync(dir, { recursive: true });
  const log = (token: string, what: string) => appendFileSync(join(dir, `agent-${pod}.log`), `${JSON.stringify({ at: Date.now(), token, what })}\n`);
  const send = (message: object) => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const update = (sessionId: string, u: object) => send({ method: "session/update", params: { sessionId, update: u } });
  const cancelled = new Set<string>();
  let shell: { sessionId: string; pid: number } | undefined;
  let sessions = 0;

  async function prompt(id: unknown, sessionId: string, text: string): Promise<void> {
    cancelled.delete(sessionId);
    const end = (stopReason: string) => send({ id, result: { stopReason } });
    const say = async (words: string) => {
      for (const word of words.split(/(?<= )/)) {
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: word } });
        await Bun.sleep(5);
      }
    };
    const plan = planOf(text);
    if (!plan) return void (await say("Fine."), end("end_turn"));
    const { token } = plan;
    const ledger = join(dir, `ledger-${token}`);
    // As told by helmd: finished steps are not repeated, and the real state is checked before an unknown one is.
    const [finished = "", unknown = ""] = (text.split("<helm-go-on>")[1] ?? "").split("Steps with an UNKNOWN result");
    const goesOn = text.includes("<helm-go-on>");
    log(token, goesOn ? "goes on" : "starts");
    if (!goesOn) appendFileSync(ledger, "");
    if (plan.reads) {
      const file = text.match(/ saved at: ([^\]\n]+)\]/)?.[1];
      await say(file && existsSync(file) ? `Read ${readFileSync(file, "utf8").trim()}. ` : "The file is not here. ");
    }
    for (let n = 1; n <= plan.steps; n++) {
      if (finished.includes(`# step ${n}.`)) continue;
      if (unknown.includes(`# step ${n}.`)) {
        if (!existsSync(ledger)) {
          await say(`Unsure about step ${n}. `);
          continue;
        }
        if (readFileSync(ledger, "utf8").split("\n").some((line) => line.startsWith(`${n} `))) {
          await say(`Checked step ${n}. `);
          continue;
        }
      }
      await say(`Doing step ${n}. `);
      const command = stepCommand(plan, n, pod, dir);
      const toolCallId = `${token}-${n}-${pod}`;
      update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: "Bash", kind: "execute", status: "in_progress", rawInput: { command } });
      log(token, `step ${n}`);
      // In a process group of its own, as Claude Code and Codex do it.
      const child = Bun.spawn(["/bin/sh", "-c", command], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      shell = { sessionId, pid: child.pid };
      const code = await child.exited;
      shell = undefined;
      if (cancelled.has(sessionId)) return end("cancelled");
      log(token, `step ${n} done`);
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: code === 0 ? "completed" : "failed", rawOutput: { exitCode: code } });
      await Bun.sleep(150); // a model thinks
      if (cancelled.has(sessionId)) return end("cancelled");
    }
    await say(`Finished ${token}.`);
    log(token, "finished");
    end("end_turn");
  }

  function onMessage(m: { id?: unknown; method?: string; params?: any }): void {
    switch (m.method) {
      case "initialize": return void send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, mcpCapabilities: { http: true, sse: false }, promptCapabilities: {} }, authMethods: [] } });
      case "session/new": return void send({ id: m.id, result: { sessionId: `sim-${++sessions}` } });
      case "session/prompt": return void prompt(m.id, m.params.sessionId, (m.params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n"));
      case "session/cancel":
        cancelled.add(m.params.sessionId);
        if (shell?.sessionId === m.params.sessionId) try { process.kill(-shell!.pid, "SIGKILL"); } catch { /* it just ended */ }
        return;
      default: if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
    }
  }
  let buffer = "";
  process.stdin.on("data", (chunk: Buffer) => {
    const lines = (buffer + chunk.toString("utf8")).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line.trim()) onMessage(JSON.parse(line));
  });
  process.stdin.on("end", () => process.exit(0));
}

/* ---------------------------------- the computers ---------------------------------- */

interface PodSpec {
  name: string; url: string; peerUrl?: string; tokenEnv?: string; stop?: string; cont?: string; kill?: string; start?: string;
  cut?: string; heal?: string; localRpc?: string; read?: string; dir?: string; agent?: string[];
}
interface HubSpec { url: string; adminKeyEnv: string; stop?: string; cont?: string }

interface Computer {
  name: string;
  url: string;
  peerUrl: string;
  token?: string;
  /** Agent files are here, on that computer. */
  dir: string;
  agent: string[];
  id: string;
  stop(): Promise<void>;
  cont(): Promise<void>;
  kill(): Promise<void>;
  start(): Promise<void>;
  /** It stays awake, but reaches nobody, and nobody reaches it. */
  cut(): Promise<void>;
  heal(): Promise<void>;
  /** From that computer itself. */
  local(method: string, params?: object): Promise<any>;
  read(path: string): Promise<string>;
  /** What a killed helmd left running there; only known on this computer. */
  leftovers(): number;
}

const root = join(import.meta.dir, "..");
const cleanups: (() => unknown)[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const signal = (pid: number, name: NodeJS.Signals) => { try { process.kill(pid, name); } catch { /* gone */ } };

/** `pid` and everything it started, with those that somebody had stopped already. */
function processTree(pid: number): { pid: number; stopped: boolean }[] {
  const table = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,stat="]).stdout.toString().trim().split("\n").map((line) => line.trim().split(/\s+/));
  const found = new Set([pid]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const [id, parent] of table) if (found.has(Number(parent))) found.add(Number(id));
  }
  return table.filter(([id]) => found.has(Number(id))).map(([id, , state]) => ({ pid: Number(id), stopped: state!.startsWith("T") }));
}

const freePort = (): number => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = server;
  server.stop(true);
  return port!;
};

async function sh(command: string, stdin?: string): Promise<string> {
  const child = Bun.spawn(["/bin/sh", "-c", command], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`\`${command}\` failed (${code}): ${err.trim().slice(-300)}`);
  return out;
}

async function post(url: string, body: object, token?: string): Promise<any> {
  const res = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
  });
  return res.json();
}

function resultOf(method: string, answer: any): any {
  if (!answer?.ok) throw new Error(`${method}: ${answer?.error?.message ?? JSON.stringify(answer)}`);
  return answer.result;
}
const rpc = async (pod: Computer, method: string, params: object = {}): Promise<any> =>
  resultOf(method, await post(`${pod.url}/api/rpc`, { id: "sim", method, params }, pod.token));

async function until<T>(what: string, check: () => T | Promise<T>, ms = WAIT_MS): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value) return value as NonNullable<T>;
      last = undefined;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}${last ? ` (${last instanceof Error ? last.message : last})` : ""}`);
    await Bun.sleep(50);
  }
}

/** Nothing of the person's own setup, no keys, and no way out of this computer. */
const cleanEnv = (home: string, more: Record<string, string>) => ({
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: home, LANG: "C.UTF-8", NODE_ENV: "test", HELM_TELEMETRY: "0",
  HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", ...more,
});

const healthy = (health: string) => until(`${health} answers`, async () => (await fetch(health, { signal: AbortSignal.timeout(500) })).ok);

/** Runs `command` in the background as a computer of its own, or as the Hub. */
function localProcess(name: string, command: string[], health: string, env: Record<string, string>, dir: string) {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let stopped: number[] = [];
  let left: number[] = [];
  const all = () => (child ? processTree(child.pid) : []);
  cleanups.push(() => { for (const pid of [...all().map((p) => p.pid), ...left]) signal(pid, "SIGKILL"); });
  return {
    start: async () => {
      child = Bun.spawn(command, { cwd: dir, env, stdin: "ignore", stdout: Bun.file(join(dir, `${name}.log`)), stderr: Bun.file(join(dir, `${name}.err`)) });
      await healthy(health);
    },
    /** Everything on that computer stands still, as when the lid is closed. What helmd had stopped itself stays so later. */
    stop: async () => {
      stopped = [];
      for (let fresh = all(); fresh.length; fresh = all().filter((p) => !p.stopped && !stopped.includes(p.pid))) {
        for (const p of fresh) if (!p.stopped) { signal(p.pid, "SIGSTOP"); stopped.push(p.pid); }
      }
    },
    cont: async () => { for (const pid of stopped.splice(0)) signal(pid, "SIGCONT"); },
    kill: async () => {
      left = all().map((p) => p.pid).filter((pid) => pid !== child!.pid);
      signal(child!.pid, "SIGKILL");
      await child!.exited;
    },
    leftovers: () => left.filter(alive).length,
  };
}

/** Addresses that nobody reaches, and that reach nobody. */
const cutOff = new Set<string>();
const open = new Set<{ from: string; to: string; answer: ServerResponse }>();

/** Everything that the computer `from` asks another one goes through this. Returns its address. */
async function network(from: string): Promise<string> {
  const server = createServer((req, answer) => {
    const to = new URL(req.url!);
    const ask = { from, to: to.origin, answer };
    const drop = () => void answer.destroy();
    if (cutOff.has(from) || cutOff.has(to.origin)) return drop();
    open.add(ask);
    answer.on("close", () => open.delete(ask));
    req.pipe(request(to, { method: req.method, headers: req.headers }, (res) => {
      answer.writeHead(res.statusCode!, res.headers);
      res.pipe(answer);
    }).on("error", drop));
  }).listen(0, "127.0.0.1");
  await new Promise((ready) => server.once("listening", ready));
  cleanups.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function localComputer(name: string, helmd: string, dir: string): Promise<Computer> {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const port = freePort();
  const url = `http://127.0.0.1:${port}`;
  const self = localProcess(name, [helmd, "d"], `${url}/health`, cleanEnv(home, {
    HELM_DATA_DIR: join(home, "data"), HELM_HOST: "127.0.0.1", HELM_PORT: String(port), HELM_POD_NAME: name, HELM_TAILSCALE: "0", HELM_PLAYWRIGHT: "0",
    HELM_UPDATE_CHECK_MS: "0", HELM_SYNC_INTERVAL_MS: "1000", HELM_RUN_TIMING: JSON.stringify(TIMING),
    HTTP_PROXY: await network(url), NO_PROXY: "",
  }), home);
  const pod: Computer = {
    name, url, peerUrl: url, dir, agent: [process.execPath, join(root, "scripts", "simulate-handover.ts"), "agent"], id: "", ...self,
    cut: async () => {
      cutOff.add(url);
      for (const { from, to, answer } of open) if (from === url || to === url) answer.destroy();
    },
    heal: async () => void cutOff.delete(url),
    local: (method, params) => rpc(pod, method, params),
    read: async (path) => (existsSync(path) ? readFileSync(path, "utf8") : ""),
  };
  return pod;
}

function remoteComputer(spec: PodSpec): Computer {
  const token = spec.tokenEnv ? process.env[spec.tokenEnv] : undefined;
  const run = (what: "stop" | "cont" | "kill" | "start" | "cut" | "heal") => async () => {
    if (!spec[what]) throw new Skip(`no "${what}" command for ${spec.name}`);
    await sh(spec[what]);
    if (what === "start") await healthy(`${spec.url.replace(/\/$/, "")}/health`);
  };
  const pod: Computer = {
    name: spec.name, url: spec.url.replace(/\/$/, ""), peerUrl: (spec.peerUrl ?? spec.url).replace(/\/$/, ""), token,
    dir: spec.dir ?? "/tmp", agent: spec.agent ?? [], id: "",
    stop: run("stop"), cont: run("cont"), kill: run("kill"), start: run("start"), cut: run("cut"), heal: run("heal"),
    local: async (method, params = {}) => {
      if (!spec.localRpc) throw new Skip(`no "localRpc" command for ${spec.name}`);
      return resultOf(method, JSON.parse(await sh(spec.localRpc, JSON.stringify({ id: "sim", method, params }))));
    },
    read: (path) => sh(`${spec.read ?? "cat"} ${path} 2>/dev/null || true`),
    leftovers: () => 0,
  };
  return pod;
}

/* ---------------------------------- the scenarios ---------------------------------- */

class Skip extends Error {}

const numberFrom = (name: string, otherwise: number) => Number(process.env[name] ?? otherwise);
const TIMING = { beatMs: 200, idleBeatMs: 400, silentMs: 3_000, gapMs: 1_000, ...JSON.parse(process.env.HELM_RUN_TIMING ?? "{}") as object };
const STEP_MS = numberFrom("SIM_STEP_MS", 700);
const WAIT_MS = numberFrom("SIM_WAIT_MS", 15_000);
/** After this, the others know that a step has started. */
const NEWS_MS = Math.min(STEP_MS * 0.6, 2 * TIMING.beatMs);

interface Turn { threadId: string; runId: string; plan: Plan }
interface World { laptop: Computer; others: Computer[]; all: Computer[]; hub: { down(): Promise<void>; up(): Promise<void> }; mesh: boolean }
interface Outcome { by?: string; note?: string; takenMs?: number }

const sharedDir = (pods: readonly Computer[]) => new Set(pods.map((p) => p.dir)).size === 1;
const run = async (pod: Computer, turn: Turn) => (await rpc(pod, "runs.get", { runId: turn.runId })).run;
const messages = async (pod: Computer, turn: Turn): Promise<any[]> => (await rpc(pod, "threads.messages", { threadId: turn.threadId, limit: 100 })).items.reverse();
const count = (text: string, part: string) => text.split(part).length - 1;

async function ledger(world: World, turn: Turn): Promise<string[]> {
  const pods = sharedDir(world.all) ? [world.laptop] : world.all;
  return (await Promise.all(pods.map((p) => p.read(join(p.dir, `ledger-${turn.plan.token}`))))).flatMap((text) => text.split("\n").filter(Boolean));
}
async function agentLog(pod: Computer, turn: Turn): Promise<{ at: number; what: string }[]> {
  return (await pod.read(join(pod.dir, `agent-${pod.name}.log`))).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.token === turn.plan.token);
}

async function attach(pod: Computer, text: string): Promise<object> {
  const form = new FormData();
  form.set("file", new File([text], "note.txt", { type: "text/plain" }));
  const res = await fetch(`${pod.url}/api/attachments/upload`, { method: "POST", body: form, headers: pod.token ? { authorization: `Bearer ${pod.token}` } : {} });
  const { attachment, error } = await res.json() as { attachment?: object; error?: string };
  check(attachment, `the file was not taken: ${error}`);
  return attachment;
}

/** Sends the message on `pod`, and waits until step `during` runs there and the others know. */
async function begin(pod: Computer, plan: Partial<Plan>, opts: { during?: number; pin?: boolean; file?: string } = {}): Promise<Turn> {
  const full: Plan = { token: `t${crypto.randomUUID().slice(0, 8)}`, steps: 4, stepMs: STEP_MS, effect: "early", ...plan };
  const { thread } = await rpc(pod, "threads.create", { title: `Simulation ${full.token}`, ...(opts.pin && { pinnedPodId: pod.id }) });
  const attachments = opts.file === undefined ? [] : [await attach(pod, opts.file)];
  const { runId } = await rpc(pod, "threads.send", { threadId: thread.id, content: `Do this. PLAN:${JSON.stringify(full)}:END`, attachments });
  const turn = { threadId: thread.id, runId, plan: full };
  const step = `step ${opts.during ?? 2}`;
  await until(`${pod.name} does ${step}`, async () => (await agentLog(pod, turn)).some((l) => l.what === step));
  await Bun.sleep(NEWS_MS);
  return turn;
}

function check(ok: unknown, problem: string): asserts ok {
  if (!ok) throw new Error(problem);
}

/** Every pod has the same run and the same transcript, and it stays so. */
async function agree(world: World, turn: Turn, status: string): Promise<{ run: any; transcript: any[] }> {
  const view = async (pod: Computer) => {
    const [r, m] = await Promise.all([run(pod, turn), messages(pod, turn)]);
    return JSON.stringify([r.status, r.podId, r.epoch, r.summary, m.map((x) => [x.id, x.podId, x.runId, x.content, x.toolCalls])]);
  };
  const same = async () => new Set(await Promise.all(world.all.map(view))).size === 1;
  await until(`the turn is ${status} on every computer, with one transcript`, async () =>
    (await Promise.all(world.all.map((p) => run(p, turn)))).every((r) => r.status === status) && same());
  await Bun.sleep(3 * TIMING.beatMs);
  check(await same(), "the databases went apart again after they had agreed");
  return { run: await run(world.laptop, turn), transcript: await messages(world.laptop, turn) };
}

/** One final answer, every step exactly once, nothing said twice. */
async function finishedOnce(world: World, turn: Turn): Promise<Outcome> {
  const { run: r, transcript } = await agree(world, turn, "completed");
  const answers = transcript.filter((m) => m.authorType === "agent");
  const text = answers.map((m) => m.content).join("\n");
  const finals = count(text, `Finished ${turn.plan.token}.`);
  check(finals === 1, `${finals} final answers`);
  check(answers.at(-1).content.includes(`Finished ${turn.plan.token}.`), "the final answer is not the last message");
  const calls = answers.flatMap((m) => m.toolCalls.map((c: any) => c.id));
  check(new Set(calls).size === calls.length, "a tool call is shown twice");
  const lines = await ledger(world, turn);
  let unsure = 0;
  for (let n = 1; n <= turn.plan.steps; n++) {
    check(count(text, `Doing step ${n}. `.trim()) <= 2, `step ${n} was announced too often`);
    const times = lines.filter((line) => line.startsWith(`${n} `)).length;
    // On another computer nobody can look into the first one's files: then the step may be missing, but the agent says so.
    if (times === 0 && text.includes(`Unsure about step ${n}.`)) unsure++;
    else check(times === 1, `step ${n} happened ${times} times (${lines.join(", ")})`);
  }
  const by = world.all.find((p) => p.id === r.podId)!.name;
  return { by: `${by}, epoch ${r.epoch}`, ...(unsure && { note: `${unsure} step(s) nobody could check` }) };
}

/** The lid is closed. Returns how to open it, and what the laptop did after that. */
async function closeLid(world: World, warned: boolean): Promise<{ closedAt: number; open(): Promise<void>; didSince(turn: Turn): Promise<string[]> }> {
  const { laptop } = world;
  if (warned) await laptop.local("power.sleeping");
  await laptop.stop();
  const closedAt = Date.now();
  let openedAt = 0;
  return {
    closedAt,
    open: async () => {
      // Shorter than this is no sleep.
      await Bun.sleep(Math.max(0, closedAt + 1.5 * TIMING.gapMs - Date.now()));
      openedAt = Date.now();
      await laptop.cont();
      if (warned) await laptop.local("power.woke");
    },
    didSince: async (turn) => {
      // In between, whatever its clock says to the second.
      const lines = await agentLog(laptop, turn);
      // Everything wakes at once, so a tool that was already going may end before helmd is there. Nothing new may begin.
      return lines.filter((l) => l.at > (closedAt + openedAt) / 2 && !l.what.endsWith(" done")).map((l) => l.what);
    },
  };
}

/** Another computer has the turn. */
async function taken(world: World, turn: Turn, since: number): Promise<number> {
  await until("another computer goes on", async () => {
    const r = await run(world.others[0]!, turn);
    return r.epoch > 1 && r.podId !== world.laptop.id;
  });
  return Date.now() - since;
}
const doneElsewhere = (world: World, turn: Turn) =>
  until("another computer finished the turn", async () => (await run(world.others[0]!, turn)).status === "completed");

async function handover(world: World, warned: boolean, plan: Partial<Plan> = {}): Promise<Outcome> {
  const turn = await begin(world.laptop, plan);
  const lid = await closeLid(world, warned);
  const takenMs = await taken(world, turn, lid.closedAt);
  await doneElsewhere(world, turn);
  await lid.open();
  const outcome = await finishedOnce(world, turn);
  const did = await lid.didSince(turn);
  check(!did.length, `the laptop's agent went on after waking: ${did.join(", ")}`);
  // `desk` is there as well, but comes later in the owner's order.
  check(outcome.by === `${world.others[0]!.name}, epoch 3`, `the turn went to ${outcome.by}`);
  return { ...outcome, takenMs };
}

const SCENARIOS: Record<string, { title: string; play(world: World): Promise<Outcome> }> = {
  warned: { title: "Lid closes with a warning, wakes after the takeover", play: (w) => handover(w, true) },
  silent: { title: "Lid closes without a warning, wakes after the takeover", play: (w) => handover(w, false) },
  once: {
    title: "A tool stopped before it did anything happens exactly once",
    play: (w) => handover(w, true, { effect: "late", steps: 2 }),
  },
  during: {
    title: "Wakes while the other computer still works on it",
    play: async (world) => {
      const turn = await begin(world.laptop, { steps: 6 });
      const lid = await closeLid(world, true);
      const takenMs = await taken(world, turn, lid.closedAt);
      await lid.open();
      const outcome = await finishedOnce(world, turn);
      const did = await lid.didSince(turn);
      check(!did.length, `the laptop's agent went on after waking: ${did.join(", ")}`);
      return { ...outcome, takenMs };
    },
  },
  early: {
    title: "Wakes before anybody took over",
    play: async (world) => {
      const turn = await begin(world.laptop, {});
      const lid = await closeLid(world, false);
      await lid.open();
      const outcome = await finishedOnce(world, turn);
      check(outcome.by === `${world.laptop.name}, epoch 1`, `the turn went to ${outcome.by}`);
      return outcome;
    },
  },
  killed: {
    title: "helmd is killed (kill -9) and started again",
    play: async (world) => {
      const turn = await begin(world.laptop, {});
      await world.laptop.kill();
      await until("the agent is killed with helmd", () => !world.laptop.leftovers(), 3_000);
      await world.laptop.start();
      const outcome = await finishedOnce(world, turn);
      check(outcome.by === `${world.laptop.name}, epoch 3`, `the turn went to ${outcome.by}`);
      return outcome;
    },
  },
  "hub-down": {
    title: "The Hub is down when the lid closes",
    play: async (world) => {
      const turn = await begin(world.laptop, {});
      await world.hub.down();
      const lid = await closeLid(world, true);
      await Bun.sleep(TIMING.silentMs + 1_000);
      check((await run(world.others[0]!, turn)).epoch === 1, "somebody went on without asking the Hub");
      const upAt = Date.now();
      await world.hub.up();
      const takenMs = await taken(world, turn, upAt);
      await doneElsewhere(world, turn);
      await lid.open();
      const outcome = await finishedOnce(world, turn);
      const did = await lid.didSince(turn);
      check(!did.length, `the laptop's agent went on after waking: ${did.join(", ")}`);
      return { ...outcome, takenMs, note: "counted from when the Hub was back" };
    },
  },
  "hub-away": {
    title: "The Hub goes away in the middle of a turn, and comes back",
    play: async (world) => {
      const turn = await begin(world.laptop, { steps: 5, stepMs: TIMING.silentMs / 2 });
      await world.hub.down();
      // Long enough that the laptop stops, and the others must not go on.
      await Bun.sleep(TIMING.silentMs * 2);
      const before = (await agentLog(world.laptop, turn)).length;
      await Bun.sleep(TIMING.silentMs);
      check((await agentLog(world.laptop, turn)).length === before, "the laptop did not stop");
      await world.hub.up();
      const outcome = await finishedOnce(world, turn);
      check(outcome.by === `${world.laptop.name}, epoch 1`, `the turn went to ${outcome.by}`);
      return outcome;
    },
  },
  pinned: {
    title: "A chat kept on the laptop waits for it",
    play: async (world) => {
      const turn = await begin(world.laptop, {}, { pin: true });
      const lid = await closeLid(world, true);
      await Bun.sleep(TIMING.silentMs + 1_000);
      const waiting = await run(world.others[0]!, turn);
      check(waiting.epoch === 1 && waiting.status === "running", `the turn is ${waiting.status}, epoch ${waiting.epoch}`);
      const { computers } = await rpc(world.others[0]!, "mesh.pods.list");
      check(computers.find((c: any) => c.podId === world.laptop.id)?.online === false, "the chat cannot say that it waits: the laptop reads as online");
      await lid.open();
      const outcome = await finishedOnce(world, turn);
      check(outcome.by === `${world.laptop.name}, epoch 1`, `the turn went to ${outcome.by}`);
      return outcome;
    },
  },
  idle: {
    title: "Sleep with no turn running: the idle agent works afterwards",
    play: async (world) => {
      let outcome: Outcome = {};
      for (const warned of [true, false]) {
        await agree(world, await begin(world.laptop, { steps: 1 }, { during: 1 }), "completed");
        const lid = await closeLid(world, warned);
        await lid.open();
        outcome = await finishedOnce(world, await begin(world.laptop, { steps: 2 }, { during: 1 }));
        check(outcome.by === `${world.laptop.name}, epoch 1`, `the next turn went to ${outcome.by}`);
      }
      return outcome;
    },
  },
  race: {
    title: "Two computers wake up and want the same turn",
    play: async (world) => {
      const turn = await begin(world.laptop, {});
      await Promise.all(world.others.map((pod) => pod.stop()));
      const lid = await closeLid(world, true);
      await Bun.sleep(1.5 * TIMING.gapMs);
      const awakeAt = Date.now();
      await Promise.all(world.others.map((pod) => pod.cont()));
      const takenMs = await taken(world, turn, awakeAt);
      await doneElsewhere(world, turn);
      await lid.open();
      const outcome = await finishedOnce(world, turn);
      const did = await lid.didSince(turn);
      check(!did.length, `the laptop's agent went on after waking: ${did.join(", ")}`);
      check(!outcome.by!.startsWith(world.laptop.name), `the turn went to ${outcome.by}`);
      return { ...outcome, takenMs };
    },
  },
  "cut-off": {
    title: "The laptop is cut off from everybody, but stays awake",
    play: async (world) => {
      // A step that began before the cut and would end after the others went on.
      const turn = await begin(world.laptop, { steps: 3, stepMs: 2 * TIMING.silentMs });
      const cutAt = Date.now();
      await world.laptop.cut();
      const takenMs = await taken(world, turn, cutAt);
      await until("another computer finished the turn", async () => (await run(world.others[0]!, turn)).status === "completed", WAIT_MS + 6 * TIMING.silentMs);
      check((await run(world.laptop, turn)).epoch === 1, "the laptop was not cut off");
      await world.laptop.heal();
      const outcome = await finishedOnce(world, turn);
      const did = (await agentLog(world.laptop, turn)).filter((l) => l.at > cutAt);
      check(!did.length, `the laptop's agent did more while it was cut off: ${did.map((l) => l.what).join(", ")}`);
      check(outcome.by === `${world.others[0]!.name}, epoch 3`, `the turn went to ${outcome.by}`);
      return { ...outcome, takenMs };
    },
  },
  attachment: {
    title: "The message has a file, which the other computer needs",
    play: async (world) => {
      const secondHand = `words-${crypto.randomUUID().slice(0, 8)}`;
      const turn = await begin(world.laptop, { reads: true }, { file: secondHand });
      const lid = await closeLid(world, true);
      const takenMs = await taken(world, turn, lid.closedAt);
      await doneElsewhere(world, turn);
      await lid.open();
      const outcome = await finishedOnce(world, turn);
      const said = (await messages(world.laptop, turn)).filter((m) => m.authorType === "agent" && m.podId === world.others[0]!.id).map((m) => m.content).join("\n");
      check(said.includes(`Read ${secondHand}.`), `the other computer said: ${said}`);
      return { ...outcome, takenMs };
    },
  },
  cancel: { title: "Cancelled from another computer while it works", play: (w) => cancelled(w, false) },
  "cancel-asleep": { title: "Cancelled from another computer while the laptop sleeps", play: (w) => cancelled(w, true) },
};

async function cancelled(world: World, asleep: boolean): Promise<Outcome> {
  const turn = await begin(world.laptop, {});
  const lid = asleep ? await closeLid(world, false) : undefined;
  const before = await ledger(world, turn);
  await rpc(world.others[0]!, "runs.cancel", { runId: turn.runId });
  if (lid) {
    await Bun.sleep(TIMING.silentMs + 500);
    await lid.open();
  }
  const { run: r, transcript } = await agree(world, turn, "cancelled");
  await Bun.sleep(STEP_MS);
  const after = await ledger(world, turn);
  // Awake, one step may still start before the word arrives.
  check(after.length <= before.length + (asleep ? 0 : 1), `it went on: ${after.join(", ")}`);
  check(!transcript.some((m) => m.content.includes(`Finished ${turn.plan.token}.`)), "it has a final answer");
  check(r.epoch === 1, "it moved");
  return { by: "nobody" };
}

/* ---------------------------------- the simulation ---------------------------------- */

async function startLocalHub(dir: string) {
  const home = join(dir, "hub");
  mkdirSync(home, { recursive: true });
  const port = freePort();
  const url = `http://127.0.0.1:${port}`;
  const adminKey = crypto.randomUUID();
  const hub = localProcess("hub", [process.execPath, join(root, "packages/hub/src/cli.ts"), "--port", String(port), "--host", "127.0.0.1", "--data-dir", join(home, "data")],
    `${url}/healthz`, cleanEnv(home, { HELM_HUB_ADMIN_KEY: adminKey, HELM_RUN_TIMING: JSON.stringify(TIMING) }), home);
  await hub.start();
  return { url, adminKey, down: hub.kill, up: hub.start };
}

async function setUp(dir: string, flags: Flags): Promise<World> {
  let helmd = flags.helmd;
  const names = ["laptop", "cloud", "desk"];
  if (!helmd && flags.pods.length < names.length) {
    helmd = join(dir, "helmd");
    const built = Bun.spawnSync([process.execPath, "scripts/build-binary.ts", `--outfile=${helmd}`], { cwd: join(root, "packages/daemon"), stdout: "ignore", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(`could not compile helmd: ${built.stderr.toString().slice(-500)}`);
  }
  const all = await Promise.all(names.map(async (name, i) => (flags.pods[i] ? remoteComputer({ ...flags.pods[i], name: flags.pods[i].name ?? name }) : localComputer(name, helmd!, dir))));
  const given = flags.hub && { url: flags.hub.url.replace(/\/$/, ""), adminKey: process.env[flags.hub.adminKeyEnv] ?? "", down: () => hubCommand(flags.hub!.stop), up: () => hubCommand(flags.hub!.cont) };
  const [hub] = await Promise.all([given ?? startLocalHub(dir), ...all.map((pod, i) => (flags.pods[i] ? undefined : pod.start()))]);
  for (const pod of all) pod.id = (await rpc(pod, "mesh.status")).podId;

  if (!flags.noMesh) {
    const { meshToken } = await rpc(all[0]!, "mesh.join_info");
    // Everybody meets the first one first, and takes over its token.
    for (const peer of all) for (const pod of all) if (pod !== peer) await rpc(pod, "mesh.add_peer", { url: peer.peerUrl, meshToken });
  }
  const made = await post(`${hub.url}/api/admin/users`, { email: `sim-${crypto.randomUUID().slice(0, 8)}@example.com` }, hub.adminKey);
  const { apiKey } = await post(`${hub.url}/api/invites/accept`, { token: made.invite?.url.split("#")[1], deviceName: "Simulation" });
  const key = apiKey?.key;
  if (!key) throw new Error("the Hub made no user");
  await Promise.all(all.map(async (pod) => {
    await rpc(pod, "secrets.set", { name: "sim_hub_key", value: key });
    await rpc(pod, "hub.configure", { config: { url: hub.url, apiKeyRef: "secret:sim_hub_key", enabled: true, syncData: true, cloudFolderEnabled: false, syncIntervalSec: 5 } });
  }));

  // The simulated agent instead of whatever these computers have.
  const { roles } = await until("Helm's agent is there", async () => {
    const list = await rpc(all[0]!, "agents.list");
    return list.roles.length && list;
  });
  const [command, ...args] = all[0]!.agent;
  await rpc(all[0]!, "agents.upsert", { role: {
    ...roles[0], modelConfig: { provider: "acp", model: "default", acpPreset: "custom", acpCommand: command, acpArgs: args },
    podOverrides: Object.fromEntries(all.map((p) => [p.id, { acpCommand: p.agent[0], acpArgs: [...p.agent.slice(1), p.name, p.dir] }])),
  } });
  await rpc(all[0]!, "runPlacement.set", { placement: { order: ["here", ...all.map((p) => p.id)] } });
  await until("all computers know each other", async () => (await Promise.all(all.map(async (pod) => {
    const [{ roles: known }, { placement }] = await Promise.all([rpc(pod, "agents.list"), rpc(pod, "runPlacement.get")]);
    return placement.order.length === 4 && known[0]?.podOverrides?.[pod.id];
  }))).every(Boolean), 30_000);
  // Each says what it can run now, and the others hear it.
  await Bun.sleep(1_000 + 3 * TIMING.idleBeatMs);
  return { laptop: all[0]!, others: all.slice(1), all, mesh: !flags.noMesh, hub: { down: hub.down, up: hub.up } };
}

async function hubCommand(command: string | undefined): Promise<void> {
  if (!command) throw new Skip("no command to stop and continue the Hub");
  await sh(command);
}

interface Flags { pods: PodSpec[]; hub?: HubSpec; noMesh: boolean; keep: boolean; helmd?: string; only?: string[] }

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { pods: [], noMesh: false, keep: false };
  for (const arg of argv) {
    const [name, value = ""] = [arg.split("=")[0]!, arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : ""];
    if (name === "--pod") flags.pods.push(JSON.parse(value) as PodSpec);
    else if (name === "--hub") flags.hub = JSON.parse(value) as HubSpec;
    else if (name === "--no-mesh") flags.noMesh = true;
    else if (name === "--keep") flags.keep = true;
    else if (name === "--helmd") flags.helmd = value;
    else if (name === "--only") flags.only = value.split(",");
    else throw new Error(`Unknown option ${arg}. The top of scripts/simulate-handover.ts lists them.`);
  }
  for (const name of flags.only ?? []) if (!SCENARIOS[name]) throw new Error(`No scenario ${name}: ${Object.keys(SCENARIOS).join(", ")}`);
  if (flags.pods.length > 3) throw new Error("Three computers at most.");
  return flags;
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--list")) {
    for (const [name, { title }] of Object.entries(SCENARIOS)) console.log(`${name.padEnd(14)} ${title}`);
    return 0;
  }
  const flags = parseFlags(argv);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "helm-handover-")));
  const cleanUp = () => {
    for (const clean of cleanups.splice(0)) clean();
    if (flags.keep) console.log(`Logs and databases: ${dir}`);
    else rmSync(dir, { recursive: true, force: true });
  };
  for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, () => { cleanUp(); process.exit(1); });
  const started = Date.now();
  const rows: string[][] = [];
  let failed = 0;
  try {
    const world = await setUp(dir, flags);
    console.log(`Three computers are ready after ${((Date.now() - started) / 1000).toFixed(1)} s${flags.noMesh ? ", connected through the Hub only" : ""}.\n`);
    for (const [name, { title, play }] of Object.entries(SCENARIOS)) {
      if (flags.only && !flags.only.includes(name)) continue;
      const at = Date.now();
      let row: string[];
      try {
        const { by = "", note = "", takenMs } = await play(world);
        row = ["ok", title, by, takenMs === undefined ? "" : `${(takenMs / 1000).toFixed(1)} s`, note];
      } catch (e) {
        const skip = e instanceof Skip;
        if (!skip) failed++;
        row = [skip ? "skipped" : "FAILED", title, "", "", e instanceof Error ? e.message : String(e)];
        // The next scenario needs an open lid and a Hub.
        if (!skip) {
          await world.laptop.heal().catch(() => undefined);
          await Promise.all([...world.all.map((pod) => pod.cont().catch(() => undefined)), world.laptop.local("power.woke").catch(() => undefined)]);
        }
      }
      rows.push([row[0]!, row[1]!, row[2]!, row[3]!, `${((Date.now() - at) / 1000).toFixed(1)} s`, row[4]!]);
      console.error(`${row[0]} ${name}${row[4] ? `: ${row[4]}` : ""}`);
    }
  } finally {
    cleanUp();
  }
  const table = [["", "Scenario", "Finished by", "Taken over after", "Time", ""], ...rows];
  const widths = table[0]!.map((_, i) => Math.max(...table.map((row) => row[i]!.length)));
  console.log(`\n${table.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n")}`);
  console.log(`\n${failed ? `${failed} FAILED` : "All good"}, ${((Date.now() - started) / 1000).toFixed(0)} s.`);
  return failed ? 1 : 0;
}

if (process.argv[2] === "agent" || process.argv[1] === "agent") {
  const [pod, dir] = process.argv.slice(process.argv.indexOf("agent") + 1);
  runAgent(pod!, dir!);
} else process.exit(await main(process.argv.slice(2)));
