import { afterEach, describe, expect, test } from "bun:test";
import { HubProviderListSchema } from "@helm/protocol";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer, type HubServerOptions } from "../server";
import { call, createUser, sse, type Json } from "./helpers";

/** Subscriptions and company API keys behind the same `/p/<slug>` address. */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const ANTHROPIC_KEY = "sk-ant-api03-company-key";
const OPENAI_KEY = "sk-proj-company-key";

interface Seen { url: string; headers: Headers; body: Json }

function setup(answer: (seen: Seen) => Response | undefined = () => undefined, opts: Partial<HubServerOptions> = {}) {
  const seen: Seen[] = [];
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-kinds-"));
  const hub = createHubServer({
    dataDir: dir,
    env: {},
    log: () => {},
    upstreamBases: { anthropic: "http://anthropic.fake", openai: "http://openai.fake" },
    fetch: async (req) => {
      const text = await req.text();
      const s = { url: req.url, headers: req.headers, body: (text ? JSON.parse(text) : {}) as Json };
      seen.push(s);
      return answer(s) ?? Response.json({ id: "x", model: "claude-sonnet-4-6", usage: { input_tokens: 1000, output_tokens: 100 } });
    },
    ...opts,
  });
  cleanups.push(async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }); });
  const provider = (type: "claude" | "codex", firstKind?: "subscription" | "api_key") =>
    hub.store.createProvider({ slug: type, name: type, type, ...(firstKind ? { config: { firstKind } } : {}) });
  const subscription = (providerId: string, accessToken = "oauth_token") =>
    hub.store.createProviderAccount({ providerId, label: "seat", email: `${accessToken}@example.com`, accountId: accessToken, accessToken });
  const addKey = (slug: string, apiKey: string, label?: string) =>
    call(hub, "POST", `/api/admin/providers/${slug}/accounts`, { key: hub.adminKey, body: { apiKey, ...(label ? { label } : {}) } });
  const access = async (key: string) => HubProviderListSchema.parse((await call(hub, "GET", "/api/providers", { key })).json);
  return { hub, seen, provider, subscription, addKey, access };
}

/** What Claude Code sends when its address is the Hub. */
const CLAUDE_CODE = { "user-agent": "claude-cli/2.1.358 (external, sdk-cli)", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14", "x-app": "cli" };
const MESSAGE = { model: "claude-sonnet-4-6", system: "Be brief.", messages: [{ role: "user", content: "hi" }] };

describe("API keys next to subscriptions", () => {
  test("an added key is never given back, and only fits its own vendor", async () => {
    const { hub, provider, addKey } = setup();
    provider("claude");
    provider("codex");
    hub.store.createProvider({ slug: "antigravity", name: "Antigravity", type: "antigravity" });

    const added = await addKey("claude", ANTHROPIC_KEY, "Company");
    expect(added.status).toBe(201);
    expect(added.json.account).toMatchObject({ kind: "api_key", label: "Company" });
    expect((await addKey("claude", ANTHROPIC_KEY)).status).toBe(409);
    expect((await addKey("claude", OPENAI_KEY)).status).toBe(400);
    expect((await addKey("claude", "sk-ant-oat01-a-login-token")).status).toBe(400);
    expect((await addKey("codex", ANTHROPIC_KEY)).status).toBe(400);
    expect((await addKey("codex", OPENAI_KEY)).status).toBe(201);
    expect((await addKey("antigravity", OPENAI_KEY)).status).toBe(400);
    const member = await createUser(hub, "m@example.com");
    expect((await call(hub, "POST", "/api/admin/providers/claude/accounts", { key: member.key, body: { apiKey: ANTHROPIC_KEY } })).status).toBe(403);

    for (const path of ["/api/admin/providers", "/api/admin/providers/claude", "/api/admin/providers/stats?refresh=1", "/api/providers"]) {
      const res = await call(hub, "GET", path, { key: hub.adminKey });
      expect(res.status).toBe(200);
      expect(added.text + res.text).not.toContain("company-key");
    }
  });

  test("Claude: the key gets the caller's request as it is, a subscription gets what sign-in needs", async () => {
    const { hub, seen, provider, subscription, addKey } = setup();
    const p = provider("claude", "api_key");
    const seat = subscription(p.id);
    const keyId = (await addKey("claude", ANTHROPIC_KEY)).json.account.id as string;
    const user = await createUser(hub, "m@example.com");

    expect((await call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE, headers: CLAUDE_CODE })).status).toBe(200);
    expect(seen[0]!.url).toBe("http://anthropic.fake/v1/messages");
    expect(seen[0]!.headers.get("x-api-key")).toBe(ANTHROPIC_KEY);
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(seen[0]!.headers.get("anthropic-beta")).toBe("claude-code-20250219,interleaved-thinking-2025-05-14");
    expect(seen[0]!.body).toEqual(MESSAGE);

    // Helm's own direct API call: no Claude Code disguise with a key.
    await call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE });
    expect(seen[1]!.body).toEqual(MESSAGE);
    expect(seen[1]!.headers.get("anthropic-beta")).toBeNull();
    expect(seen[1]!.headers.get("x-app")).toBeNull();

    await call(hub, "GET", "/p/claude/v1/models", { key: user.key });
    expect(seen[2]!.url).toBe("http://anthropic.fake/v1/models");
    expect((await call(hub, "GET", "/p/claude/api/oauth/usage", { key: user.key })).status).toBe(400);
    expect(seen).toHaveLength(3);

    // The same computer, moved to subscriptions on the Hub.
    await call(hub, "PATCH", `/api/admin/users/${user.userId}`, { key: hub.adminKey, body: { accountAccess: "subscription" } });
    await call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE });
    expect(seen[3]!.url).toStartWith("https://api.anthropic.com/v1/messages");
    expect(seen[3]!.headers.get("authorization")).toBe("Bearer oauth_token");
    expect(seen[3]!.headers.get("x-api-key")).toBeNull();
    expect(seen[3]!.headers.get("anthropic-beta")).toContain("oauth-2025-04-20");

    // Metered the same way, each on its own account.
    const rows = hub.store.raw.query("SELECT account_id, input_tokens, estimated_cost_usd AS cost FROM hub_usage_logs ORDER BY rowid").all() as Json[];
    expect(rows.map((r) => r.account_id)).toEqual([keyId, keyId, seat.id]);
    expect(rows.every((r) => r.input_tokens === 1000 && r.cost > 0)).toBe(true);
  });

  test("Codex: the key goes to the public API without ChatGPT's headers, body changes and model list", async () => {
    const { hub, seen, provider, addKey } = setup();
    provider("codex");
    await addKey("codex", OPENAI_KEY);
    const user = await createUser(hub, "m@example.com");
    const body = { model: "gpt-6.3-astra", input: "hi", max_output_tokens: 50 };

    await call(hub, "POST", "/p/codex/v1/responses", { key: user.key, body, headers: { "chatgpt-account-id": "acct_1", originator: "helm" } });
    expect(seen[0]!.url).toBe("http://openai.fake/v1/responses");
    expect(seen[0]!.headers.get("authorization")).toBe(`Bearer ${OPENAI_KEY}`);
    expect(seen[0]!.headers.get("chatgpt-account-id")).toBeNull();
    expect(seen[0]!.body).toEqual(body);

    await call(hub, "GET", "/p/codex/v1/models?client_version=0.180.0", { key: user.key });
    expect(seen[1]!.url).toBe("http://openai.fake/v1/models");
  });

  test("the first kind is used until it is at its limit, then the other one takes over", async () => {
    const { hub, seen, provider, subscription, addKey } = setup((s) =>
      s.headers.get("authorization") === "Bearer oauth_token" ? new Response("{}", { status: 429, headers: { "retry-after": "600" } }) : undefined);
    const p = provider("claude");
    await addKey("claude", ANTHROPIC_KEY);
    subscription(p.id);
    const user = await createUser(hub, "m@example.com");
    const send = () => call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE });

    expect((await send()).status).toBe(200);
    expect(seen.map((s) => new URL(s.url).host)).toEqual(["api.anthropic.com", "anthropic.fake"]);
    expect((await send()).status).toBe(200);
    expect(seen).toHaveLength(3);

    // Somebody who may not use keys waits for the subscription, and is told so.
    await call(hub, "PATCH", `/api/admin/users/${user.userId}`, { key: hub.adminKey, body: { accountAccess: "subscription" } });
    const waiting = await send();
    expect(waiting.status).toBe(429);
    expect(waiting.json.error).toMatchObject({ type: "hub_busy", message: "Every Claude account on your Hub has reached its limit." });
    expect(waiting.headers.get("x-should-retry")).toBe("false");
    expect(seen).toHaveLength(3);
  });

  test("a key the vendor refuses fails over, and alone gives a plain answer instead of 'log in'", async () => {
    const { hub, seen, provider, addKey } = setup((s) => (s.headers.get("x-api-key") === ANTHROPIC_KEY ? new Response("{}", { status: 401 }) : undefined));
    provider("claude");
    const bad = (await addKey("claude", ANTHROPIC_KEY)).json.account.id as string;
    const user = await createUser(hub, "m@example.com");
    const send = () => call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE });
    const refused = await send();
    expect(refused.status).toBe(502);
    expect(refused.json.error.message).toContain("could not sign in to Claude");
    expect(hub.store.getProviderAccount(bad)?.lastError).toContain("401");
    await addKey("claude", "sk-ant-api03-second-key");
    expect((await send()).status).toBe(200);
    expect(seen.at(-1)!.headers.get("x-api-key")).toBe("sk-ant-api03-second-key");
  });

  test("a shared account serves only what is answered and metered at once", async () => {
    const { hub, seen, provider, subscription, addKey } = setup(undefined, { upstreamKeys: { anthropic: "a", openai: "o", gemini: "g" } });
    const claude = provider("claude");
    provider("codex");
    hub.store.createProvider({ slug: "compat", name: "Compat", type: "openai_compatible", config: { baseUrl: "http://compat.fake/v1", apiKey: "sk-compat" } });
    await addKey("claude", ANTHROPIC_KEY);
    await addKey("codex", OPENAI_KEY);
    const user = await createUser(hub, "m@example.com");
    const refused = async (paths: string[]) => {
      for (const request of paths) {
        const [method, path] = request.split(" ") as [string, string];
        // `fetch` would tidy up `..` itself; the encoded slash is what reaches the Hub.
        const res = await call(hub, method, path, { key: user.key, ...(method === "POST" ? { body: MESSAGE } : {}) });
        expect([request, res.status]).toEqual([request, 400]);
      }
      expect(seen).toHaveLength(0);
    };
    const anthropic = (base: string) => [
      `POST ${base}/v1/messages/batches`, `GET ${base}/v1/messages/batches`, `GET ${base}/v1/messages/batches/msgbatch_1/results`,
      `POST ${base}/v1/messages/batches/msgbatch_1/cancel`, `DELETE ${base}/v1/messages/batches/msgbatch_1`, `GET ${base}/v1/messages/..%2ffiles`, `GET ${base}/v1/files`,
    ];
    const openai = (base: string) => [`GET ${base}/v1/responses/resp_1`, `DELETE ${base}/v1/responses/resp_1`, `GET ${base}/v1/responses/..%2ffiles`, `GET ${base}/v1/files`, `GET ${base}/v1/batches`];
    await refused([...anthropic("/p/claude"), ...anthropic("/proxy/llm/anthropic"), ...openai("/p/codex"), ...openai("/p/compat"), ...openai("/proxy/llm/openai"), ...openai("/proxy/dictation/openai")]);
    await refused(["GET /proxy/llm/gemini/v1beta/files", "POST /proxy/dictation/gemini/v1beta/models/x:batchGenerateContent", "GET /proxy/dictation/gemini/v1beta/cachedContents"]);
    // Paid for, but its tokens are only told to whoever asks for the stored response later.
    for (const base of ["/p/codex", "/p/compat", "/proxy/llm/openai"]) {
      expect((await call(hub, "POST", `${base}/v1/responses`, { key: user.key, body: { model: "gpt-6.3-astra", input: "hi", background: true } })).status).toBe(400);
    }
    expect(seen).toHaveLength(0);

    subscription(claude.id);
    await call(hub, "PATCH", `/api/admin/users/${user.userId}`, { key: hub.adminKey, body: { accountAccess: "subscription" } });
    await refused(anthropic("/p/claude"));
    expect((await call(hub, "POST", "/p/claude/v1/messages/count_tokens", { key: user.key, body: MESSAGE })).status).toBe(200);
  });

  test("a streamed answer counts also when the client does not ask for its usage, and when it hangs up before that comes", async () => {
    const events = (...list: Json[]) => list.map((e) => `data: ${JSON.stringify(e)}\n\n`);
    const usage = { prompt_tokens: 1000, completion_tokens: 100 };
    let sent = 0;
    const { hub, seen, provider, addKey } = setup((s) => {
      if (s.url.includes("completions")) {
        return sse([
          ...events({ model: "gpt-5", choices: [{ index: 0, delta: { content: "hi" } }], usage: null }, { model: "gpt-5", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          // Like OpenAI: only when asked.
          ...(s.body.stream_options?.include_usage ? events({ model: "gpt-5", choices: [], usage }) : []),
          "data: [DONE]\n\n",
        ]);
      }
      return sse(events({ type: "response.output_text.done", text: "all of it" }, { type: "response.completed", response: { model: "gpt-5", usage: { input_tokens: 1000, output_tokens: 100 } } }), 30);
    }, { upstreamKeys: { openai: OPENAI_KEY, openrouter: "sk-or", groq: "gsk" }, upstreamBases: { openai: "http://openai.fake", openrouter: "http://openrouter.fake", groq: "http://groq.fake" } });
    provider("codex");
    await addKey("codex", OPENAI_KEY);
    hub.store.createProvider({ slug: "vllm", name: "vLLM", type: "openai_compatible", config: { baseUrl: "http://vllm.fake/v1", apiKey: "sk-vllm" } });
    const member = await createUser(hub, "m@example.com");
    const counted = () => hub.store.usageTotals("2000-01-01", member.userId);
    const post = (path: string, body: Json) => call(hub, "POST", path, { key: member.key, body });

    for (const path of ["/proxy/llm/openai/v1/chat/completions", "/proxy/llm/openrouter/v1/completions", "/proxy/dictation/groq/v1/chat/completions", "/p/vllm/v1/chat/completions", "/p/vllm/chat/completions"]) {
      for (const options of [{}, { stream_options: { include_usage: false, include_obfuscation: false } }, { stream_options: { include_usage: true } }] as Json[]) {
        const asked = options.stream_options?.include_usage === true;
        const res = await post(path, { model: "gpt-5", stream: true, messages: [], ...options });
        expect(seen.at(-1)!.body).toEqual({ model: "gpt-5", stream: true, messages: [], stream_options: { ...options.stream_options, include_usage: true } });
        // A client that did not ask gets no event without `choices[0]`.
        expect([res.text.includes('"choices":[]'), res.text.includes('"hi"'), res.text.endsWith("data: [DONE]\n\n")]).toEqual([asked, true, true]);
        expect(counted()).toMatchObject({ requests: ++sent, inputTokens: 1000 * sent, outputTokens: 100 * sent });
      }
      expect((await post(path, { model: "gpt-5", messages: [] })).status).toBe(200);
      expect(seen.at(-1)!.body).toEqual({ model: "gpt-5", messages: [] });
      hub.store.raw.exec("DELETE FROM hub_usage_logs");
      sent = 0;
      // Nobody could say what this one uses.
      expect((await call(hub, "POST", path, { key: member.key, body: "\u001f\u008bzipped", headers: { "content-encoding": "gzip", "content-type": "application/json" } })).status).toBe(400);
    }

    // With the whole text there, the client hangs up.
    for (const path of ["/p/codex/v1/responses", "/proxy/llm/openai/v1/responses"]) {
      const res = await hub.fetch(new Request(`http://hub.local${path}`, { method: "POST", headers: { authorization: `Bearer ${member.key}`, "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-5", stream: true, input: "hi" }) }));
      const reader = res.body!.getReader();
      for (let text = ""; !text.includes("all of it");) text += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      sent++;
    }
    for (let i = 0; i < 100 && counted().requests < sent; i++) await Bun.sleep(20);
    expect(counted()).toMatchObject({ requests: 2, inputTokens: 2000, outputTokens: 200 });
    hub.store.updateUser(member.userId, { limit5hUsd: 0.001 });
    expect((await post("/p/codex/v1/responses", { model: "gpt-5", stream: true, input: "hi" })).status).toBe(429);
  });

  test("a key without credit fails over like one at its limit", async () => {
    const { hub, seen, provider, subscription, addKey } = setup((s) =>
      s.headers.get("x-api-key") === ANTHROPIC_KEY
        ? Response.json({ type: "error", error: { type: "credit_balance_too_low", message: "Out of credit" } }, { status: 402 })
        : s.headers.get("x-api-key") === "sk-ant-api03-capped-key"
          ? Response.json({ type: "error", error: { type: "insufficient_quota", message: "Quota exhausted" } }, { status: 429 })
          : undefined);
    const p = provider("claude", "api_key");
    const broke = (await addKey("claude", ANTHROPIC_KEY)).json.account.id as string;
    await addKey("claude", "sk-ant-api03-capped-key");
    const user = await createUser(hub, "m@example.com");
    const send = () => call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE });

    const alone = await send();
    expect(alone.status).toBe(429);
    expect(alone.json.error.message).toBe("Every Claude account on your Hub has reached its limit.");
    expect(hub.store.getProviderAccount(broke)).toMatchObject({ lastError: "Out of credit", cooldownUntil: expect.any(String) });
    expect(seen).toHaveLength(2);

    subscription(p.id);
    expect((await send()).status).toBe(200);
    // Both keys are left alone for a while.
    expect(seen).toHaveLength(3);
  });

  test("a request the vendor finds wrong is not blamed on the key", async () => {
    const wrong = { type: "error", error: { type: "invalid_request_error", message: "max_tokens: Field required (org_internal_leak)" } };
    const { hub, seen, provider, addKey } = setup(() => Response.json(wrong, { status: 400 }));
    provider("claude");
    const id = (await addKey("claude", ANTHROPIC_KEY)).json.account.id as string;
    await addKey("claude", "sk-ant-api03-second-key");
    const user = await createUser(hub, "m@example.com");
    const res = await call(hub, "POST", "/p/claude/v1/messages", { key: user.key, body: MESSAGE });
    expect(res.status).toBe(400);
    // Preserves Anthropic error shape with plain Hub wording and never leaks raw vendor body.
    expect(res.json).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
    expect(res.text).not.toContain("org_internal_leak");
    expect(seen).toHaveLength(1);
    expect(hub.store.getProviderAccount(id)?.cooldownUntil).toBeNull();
  });

  test("a conversation stays with its account, and goes on when another one cannot read its reasoning", async () => {
    const { hub, seen, provider, subscription } = setup((s) => {
      if (s.body.input?.some((i: Json) => i.type === "reasoning" && i.encrypted_content !== s.headers.get("chatgpt-account-id"))) {
        return Response.json({ error: { code: "invalid_encrypted_content", message: "The encrypted content could not be verified." } }, { status: 400 });
      }
      return new Response('data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":1,"output_tokens":1}}}\n\n', { headers: { "content-type": "text/event-stream" } });
    });
    const p = provider("codex");
    const [a, b] = [subscription(p.id, "acct_a"), subscription(p.id, "acct_b")];
    const user = await createUser(hub, "m@example.com");
    const turn = (session: string, input: Json[]) =>
      call(hub, "POST", "/p/codex/v1/responses", { key: user.key, headers: { "session-id": session }, body: { model: "gpt-6.3-astra", stream: true, input } });
    const said = { type: "message", role: "user", content: "hi" };
    const modelCalls = () => seen.filter((s) => !s.url.includes("/wham/usage"));
    const used = () => modelCalls().at(-1)!.headers.get("chatgpt-account-id");

    await turn("s1", [said]);
    expect(used()).toBe("acct_a");
    await turn("s2", [said]);
    expect(used()).toBe("acct_b");
    await turn("s1", [said, { type: "reasoning", encrypted_content: "acct_a" }]);
    expect(used()).toBe("acct_a");
    expect(modelCalls()).toHaveLength(3);

    hub.store.updateProviderAccount(a.id, { disabled: true });
    expect((await turn("s1", [said, { type: "reasoning", encrypted_content: "acct_a" }])).status).toBe(200);
    expect(used()).toBe("acct_b");
    expect(modelCalls().at(-1)!.body.input).toEqual([said]);
    expect(b.id).not.toBe(a.id);
  });
});

describe("what the user is told", () => {
  test("paused, empty, not for this kind, budget: the same words in the list and in the refusal", async () => {
    const { hub, seen, provider, subscription, access } = setup();
    const claude = provider("claude");
    const codex = provider("codex");
    const user = await createUser(hub, "m@example.com");
    const list = async () => Object.fromEntries((await access(user.key)).items.map((i) => [i.slug, i.access]));
    const refusal = async (slug: string, path = "/v1/messages") => (await call(hub, "POST", `/p/${slug}${path}`, { key: user.key, body: MESSAGE })).json.error;

    expect((await list()).claude).toEqual({ state: "no_account", message: "Claude on your Hub has no account yet.", resetAt: null });
    const seat = subscription(claude.id);
    subscription(codex.id);
    expect((await list()).claude!.state).toBe("ready");

    hub.store.updateUser(user.userId, { accountAccess: "api_key" });
    expect((await list()).claude!.message).toBe("Claude on your Hub has no API key for you.");
    hub.store.updateUser(user.userId, { accountAccess: "any" });

    hub.store.updateProviderAccount(seat.id, { disabled: true });
    expect((await list()).claude!.message).toBe("Every Claude account on your Hub is paused.");
    hub.store.updateProviderAccount(seat.id, { disabled: false });
    hub.store.updateProvider("claude", { enabled: false });
    expect((await list()).claude!.message).toBe("Claude is paused on your Hub.");
    expect((await refusal("claude")).message).toBe("Claude is paused on your Hub.");
    hub.store.updateProvider("claude", { enabled: true });

    hub.store.updateUser(user.userId, { limit5hUsd: 0 });
    const spent = "Your 5-hour budget on the Hub is used up ($0.00 of $0.00).";
    expect((await list()).codex).toMatchObject({ state: "budget_used", message: spent });
    expect((await refusal("claude")).message).toBe(spent);
    // The Codex CLI stops at once only for this type; otherwise it would wait silently until the budget is back.
    expect(await refusal("codex", "/v1/responses")).toMatchObject({ type: "usage_limit_reached", message: spent });
    expect(seen).toHaveLength(0);
  });

  test("vendor keys are listed for those who may use them", async () => {
    const { hub, access } = setup(undefined, { upstreamKeys: { gemini: "g", sarvam: "s" } });
    const user = await createUser(hub, "m@example.com");
    expect((await access(user.key)).vendors).toEqual(["gemini"]);
    hub.store.updateUser(user.userId, { accountAccess: "subscription" });
    expect((await access(user.key)).vendors).toEqual([]);
    expect((await call(hub, "POST", "/proxy/llm/gemini/v1beta/models/x:generateContent", { key: user.key, body: {} })).status).toBe(403);
  });
});

describe("dictation is not a second way to the models", () => {
  const BASES = { openai: "http://openai.fake", groq: "http://groq.fake", gemini: "http://gemini.fake", sarvam: "http://sarvam.fake" };
  const SPEECH = [
    "POST /openai/v1/audio/transcriptions", "POST /groq/v1/audio/transcriptions",
    "POST /gemini/v1beta/models/gemini-transcribe-1:generateContent", "POST /gemini/upload/v1beta/files",
    "POST /sarvam/speech-to-text", "POST /sarvam/speech-to-text/job/v1", "POST /sarvam/speech-to-text/job/v1/upload-files",
    "POST /sarvam/speech-to-text/job/v1/job-1/start", "GET /sarvam/speech-to-text/job/v1/job-1/status", "POST /sarvam/speech-to-text/job/v1/download-files",
  ];
  const MODEL = ["POST /openai/v1/chat/completions", "POST /groq/v1/chat/completions", "POST /gemini/v1beta/models/gemini-3.5-flash:generateContent"];
  const NEVER = [
    "POST /openai/v1/responses", "POST /openai/v1/embeddings", "POST /openai/v1/images/generations", "POST /openai/v1/completions", "GET /openai/v1/models",
    "GET /gemini/v1beta/models", "POST /gemini/v1beta/models/gemini-3.5-flash:streamGenerateContent", "POST /gemini/v1beta/models/gemini-3.5-flash:embedContent",
    "POST /gemini/v1beta/models/gemini-3.5-flash%2ftranscribe:generateContent", "POST /sarvam/v1/chat/completions",
  ];

  test("speech to text is open to everybody, polishing follows the account kind and the budget, the rest is refused", async () => {
    const { hub, seen } = setup(undefined, { upstreamBases: BASES, upstreamKeys: { openai: "o", groq: "q", gemini: "g", sarvam: "s" } });
    const user = await createUser(hub, "m@example.com");
    const statuses = async (requests: string[]) => {
      const out: number[] = [];
      for (const request of requests) {
        const [method, path] = request.split(" ") as [string, string];
        out.push((await call(hub, method, `/proxy/dictation${path}`, { key: user.key, ...(method === "POST" ? { body: { model: "x" } } : {}) })).status);
      }
      return out;
    };
    const all = (requests: string[], status: number) => requests.map(() => status);

    expect(await statuses([...SPEECH, ...MODEL])).toEqual(all([...SPEECH, ...MODEL], 200));
    expect(seen).toHaveLength(SPEECH.length + MODEL.length);
    expect(await statuses(NEVER)).toEqual(all(NEVER, 400));
    expect(seen).toHaveLength(SPEECH.length + MODEL.length);

    for (const [patch, status] of [
      [{ accountAccess: "subscription" }, 403],
      [{ accountAccess: "any", limit5hUsd: 0 }, 429],
    ] as const) {
      hub.store.updateUser(user.userId, patch);
      seen.length = 0;
      expect(await statuses([...MODEL, ...NEVER])).toEqual(all([...MODEL, ...NEVER], status));
      expect(seen).toHaveLength(0);
      expect(await statuses(SPEECH)).toEqual(all(SPEECH, 200));
      expect(seen).toHaveLength(SPEECH.length);
    }
  });
});

test("the dashboard adds keys, picks the first kind and sets each user's accounts", () => {
  const html = readFileSync(join(import.meta.dir, "..", "dashboard.ts"), "utf8");
  for (const part of ['data-add-key-type="', 'data-prov-first-kind="', 'name="accountAccess"', 'data-access-for="', "patch.accountAccess", "never shown again."]) expect(html).toContain(part);
});
