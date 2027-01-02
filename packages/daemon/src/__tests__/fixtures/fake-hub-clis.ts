#!/usr/bin/env bun
/**
 * Fake `claude`, `codex` and `gemini` (first argument) for the Hub tests. Each one appends what it received to
 * $FAKE_CLI_LOG and really asks the address it was given for a reply, as the real one does. Its own login is the file
 * $HOME/<name>-login: `ok`, `expired` when the vendor no longer accepts it, `moved` when it is another account
 * now, which cannot read what a session has from the one before, or (Gemini) `asks` when it wants a sign-in instead.
 * `claude` and `codex` go by the provider that their settings name, as in a terminal.
 */
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const [cli, ...args] = process.argv.slice(2) as [string, ...string[]];
const env = process.env;
const login = existsSync(`${env.HOME}/${cli}-login`) ? readFileSync(`${env.HOME}/${cli}-login`, "utf8").trim() : "none";
const probeDelay = Number(env.FAKE_CLI_PROBE_DELAY_MS ?? 0) || 0;
const log = (what: string, extra: object = {}) => {
  if (env.FAKE_CLI_LOG) appendFileSync(env.FAKE_CLI_LOG, `${JSON.stringify({ cli, what, args, env, ...extra })}\n`);
};
const print = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);

/** The reply's text, or the error in the words of the answer. */
async function ask(url: string, headers: Record<string, string>, body: unknown): Promise<{ text: string } | { error: string }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const raw = await res.text();
  if (!res.ok) return { error: (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? raw };
  const text = /"text":"([^"]+)"/.exec(raw)?.[1];
  return text ? { text } : { error: "API Error: the answer ended before it was complete" };
}
const ownReply = (refusal: string) => (login === "ok" || login === "moved" ? { text: `${cli} with its own login` } : { error: refusal });

/** Parse newline-separated `ANTHROPIC_CUSTOM_HEADERS` as real Claude Code does. */
function parseAnthropicHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

/** Parse comma-separated `GEMINI_CLI_CUSTOM_HEADERS` as real Gemini CLI does. */
function parseGeminiHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of (raw ?? "").split(/,(?=\s*[^,:]+:)/)) {
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const name = entry.slice(0, colon).trim();
    const val = entry.slice(colon + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

async function claude(): Promise<void> {
  if (args[0] === "--version") return console.log("2.1.358 (Claude Code)");
  const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  // As the real one: the `env` of its settings replaces the environment, and `--settings` the person's own.
  if (!env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) {
    for (const file of [`${env.HOME}/.claude/settings.json`, opt("--settings")]) if (file && existsSync(file)) Object.assign(env, JSON.parse(readFileSync(file, "utf8")).env);
  }
  if (args.includes("auth")) {
    if (probeDelay) await Bun.sleep(probeDelay);
    const loggedIn = login !== "none" || !!env.ANTHROPIC_AUTH_TOKEN;
    print({ loggedIn });
    process.exit(loggedIn ? 0 : 1);
  }
  // One JSON message per line; the input stays open until the result.
  let stdin = "";
  for await (const line of createInterface({ input: process.stdin })) {
    stdin = JSON.parse(line).message.content[0].text;
    break;
  }
  log("turn", { stdin });
  const out = (o: object) => print({ ...o, session_id: opt("--resume") ?? opt("--session-id") });
  out({ type: "system", subtype: "init", model: "claude-sonnet-5-5", tools: [], mcp_servers: [] });
  const customHeaders = parseAnthropicHeaders(env.ANTHROPIC_CUSTOM_HEADERS);
  const res = env.ANTHROPIC_BASE_URL
    ? await ask(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { ...customHeaders, authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` }, { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] })
    : login === "moved" && args.includes("--resume") ? { error: "API Error: 400 messages.1.content.0: Invalid `signature` in `thinking` block" }
    : ownReply("Failed to authenticate. API Error: 401 OAuth token has expired");
  const text = "error" in res ? res.error : res.text;
  out({ type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "text", text }], ...("error" in res ? { model: "<synthetic>" } : {}) }, parent_tool_use_id: null });
  out({ type: "result", subtype: "success", is_error: "error" in res, result: text, usage: { input_tokens: 1, output_tokens: 1 } });
}

/** JSON-RPC 2.0, one object per line. */
function rpc(handle: (method: string, params: any) => unknown): void {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    const lines = (buf += chunk).split("\n");
    buf = lines.pop()!;
    for (const line of lines) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined || !method) continue;
      void Promise.resolve(handle(method, params)).then(
        (result) => result === undefined ? print({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }) : print({ jsonrpc: "2.0", id, result }),
        (e) => print({ jsonrpc: "2.0", id, error: { code: -32000, message: (e as Error).message } }),
      );
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
const notify = (method: string, params: unknown) => print({ jsonrpc: "2.0", method, params });

function codex(): void {
  const config = args.join("\n");
  const file = `${env.HOME}/.codex/config.toml`;
  const settings = existsSync(file) ? Bun.TOML.parse(readFileSync(file, "utf8")) as any : {};
  const own = settings.model_providers?.[/model_provider="([^"]+)"/.exec(config)?.[1] ?? settings.model_provider];
  const baseUrl = /base_url="([^"]+)"/.exec(config)?.[1] ?? own?.base_url;
  const keyEnv = /env_key="([^"]+)"/.exec(config)?.[1];
  const threadHeaders = new Map<string, Record<string, string>>();
  const recordThreadHeaders = (threadId: string, cfg: Record<string, unknown> | undefined) => {
    if (!cfg) return;
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg)) {
      if (k.startsWith("model_providers.helm_hub.http_headers.") && typeof v === "string") {
        h[k.slice("model_providers.helm_hub.http_headers.".length)] = v;
      } else if (k === "model_providers.helm_hub.http_headers" && v && typeof v === "object") {
        for (const [hk, hv] of Object.entries(v as Record<string, unknown>)) if (typeof hv === "string") h[hk] = hv;
      }
    }
    if (Object.keys(h).length) threadHeaders.set(threadId, h);
  };
  let n = 0;
  const used = new Set<string>();
  const turn = async (threadId: string, id: string) => {
    const res = baseUrl
      ? await ask(`${baseUrl}/responses`, { ...threadHeaders.get(threadId), authorization: `Bearer ${keyEnv ? env[keyEnv] : own.experimental_bearer_token}` }, { model: "gpt-6.3-astra", stream: true, input: [{ role: "user", content: "hi" }] })
      : used.has(threadId) && readFileSync(`${env.HOME}/codex-login`, "utf8") === "moved" ? { error: "The encrypted content could not be verified. (invalid_encrypted_content)" }
      : ownReply("Your access token could not be refreshed. Please log out and sign in again.");
    used.add(threadId);
    const done = (status: string, items: unknown[], error: unknown) => notify("turn/completed", { threadId, turn: { id, status, items, error } });
    if ("error" in res) return done("failed", [], { message: res.error });
    done("completed", [{ type: "agentMessage", id: `item_${id}`, text: res.text }], null);
  };
  rpc(async (method, params) => {
    switch (method) {
      case "initialize": return { userAgent: "fake-codex", codexHome: "", platformFamily: "unix", platformOs: "linux" };
      case "account/read":
        if (probeDelay) await Bun.sleep(probeDelay);
        return { account: login === "none" ? null : { type: "chatgpt" }, requiresOpenaiAuth: !baseUrl };
      case "config/read": return { config: { mcp_servers: {} } };
      case "model/list": return { data: [{ id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "Astra", description: "", hidden: false, isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [] }], nextCursor: null };
      case "thread/start":
      case "thread/resume": {
        log(method, { params });
        const id = params.threadId ?? `cthr_${process.pid}_${++n}`;
        recordThreadHeaders(id, params.config);
        return { thread: { id }, model: "gpt-6.3-astra" };
      }
      case "thread/unsubscribe": return {};
      case "turn/start": {
        const id = `turn_${++n}`;
        log("turn", { stdin: params.input.map((i: { text?: string }) => i.text ?? "").join("\n") });
        setTimeout(() => void turn(params.threadId, id), 5);
        return { turn: { id, status: "inProgress", items: [], error: null } };
      }
    }
  });
}

/** The login Gemini CLI uses: what a settings file names, the system's before the person's, wins over the environment. */
function geminiAuth(): string {
  for (const file of [env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, `${env.HOME}/.gemini/settings.json`]) {
    const type = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).security?.auth?.selectedType : undefined;
    if (type) return type;
  }
  return env.GEMINI_API_KEY ? "gemini-api-key" : "oauth-personal";
}

function gemini(): void {
  const byKey = geminiAuth() === "gemini-api-key";
  rpc(async (method, params) => {
    switch (method) {
      case "initialize": return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
      case "session/new":
        if (!byKey && login === "none") throw new Error("Not logged in");
        if (!byKey && login === "asks") {
          // No line end, and no answer until somebody presses a key.
          process.stdout.write("\nOpening authentication page in your browser. Do you want to continue? [Y/n]: ");
          return new Promise(() => {});
        }
        return { sessionId: `gem_${process.pid}` };
      case "session/prompt": {
        log("turn", { stdin: params.prompt.map((b: { text?: string }) => b.text ?? "").join("\n") });
        const customHeaders = parseGeminiHeaders(env.GEMINI_CLI_CUSTOM_HEADERS);
        const res = byKey
          ? await ask(`${env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/gemini-4-neon:generateContent`, { ...customHeaders, "x-goog-api-key": env.GEMINI_API_KEY! }, { contents: [{ role: "user", parts: [{ text: "hi" }] }] })
          : ownReply("Not logged in");
        if ("error" in res) throw new Error(res.error);
        notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: res.text } } });
        return { stopReason: "end_turn" };
      }
    }
  });
}

/** Whether `agy` uses `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL` from its `--gemini-dir` (or `$HOME/.gemini`). */
function agyUsesGeminiApi(): boolean {
  const idx = args.indexOf("--gemini-dir");
  const geminiDir = idx >= 0 && args[idx + 1] ? args[idx + 1]! : `${env.HOME}/.gemini`;
  const file = `${geminiDir}/antigravity-cli/settings.json`;
  if (!existsSync(file)) return false;
  try {
    return JSON.parse(readFileSync(file, "utf8")).modelProvider === "gemini";
  } catch {
    return false;
  }
}

function acpTool(name: "agy" | "opencode"): void {
  const refusal = name === "agy" ? "Antigravity (ACP) needs you to sign in first" : "ProviderAuthError: Not authenticated";
  const byKey = name === "agy" && agyUsesGeminiApi();
  rpc(async (method, params) => {
    switch (method) {
      case "initialize": return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
      case "session/new":
        if (probeDelay) await Bun.sleep(probeDelay);
        if (byKey) {
          if (!env.GEMINI_API_KEY) throw new Error("Authentication required");
          return {
            sessionId: `${name}_${process.pid}`,
            models: {
              currentModelId: "gemini-4-neon-high",
              availableModels: [
                { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
              ],
            },
          };
        }
        if (login === "none") throw new Error("Not logged in");
        return {
          sessionId: `${name}_${process.pid}`,
          ...(name === "agy"
            ? {
                models: {
                  currentModelId: "gemini-4-neon-high",
                  availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
                },
              }
            : {}),
        };
      case "session/prompt": {
        log("turn", { stdin: params.prompt.map((b: { text?: string }) => b.text ?? "").join("\n") });
        if (byKey) {
          const base = env.GOOGLE_GEMINI_BASE_URL;
          const res = base
            ? await ask(`${base}/v1beta/models/gemini-4-neon:generateContent`, { "x-goog-api-key": env.GEMINI_API_KEY! }, { contents: [{ role: "user", parts: [{ text: "hi" }] }] })
            : { error: "Missing GOOGLE_GEMINI_BASE_URL" };
          if ("error" in res) throw new Error(res.error);
          notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: res.text } } });
          return { stopReason: "end_turn" };
        }
        if (login === "started-expired") {
          notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Halfway through..." } } });
          throw new Error(refusal);
        }
        const res = ownReply(refusal);
        if ("error" in res) throw new Error(res.error);
        notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: res.text } } });
        return { stopReason: "end_turn" };
      }
    }
  });
}

await { claude, codex, gemini, agy: () => acpTool("agy"), opencode: () => acpTool("opencode") }[cli]!();
