import { afterEach, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_MODEL, DEFAULT_FLAGSHIP_MODEL, isHubKey, type AcpPreset, type HubAccountKind, type HubAgentMode, type HubConfigPatch, type ModelConfig } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer } from "../../../hub/src/server";
import { HarnessAccess, withAnthropicCustomHeader, withGeminiCustomHeader } from "../acp/access";
import { ANTIGRAVITY_PROXY_PREFIX, AntigravityHubProxy } from "../acp/antigravity-proxy";
import { keepToolsOnHub, setupTool, unsetupTool, type ToolSetupInput } from "../hub/tool-config";
import { AnthropicProvider } from "../llm/providers/anthropic";
import { LlmRouter, type HubLlm } from "../llm/router";
import { silentLogger } from "../util/log";
import { SecretStore } from "../secrets";
import { cleanupDirs, startDaemon, until } from "./helpers";
import { fakeVendor, installFakeCli, makeMember } from "./hub-helper";

/**
 * Agents use the Hub's accounts with no login of their own: a real Hub in this process, fake vendors behind it, and
 * fake CLIs that log what Helm gave them.
 */

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

type Cli = "claude" | "codex" | "gemini" | "agy";
type Login = "ok" | "expired" | "moved" | "asks";
const PRESET: Record<Cli, Exclude<AcpPreset, "custom">> = { claude: "claude-acp", codex: "codex-acp", gemini: "gemini-acp", agy: "antigravity-acp" };
const TYPE = { claude: "claude", codex: "codex", gemini: "antigravity", agy: "antigravity" } as const;
interface Seen { cli: Cli; what: string; args: string[]; env: Record<string, string>; stdin: string; params?: any }

async function setup(opts: { accounts?: Cli[]; logins?: Partial<Record<Cli, Login>>; connect?: boolean; probeHarnesses?: boolean; inPod?: boolean } = {}) {
  const work = mkdtempSync(join(tmpdir(), "helm-hub-agents-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const [bin, home, log] = [join(work, "bin"), join(work, "home"), join(work, "cli.log")];
  mkdirSync(bin);
  mkdirSync(home);
  for (const cli of Object.keys(PRESET)) installFakeCli(bin, cli);
  const login = (cli: Cli, state: Login) => {
    writeFileSync(join(home, `${cli}-login`), state);
    if (cli !== "gemini") return;
    // What the real one leaves behind after a sign-in with Google.
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "oauth_creds.json"), "{}");
    writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }));
  };
  for (const [cli, state] of Object.entries(opts.logins ?? {})) login(cli as Cli, state);

  const hub = createHubServer({
    dataDir: join(work, "hub"), env: {}, log: () => {}, fetch: async (req) => fakeVendor(req),
    upstreamBases: { anthropic: "http://anthropic.fake", openai: "http://openai.fake" },
  });
  hub.listen(0);
  cleanups.push(() => hub.close());
  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${hub.ctx.publicUrl}${path}`, { method, headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(res.status).toBeLessThan(300);
    return (await res.json()) as any;
  };
  const key = await makeMember(hub, { email: "m@example.com" }), userId = hub.store.getUserByEmail("m@example.com")!.id;
  for (const cli of opts.accounts ?? (["claude", "codex", "gemini"] as const)) {
    const { provider: p } = hub.store.ensurePooledProvider(TYPE[cli]);
    hub.store.createProviderAccount({ providerId: p.id, label: "seat", email: `seat-${cli}@example.com`, accountId: `acct-${cli}`, projectId: "proj", accessToken: "oauth_seat", expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  }

  const t = await startDaemon({
    env: { PATH: bin, HOME: home, FAKE_CLI_LOG: log, HUB_KEY: key, HELM_TOKEN: "must-not-leak", ...(opts.inPod && { HELM_CLOUD_POD: "1", HELM_HUB_URL: hub.ctx.publicUrl, HELM_HUB_API_KEY: key }) },
    probeHarnesses: opts.probeHarnesses ?? opts.inPod ?? false,
  });
  cleanups.push(() => t.stop());
  const configure = (config: HubConfigPatch) => t.rpc("hub.configure", { config });
  if (opts.connect !== false && !opts.inPod) expect((await configure({ url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true })).connected).toBe(true);

  const chats = new Map<string, Cli>();
  const thread = (cli: Cli) => {
    const { id } = t.daemon.core.createThread({ roleId: t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title: cli });
    chats.set(id, cli);
    return id;
  };
  /** One turn: what the chat shows. */
  const say = async (threadId: string, content: string) => {
    const helm = t.daemon.core.getRole(t.daemon.core.getDefaultRoleId()!)!;
    t.daemon.core.upsertRole({ id: helm.id, role: { ...helm, modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: PRESET[chats.get(threadId)!], acpCwd: work } } });
    const { runId } = await t.rpc("threads.send", { threadId, content });
    const run = await t.daemon.runtime.waitForRun(runId);
    const replies = t.daemon.core.threads.transcript(threadId).filter((m) => m.runId === runId && m.authorType === "agent");
    return { status: run.status, error: run.error, replies: replies.map((m) => m.content) };
  };
  const seen = (cli?: Cli) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Seen) : []).filter((s) => !cli || s.cli === cli);
  const turns = (cli: Cli) => seen(cli).filter((s) => s.what === "turn");
  const allow = (accountAccess: "any" | HubAccountKind) => admin("PATCH", `/api/admin/users/${userId}`, { accountAccess });
  /** Forget the Hub's last answer, as ten seconds would. */
  const later = () => t.daemon.hubClient.refreshLlm(0);
  /** Ensure this pooled provider exists and add an account to it. */
  const provide = (
    cli: Cli,
    label = "seat",
    extra: { email?: string; accountId?: string; accessToken?: string; remainingPercent?: number } = {},
  ) => {
    const { provider: p } = hub.store.ensurePooledProvider(TYPE[cli]);
    const now = new Date().toISOString();
    const quota =
      extra.remainingPercent !== undefined
        ? {
            fetchedAt: now,
            source: "poll" as const,
            windows: [
              {
                name: TYPE[cli] === "claude" ? "5h" : TYPE[cli] === "codex" ? "primary" : "gemini-4-neon",
                remainingPercent: extra.remainingPercent,
                usedPercent: 100 - extra.remainingPercent,
              },
            ],
          }
        : undefined;
    return hub.store.createProviderAccount({
      providerId: p.id,
      label,
      email: extra.email ?? `${label}@example.com`,
      accountId: extra.accountId ?? `acct_${label}`,
      projectId: "proj",
      accessToken: extra.accessToken ?? `oauth_${label}`,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      ...(quota ? { quota, quotaUpdatedAt: now } : {}),
    });
  };
  /** What somebody gets who types `claude` in a terminal here. */
  const typeClaude = async () => {
    const proc = Bun.spawn([join(bin, "claude")], { env: { PATH: bin, HOME: home, FAKE_CLI_LOG: log }, stdin: new Blob([`${JSON.stringify({ message: { content: [{ text: "hi" }] } })}\n`]), stdout: "pipe" });
    return JSON.parse((await new Response(proc.stdout).text()).trim().split("\n").at(-1)!).result as string;
  };
  /** Where the CLIs' own settings lead: a provider's slug, if any. */
  const settings = () => {
    const [claude, codex] = [join(home, ".claude/settings.json"), join(home, ".codex/config.toml")].map((file) => (existsSync(file) ? readFileSync(file, "utf8") : ""));
    const toml = Bun.TOML.parse(codex!) as any;
    return { claude: /\/p\/([\w-]+)"/.exec(claude!)?.[1], codex: /\/p\/([\w-]+)\/v1/.exec(toml.model_providers?.[toml.model_provider]?.base_url)?.[1] };
  };
  /** Some minutes later: helmd looks again who is signed in. */
  const look = () => {
    (t.daemon.harnessAccess as unknown as { logins: Map<string, unknown> }).logins.clear();
    return (t.daemon as unknown as { checkHarnesses(): Promise<void> }).checkHarnesses();
  };
  return { t, hub, home, key, userId, admin, allow, configure, thread, say, seen, turns, login, later, provide, typeClaude, settings, look };
}

describe("agents on the Hub's accounts", () => {
  test("no login: every harness runs with the Hub, given only to its own process", async () => {
    const s = await setup();
    for (const cli of ["claude", "codex", "gemini", "agy"] as const) expect(await s.say(s.thread(cli), "hello")).toEqual({ status: "completed", error: undefined, replies: ["paid by subscription"] });

    const url = s.hub.ctx.publicUrl;
    const [claude, codex, gemini, agy] = [s.turns("claude")[0]!, s.turns("codex")[0]!, s.turns("gemini")[0]!, s.turns("agy")[0]!];
    expect(claude.env).toMatchObject({ ANTHROPIC_BASE_URL: `${url}/p/claude`, ANTHROPIC_AUTH_TOKEN: s.key, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" });
    expect(codex.args.join(" ")).toContain(`base_url="${url}/p/codex/v1"`);
    expect(codex.env.HELM_CODEX_HUB_TOKEN).toBe(s.key);
    expect(gemini.env).toMatchObject({ GOOGLE_GEMINI_BASE_URL: `${url}/p/antigravity`, GEMINI_API_KEY: s.key });
    expect(agy.env.GOOGLE_GEMINI_BASE_URL).toBe(`${s.t.daemon.url}${ANTIGRAVITY_PROXY_PREFIX}`);
    expect(agy.env.GEMINI_API_KEY).toBeTruthy();
    expect(agy.env.GEMINI_API_KEY).not.toBe(s.key);
    expect(JSON.stringify(agy.env)).not.toContain(s.key);
    const gemDirIdx = agy.args.indexOf("--gemini-dir");
    expect(gemDirIdx).toBeGreaterThanOrEqual(0);
    const agySettings = readFileSync(join(agy.args[gemDirIdx + 1]!, "antigravity-cli", "settings.json"), "utf8");
    expect(JSON.parse(agySettings)).toEqual({ modelProvider: "gemini" });
    expect(agySettings).not.toContain(s.key);
    for (const c of s.seen()) {
      // Other users of the computer can read a process's arguments, not its environment.
      expect(c.args.join(" ")).not.toContain(s.key);
      expect(JSON.stringify(c.env)).not.toContain("must-not-leak");
    }
    for (const own of [".claude", ".claude.json", ".codex", ".gemini"]) expect(existsSync(join(s.home, own))).toBe(false);

    // Everybody to API keys: nothing changes on the computer, not even in a running chat.
    await s.admin("POST", "/api/admin/providers/claude/accounts", { apiKey: "sk-ant-api03-company" });
    await s.admin("POST", "/api/admin/providers/codex/accounts", { apiKey: "sk-proj-company" });
    await s.allow("api_key");
    await s.later();
    expect((await s.say(s.thread("claude"), "again")).replies).toEqual(["paid by API key"]);
    expect((await s.say(s.thread("codex"), "again")).replies).toEqual(["paid by API key"]);
  }, 30_000);

  test("the commands an agent runs do not get the Hub's key", async () => {
    const s = await setup();
    for (const cli of ["codex", "gemini"] as const) await s.say(s.thread(cli), "hello");
    // Codex gives its commands everything in its environment, apart from what these settings empty.
    for (const c of s.turns("codex")) {
      const tokens = Object.keys(c.env).filter((name) => /^HELM_.*TOKEN/.test(name));
      expect(tokens.sort()).toEqual(["HELM_CODEX_HUB_TOKEN", "HELM_CODEX_MCP_TOKEN"]);
      for (const name of tokens) expect(c.args).toContain(`shell_environment_policy.set.${name}=""`);
    }
    const { env } = s.turns("gemini")[0]!;
    const text = readFileSync(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH!, "utf8");
    expect(text).not.toContain(s.key);
    const redaction = JSON.parse(text).security.environmentVariableRedaction;
    expect(redaction).toMatchObject({ enabled: true, blocked: ["GEMINI_API_KEY", "GEMINI_CLI_CUSTOM_HEADERS"] });
    expect(redaction.allowed).toContain("PATH");
    expect(redaction.allowed).not.toContain("GEMINI_API_KEY");
    expect(redaction.allowed).not.toContain("GEMINI_CLI_CUSTOM_HEADERS");
  }, 30_000);

  test("internal requests, model lists and direct API calls use it too", async () => {
    const s = await setup();
    for (const patch of [{ mode: "codex", model: "gpt-6.3-astra" }, { mode: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "gemini-acp" }] as const) {
      s.t.daemon.runtime.setInternalModel({ ...patch, fallback: false });
      expect((await s.t.daemon.runtime.complete({ purpose: "test", system: "Be brief.", user: "hi" })).text).toBe("paid by subscription");
    }
    expect((await s.t.daemon.acpModels.get({ preset: "codex-acp" })).models.map((m) => m.id)).toContain("gpt-6.3-astra");

    const router = new LlmRouter({ secrets: s.t.daemon.secrets, hub: s.t.daemon.hubClient });
    const ask = () => router.complete({ system: "Be brief.", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], config: DEFAULT_FLAGSHIP_MODEL });
    expect(router.canServe(DEFAULT_FLAGSHIP_MODEL)).toBe(true);
    expect((await ask()).content).toEqual([{ type: "text", text: "paid by subscription" }]);
    s.hub.store.updateUser(s.userId, { limit5hUsd: 0 });
    await expect(ask()).rejects.toThrow("Your 5-hour budget on the Hub is used up");
    await s.configure({ agentMode: "never" });
    expect(router.canServe(DEFAULT_FLAGSHIP_MODEL)).toBe(false);
  }, 30_000);

  test("a new person without a harness gets an answer from whatever the company has", async () => {
    const s = await setup({ accounts: ["codex"], connect: false });
    const { core, runtime } = s.t.daemon;
    const { invite } = await s.admin("POST", "/api/admin/users", { email: "new@example.com" });
    expect(await s.t.rpc("hub.join", { link: invite.url })).toMatchObject({ connected: true });
    const id = s.thread("codex"), userId = s.hub.store.getUserByEmail("new@example.com")!.id;
    const ask = async () => {
      const run = await runtime.waitForRun((await s.t.rpc("threads.send", { threadId: id, content: "hello" })).runId);
      return [run.status, run.model, run.error ?? core.threads.transcript(id).filter((m) => m.runId === run.id && m.authorType === "agent").map((m) => m.content).join()];
    };
    const standIn = async () => (await s.t.rpc("agents.stand_in", { id: core.getDefaultRoleId()! })).model?.model;
    expect(await ask()).toEqual(["completed", "gpt-6.2-sol", "paid by subscription"]);
    expect(await standIn()).toBe("gpt-6.2-sol");
    // What syncs to the person's other computers is not touched.
    expect(core.getRole(core.getDefaultRoleId()!)!.modelConfig).toEqual(DEFAULT_FLAGSHIP_MODEL);

    // The reason is that of the vendor the company has.
    s.hub.store.updateUser(userId, { limit5hUsd: 0 });
    await s.later();
    expect(await ask()).toEqual(["failed", "gpt-6.2-sol", expect.stringContaining("Your 5-hour budget on the Hub is used up")]);
    s.hub.store.updateUser(userId, { limit5hUsd: null });

    // Claude is what Helm starts with, so it is used once the company has it. (`ok`: the scripted Anthropic API here.)
    const claude = s.hub.store.createProvider({ slug: "team-claude", name: "claude", type: "claude" });
    s.hub.store.createProviderAccount({ providerId: claude.id, label: "seat", email: "seat@example.com", accountId: "acct", accessToken: "oauth_seat" });
    await s.later();
    expect(await ask()).toEqual(["completed", DEFAULT_FLAGSHIP_MODEL.model, "ok"]);
    expect(await standIn()).toBeUndefined();

    // A model that somebody chose is not replaced.
    const helm = core.getRole(core.getDefaultRoleId()!)!;
    core.upsertRole({ id: helm.id, role: { ...helm, modelConfig: { provider: "gemini", model: "gemini-4-neon" } } });
    expect(await ask()).toEqual(["failed", "gemini-4-neon", "Your Hub has no Antigravity for you. Whoever runs the Hub can add it."]);
  }, 30_000);

  test("a Hub key that `helm hub setup` put in the shell is never sent to a vendor", async () => {
    const shell = { OPENAI_API_KEY: "hk_FROM_SHELL", GEMINI_API_KEY: "hk_FROM_SHELL", ANTHROPIC_API_KEY: "hka_FROM_SHELL" };
    const secrets = new SecretStore(undefined, shell);
    const calls: { url: string; headers: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input as string, init);
      calls.push({ url: req.url, headers: JSON.stringify([...req.headers]) });
      return fakeVendor(req);
    }) as typeof fetch;
    const hub: HubLlm = {
      agentMode: () => "own_first", refreshLlm: async () => {}, isHubKey,
      llmRoute: (provider) => provider === "openai" ? { ready: true, baseUrl: "https://hub.test/p/codex/v1", apiKey: "hk_PERSON" } : { ready: false, message: "no", absent: true },
    };
    const ask = (router: LlmRouter, config: ModelConfig) => router.complete({ system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], config });
    const configs: ModelConfig[] = [DEFAULT_FLAGSHIP_MODEL, { provider: "openai", model: "m" }, { provider: "openai", model: "m", apiKeyEnvOrRef: "env:OPENAI_API_KEY" }, { provider: "gemini", model: "m" }];

    const alone = new LlmRouter({ secrets, fetch: fetchImpl });
    for (const config of configs) {
      expect(alone.canServe(config)).toBe(false);
      await expect(ask(alone, config)).rejects.toThrow();
    }
    expect(calls).toEqual([]);
    const joined = new LlmRouter({ secrets, fetch: fetchImpl, hub });
    for (const config of configs.slice(1, 3)) await ask(joined, config);
    expect(calls.map((c) => [c.url, c.headers.includes("hk_PERSON")])).toEqual([["https://hub.test/p/codex/v1/responses", true], ["https://hub.test/p/codex/v1/responses", true]]);
    // A real key behind it still counts, and an address named together with the key gets that key.
    secrets.set("openai_api_key", "sk-own");
    await ask(alone, configs[1]!);
    await ask(alone, { ...configs[2]!, baseUrl: "https://hub.test/p/other/v1" });
    expect(calls.slice(2).map((c) => [c.url, /(sk-own|hk_FROM_SHELL)/.exec(c.headers)?.[0]])).toEqual([["https://api.openai.com/v1/responses", "sk-own"], ["https://hub.test/p/other/v1/responses", "hk_FROM_SHELL"]]);
  });

  test("nor is one that looks like any other key, also after the computer got a new one", async () => {
    const shell = { OPENAI_API_KEY: "my-own-key", GEMINI_API_KEY: "key-of-the-command-line", ANTHROPIC_API_KEY: "sk-real" };
    const t = await startDaemon({ env: shell, llmProviders: {}, internalModel: "real" });
    try {
      const { hubClient, secrets, llm, dictation, config } = t.daemon;
      const taken = () => [
        ...(["openai", "gemini", "anthropic"] as const).map((provider) => llm.canServe({ provider, model: "m" })),
        ...dictation.getStatus().providers.filter(({ id }) => id === "openai" || id === "gemini").map(({ available }) => available),
      ];
      expect(taken()).toEqual([true, true, true, true, true]);
      secrets.set("hub_api_key", "my-own-key");
      writeFileSync(join(config.dataDir, "hub-cli.json"), JSON.stringify({ url: "https://hub.test", apiKey: "key-of-the-command-line" }));
      // Also with the Hub switched off: the key still opens the account.
      expect(hubClient.agentMode()).toBe("never");
      expect(taken()).toEqual([false, false, true, false, false]);
      expect(llm.canServe({ provider: "openai", model: "m", apiKeyEnvOrRef: "env:OPENAI_API_KEY" })).toBe(false);
      // helmd keeps the environment it was started with.
      secrets.set("hub_api_key", "hk_new");
      rmSync(join(config.dataDir, "hub-cli.json"));
      expect(taken()).toEqual([false, false, true, false, false]);
    } finally {
      await t.stop();
    }
  });

  test("nor is one that `helm hub setup` wrote and Helm never had, also after a restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "helm-setup-key-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const own = "my-own-chosen-key-123", dataDir = join(home, ".helm"), hubUrl = "https://hub.test", sent: string[] = [];
    const taken = async (env: Record<string, string>, saved?: string) => {
      const t = await startDaemon({
        env: { HOME: home, PATH: "", ...env }, config: { dataDir, dbPath: join(dataDir, "helm.db") }, internalModel: "real",
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const req = new Request(input as string, init);
          sent.push(`${new URL(req.url).host} ${JSON.stringify([...req.headers])}`);
          return fakeVendor(req);
        }) as typeof fetch,
      });
      try {
        const { secrets, llm, dictation } = t.daemon;
        secrets.set("hub_api_key", "hk_other");
        if (saved) secrets.set("openai_api_key", saved);
        for (const provider of ["openai", "gemini"] as const) {
          await llm.complete({ system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], config: { provider, model: "m" } }).catch(() => undefined);
        }
        return [
          ...(["openai", "gemini"] as const).map((provider) => llm.canServe({ provider, model: "m" })),
          ...dictation.getStatus().providers.filter(({ id }) => id === "openai" || id === "gemini").map(({ available }) => available),
        ];
      } finally {
        await t.stop();
      }
    };
    // The shell profile exports each key beside the address it is for. Nothing else on this computer knows the key.
    const exported = { GEMINI_API_KEY: own, GOOGLE_GEMINI_BASE_URL: `${hubUrl}/p/agy`, OPENAI_API_KEY: own, OPENAI_BASE_URL: `${hubUrl}/p/router/v1` };
    for (let start = 0; start < 2; start++) expect(await taken(exported)).toEqual([false, false, false, false]);
    // The key alone, from a helmd that was started without the addresses, or one that the person saved as OpenAI's.
    for (const tool of ["antigravity", "openai"] as const) setupTool(tool, { homeDir: home, env: { HOME: home, SHELL: "/bin/zsh" }, hubUrl, slug: "x", apiKey: own });
    expect(await taken({ GEMINI_API_KEY: own }, own)).toEqual([false, false, false, false]);
    expect(sent.filter((line) => line.includes(own))).toEqual([]);
    // A key of the vendor stays one, also with an address that is no Hub's.
    expect(await taken({ GEMINI_API_KEY: "AIza-real", OPENAI_BASE_URL: "https://api.openai.com/v1" }, "sk-real")).toEqual([true, true, true, true]);
  }, 30_000);

  test("a direct API key of the computer goes first; one the vendor refuses gives way to the Hub", async () => {
    const s = await setup();
    const asked: string[] = [];
    let accepted = "sk-own";
    const router = new LlmRouter({
      secrets: s.t.daemon.secrets, hub: s.t.daemon.hubClient,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input as string, init);
        if (req.url.startsWith(s.hub.ctx.publicUrl)) {
          asked.push("hub");
          return fetch(req);
        }
        const key = req.headers.get("x-api-key") ?? req.headers.get("authorization")!.replace("Bearer ", "");
        asked.push(`${new URL(req.url).host} ${key}`);
        return key === accepted ? fakeVendor(req) : Response.json({ error: { message: "invalid x-api-key" } }, { status: 401 });
      }) as typeof fetch,
    });
    const ask = async (config: Parameters<LlmRouter["complete"]>[0]["config"]) => {
      asked.length = 0;
      await router.complete({ system: "Be brief.", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], config });
      return [...asked];
    };
    const { apiKeyEnvOrRef: _, ...claude } = DEFAULT_FLAGSHIP_MODEL;
    s.t.daemon.secrets.set("openai_api_key", "sk-own");
    s.t.daemon.secrets.set("anthropic_api_key", "sk-revoked");

    // No reference in the config: the key saved under the vendor's name is this computer's own.
    expect(await ask({ provider: "openai", model: "gpt-6.3-astra" })).toEqual(["api.openai.com sk-own"]);
    // Neither does an internal request name one.
    Object.assign((s.t.daemon.runtime as unknown as { deps: { llm: LlmRouter } }).deps, { llm: router });
    s.t.daemon.runtime.setInternalModel({ mode: "cloud", provider: "openai", model: "gpt-6.3-astra", apiKeyEnvOrRef: null, fallback: false });
    asked.length = 0;
    await s.t.daemon.runtime.complete({ purpose: "test", system: "Be brief.", user: "hi" });
    expect(asked).toEqual(["api.openai.com sk-own"]);
    // An address of its own gets no key but the one named for it.
    const internal = { mode: "cloud", provider: "openai", model: "gpt-6.3-astra", baseUrl: "https://typed.example/v1" } as const;
    const complete = (apiKeyEnvOrRef: string | null) => {
      asked.length = 0;
      s.t.daemon.runtime.setInternalModel({ ...internal, apiKeyEnvOrRef, fallback: false });
      return s.t.daemon.runtime.complete({ purpose: "test", system: "Be brief.", user: "hi" });
    };
    await expect(complete(null)).rejects.toThrow("missing credential");
    expect(asked).toEqual([]);
    expect(s.t.daemon.runtime.internalModelStatus().available.cloud).toBe(false);
    s.t.daemon.secrets.set("typed_key", accepted);
    await complete("secret:typed_key");
    expect(asked).toEqual([`typed.example ${accepted}`]);
    for (const config of [claude, { ...claude, apiKeyEnvOrRef: "secret:anthropic_api_key" }]) {
      s.t.daemon.secrets.set("anthropic_api_key", `sk-revoked-${config === claude}`);
      expect(await ask(config)).toEqual([`api.anthropic.com sk-revoked-${config === claude}`, "hub"]);
      // Known by now: not tried again.
      expect(await ask(config)).toEqual(["hub"]);
    }
    accepted = "sk-new";
    s.t.daemon.secrets.set("anthropic_api_key", "sk-new");
    expect(await ask(claude)).toEqual(["api.anthropic.com sk-new"]);

    await s.configure({ agentMode: "hub_first" });
    expect(await ask({ provider: "openai", model: "gpt-6.3-astra" })).toEqual(["hub"]);
    await s.configure({ agentMode: "never" });
    s.t.daemon.secrets.set("anthropic_api_key", "sk-revoked");
    await expect(ask(claude)).rejects.toThrow("invalid x-api-key");
    expect(asked).toEqual(["api.anthropic.com sk-revoked"]);
  }, 30_000);

  test("the computer's own login goes first, unless this computer prefers the Hub or never uses it", async () => {
    const s = await setup({ logins: { claude: "ok", codex: "ok" } });
    for (const cli of ["claude", "codex"] as const) expect((await s.say(s.thread(cli), "hi")).replies).toEqual([`${cli} with its own login`]);
    expect(s.turns("claude")[0]!.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(JSON.stringify(s.seen())).not.toContain("/p/claude");

    const status = await s.configure({ agentMode: "hub_first" });
    expect(status.config.agentMode).toBe("hub_first");
    // Only for this computer: what the other pods get does not carry it.
    expect(JSON.stringify(s.t.daemon.core.settings.get("integration.hub", {}))).not.toContain("agentMode");
    for (const cli of ["claude", "codex"] as const) expect((await s.say(s.thread(cli), "hi")).replies).toEqual(["paid by subscription"]);
    // The Hub cannot help: back to the own login.
    s.hub.store.updateProvider("claude", { enabled: false });
    await s.later();
    expect((await s.say(s.thread("claude"), "hi")).replies).toEqual(["claude with its own login"]);

    await s.configure({ agentMode: "never" });
    expect((await s.say(s.thread("codex"), "hi")).replies).toEqual(["codex with its own login"]);
    expect((await s.say(s.thread("gemini"), "hi")).status).toBe("failed");
  }, 30_000);

  test("a login the vendor refuses: the same turn goes on with the Hub", async () => {
    const s = await setup({ logins: { claude: "expired", codex: "expired", gemini: "expired", agy: "expired" }, probeHarnesses: true });
    const listed = () => s.t.daemon.core.listPods().pods.find((p) => p.id === s.t.daemon.core.podId)!.capabilities.harnesses;
    await until(() => listed().length === 4 && listed().every((h) => h.via === "own"));
    for (const cli of ["claude", "codex", "gemini", "agy"] as const) {
      const id = s.thread(cli);
      expect(await s.say(id, "first")).toEqual({ status: "completed", error: undefined, replies: ["paid by subscription"] });
      expect(s.turns(cli)).toHaveLength(2);
      // Known by now: not tried again.
      expect((await s.say(id, "second")).replies).toEqual(["paid by subscription"]);
      expect(s.turns(cli)).toHaveLength(3);
    }
    // The other pods hear it too.
    await until(() => listed().every((h) => h.via === "hub"));
  }, 30_000);

  test("Gemini: a sign-in question or a login named in its settings does not keep a turn from the Hub", async () => {
    const s = await setup({ logins: { gemini: "asks" } });
    expect(await s.say(s.thread("gemini"), "hi")).toEqual({ status: "completed", error: undefined, replies: ["paid by subscription"] });
    await s.configure({ agentMode: "never" });
    expect((await s.say(s.thread("gemini"), "hi")).error).toContain("Gemini CLI is not signed in on test-pod");
    expect((await s.say(s.thread("gemini"), "hi")).error).toContain("Settings › Company");
    s.login("gemini", "ok");
    expect((await s.say(s.thread("gemini"), "hi")).replies).toEqual(["gemini with its own login"]);
    await s.configure({ agentMode: "hub_first" });
    expect((await s.say(s.thread("gemini"), "hi")).replies).toEqual(["paid by subscription"]);
    expect(JSON.parse(readFileSync(join(s.home, ".gemini", "settings.json"), "utf8")).security.auth.selectedType).toBe("oauth-personal");
  }, 30_000);

  test("internal requests: a login refused only when asked gives way to the Hub", async () => {
    const s = await setup({ logins: { gemini: "expired" } });
    s.t.daemon.runtime.setInternalModel({ mode: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "gemini-acp", fallback: false });
    expect((await s.t.daemon.runtime.complete({ purpose: "test", system: "Be brief.", user: "hi" })).text).toBe("paid by subscription");
  }, 30_000);

  test("without the Hub, a harness whose login is refused is not offered to the other pods", async () => {
    const s = await setup({ logins: { gemini: "expired" }, connect: false, probeHarnesses: true });
    const listed = () => s.t.daemon.core.listPods().pods.find((p) => p.id === s.t.daemon.core.podId)!.capabilities.harnesses;
    await until(() => listed().length === 1);
    expect((await s.say(s.thread("gemini"), "hi")).error).toContain("Gemini CLI is not signed in on test-pod");
    await until(() => listed().length === 0);
  }, 30_000);

  test("a chat that changes logins starts a new session with everything said so far", async () => {
    const s = await setup({ logins: { claude: "ok", codex: "ok" } });
    const ids = { claude: s.thread("claude"), codex: s.thread("codex") };
    for (const cli of ["claude", "codex"] as const) await s.say(ids[cli], "the word is plum");
    await s.configure({ agentMode: "hub_first" });
    for (const cli of ["claude", "codex"] as const) {
      expect((await s.say(ids[cli], "which word?")).replies).toEqual(["paid by subscription"]);
      const last = s.turns(cli).at(-1)!;
      expect(last.stdin).toContain("the word is plum");
      expect(last.stdin).toContain("which word?");
      // Same login again: now it goes on where it was.
      await s.say(ids[cli], "sure?");
      expect(s.turns(cli).at(-1)!.stdin).not.toContain("the word is plum");
    }
    expect(s.turns("claude")[1]!.args).not.toContain("--resume");
    expect(s.turns("claude")[2]!.args).toContain("--resume");
    expect(s.seen("codex").filter((c) => c.what === "thread/resume")).toEqual([]);
  }, 30_000);

  test("history of another account that this one cannot read does not break the chat", async () => {
    const s = await setup({ logins: { claude: "ok", codex: "ok" } });
    for (const cli of ["claude", "codex"] as const) {
      const id = s.thread(cli);
      await s.say(id, "the word is plum");
      // Somebody signed in to another account in a terminal.
      s.login(cli, "moved");
      expect(await s.say(id, "which word?")).toEqual({ status: "completed", error: undefined, replies: [`${cli} with its own login`] });
      expect(s.turns(cli)).toHaveLength(3);
      expect(s.turns(cli)[2]!.stdin).toContain("the word is plum");
    }
  }, 30_000);

  test("why the Hub cannot help is said in the chat", async () => {
    const s = await setup({ accounts: ["claude", "codex"] });
    const fails = async (cli: Cli) => {
      const r = await s.say(s.thread(cli), "hi");
      expect(r.status).toBe("failed");
      return r.error!;
    };
    expect(await fails("gemini")).toBe("Your Hub has no Antigravity for you. Whoever runs the Hub can add it.");
    // Paused and used up after the last answer: the Hub refuses the request itself.
    s.hub.store.updateProvider("claude", { enabled: false });
    expect(await fails("claude")).toBe("Claude is paused on your Hub.");
    s.hub.store.updateUser(s.userId, { limit5hUsd: 0 });
    expect(await fails("codex")).toStartWith("Your 5-hour budget on the Hub is used up ($0.00 of $0.00).");
    await s.later();
    const before = s.turns("codex").length;
    expect(await fails("codex")).toStartWith("Your 5-hour budget on the Hub is used up");
    expect(s.turns("codex")).toHaveLength(before);
    s.hub.store.updateUser(s.userId, { limit5hUsd: null });
    s.hub.store.updateProvider("claude", { enabled: true });
    await s.later();
    await s.hub.close();
    for (const cli of ["claude", "codex"] as const) expect(await fails(cli)).toBe("Your company's server isn't answering right now.");
  }, 30_000);

  test("the pod tells the others which harnesses it can run, and by whose login", async () => {
    const s = await setup({ logins: { claude: "ok" }, accounts: ["codex"], connect: false, probeHarnesses: true });
    const listed = () => s.t.daemon.core.listPods().pods.find((p) => p.id === s.t.daemon.core.podId)!.capabilities.harnesses;
    await until(() => listed().length === 1);
    expect(listed()).toEqual([{ preset: "claude-acp", via: "own" }]);
    await s.configure({ url: s.hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true });
    await until(() => listed().length === 2);
    expect(listed()).toEqual([{ preset: "claude-acp", via: "own" }, { preset: "codex-acp", via: "hub" }]);
    s.hub.store.updateProvider("codex", { enabled: false });
    await s.later();
    await until(() => listed().length === 1);
  }, 30_000);
});

test("a Hub address and key in helmd's environment, from `helm hub setup antigravity`, are no login of this computer", async () => {
  const launch = async (mode: HubAgentMode) => (await new HarnessAccess({
    env: { HOME: "/nowhere", PATH: "", GEMINI_API_KEY: "hk_PERSON", GOOGLE_GEMINI_BASE_URL: "https://hub.test/p/gone" }, clientVersion: "1", logger: silentLogger,
    hub: { agentMode: () => mode, agentProvider: async () => ({ ready: true, url: "https://hub.test/p/team", apiKey: "hk_PERSON" }) },
  }).launch("gemini-acp")).env.GOOGLE_GEMINI_BASE_URL;
  expect(await launch("own_first")).toBe("https://hub.test/p/team");
  expect(await launch("never")).toBe("https://hub.test/p/gone");
});

describe("the CLIs' own settings", () => {
  const PAID = { status: "completed" as const, error: undefined, replies: ["paid by subscription"] };

  test("in a Cloud Pod chats and terminals use the pooled Hub provider, and follow the Hub", async () => {
    const s = await setup({ accounts: [], inPod: true });
    s.provide("claude", "claude");
    s.provide("codex", "codex");
    const allowed = (...allowedProviders: string[]) => s.admin("PATCH", `/api/admin/users/${s.userId}`, { allowedProviders });
    await allowed("claude", "codex");
    await s.later();
    await until(() => s.settings().claude === "claude" && s.settings().codex === "codex");
    expect(await s.typeClaude()).toBe("paid by subscription");
    for (const cli of ["claude", "codex"] as const) expect(await s.say(s.thread(cli), "hi")).toEqual(PAID);

    // Paused: the Hub says why, in the terminal too, while keeping /p/claude configured.
    s.hub.store.updateProvider("claude", { enabled: false });
    await s.later();
    await s.look();
    expect(s.settings().claude).toBe("claude");
    expect(await s.typeClaude()).toContain("paused on your Hub");

    // Re-enabled: answers again.
    s.hub.store.updateProvider("claude", { enabled: true });
    await s.later();
    expect(await s.typeClaude()).toBe("paid by subscription");

    // Revoked: the CLIs are as if there had been no Hub.
    await allowed("nothing");
    await s.later();
    await until(() => !s.settings().claude && !s.settings().codex);
    expect(readFileSync(join(s.home, ".claude/settings.json"), "utf8")).not.toContain(s.key);
  }, 30_000);

  test("somebody's own login in a Cloud Pod is used by chats and terminals, until it is refused or gone", async () => {
    const s = await setup({ accounts: ["claude", "codex"], inPod: true });
    await until(() => s.settings().claude === "claude" && s.settings().codex === "codex");
    for (const cli of ["claude", "codex"] as const) s.login(cli, "ok");
    (s.t.daemon.harnessAccess as unknown as { logins: Map<string, unknown> }).logins.clear();
    // Right away, while the settings still name the Hub.
    for (const cli of ["claude", "codex"] as const) expect((await s.say(s.thread(cli), "hi")).replies).toEqual([`${cli} with its own login`]);
    await s.look();
    await until(() => !s.settings().claude && !s.settings().codex);
    expect(await s.typeClaude()).toBe("claude with its own login");
    expect(JSON.parse(readFileSync(join(s.home, ".claude.json"), "utf8")).hasCompletedOnboarding).toBe(true);

    await s.configure({ agentMode: "hub_first" });
    await until(() => s.settings().claude === "claude");
    await s.configure({ agentMode: "own_first" });
    await until(() => !s.settings().claude);

    // Refused by the vendor: the Hub, and no second try in a terminal, where nobody would see why, until somebody signs in again.
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    const credentials = join(s.home, ".claude/.credentials.json");
    writeFileSync(credentials, "{}");
    utimesSync(credentials, new Date(), new Date(Date.now() - 3_600_000));
    s.login("claude", "expired");
    expect(await s.say(s.thread("claude"), "hi")).toEqual(PAID);
    await until(() => s.settings().claude === "claude");
    (s.t.daemon.harnessAccess as unknown as { refusedUntil: Map<string, number> }).refusedUntil.set("claude-acp", Date.now());
    await s.look();
    expect(s.settings().claude).toBe("claude");
    expect(await s.typeClaude()).toBe("paid by subscription");
    s.login("claude", "ok");
    utimesSync(credentials, new Date(), new Date());
    await s.look();
    expect(s.settings().claude).toBeUndefined();
  }, 30_000);

  test("a pod starts, and sets up the other CLI, when a CLI's settings file is broken", async () => {
    const s = await setup({ accounts: ["claude"], inPod: true });
    await until(() => s.settings().claude === "claude");
    writeFileSync(join(s.home, ".claude/settings.json"), '{ "model": "opus", }');
    s.provide("codex", "codex-seat");
    await s.later();
    await until(() => s.settings().codex === "codex");
    expect(readFileSync(join(s.home, ".claude/settings.json"), "utf8")).toBe('{ "model": "opus", }');
  }, 30_000);

  test("on a computer that `helm hub setup` changed, chats take the right login, and old slugs update to the pool address", async () => {
    const s = await setup({ accounts: ["claude", "codex"], probeHarnesses: true });
    const wrote = (tool: "claude" | "codex" | "antigravity", slug: string, apiKey = s.key) => setupTool(tool, {
      homeDir: s.home, env: { HOME: s.home, SHELL: "/bin/zsh", HELM_DATA_DIR: s.t.daemon.config.dataDir }, hubUrl: s.hub.ctx.publicUrl, slug, apiKey,
    } satisfies ToolSetupInput);
    wrote("claude", "claude-old");
    wrote("codex", "codex-old");
    // Not a login of this computer: the chats take the Hub, and helmd moves old Helm-written slugs to /p/claude & /p/codex.
    for (const cli of ["claude", "codex"] as const) expect(await s.say(s.thread(cli), "hi")).toEqual(PAID);
    await s.look();
    await until(() => s.settings().claude === "claude" && s.settings().codex === "codex");
    expect(await s.typeClaude()).toBe("paid by subscription");

    // Signed in here: chats use that. The terminal stays as the person set it up.
    for (const cli of ["claude", "codex"] as const) s.login(cli, "ok");
    await s.look();
    for (const cli of ["claude", "codex"] as const) expect((await s.say(s.thread(cli), "hi")).replies).toEqual([`${cli} with its own login`]);
    expect(s.settings()).toEqual({ claude: "claude", codex: "codex" });

    // With a key that is not this Helm's it is not Helm's to change. Nor is a CLI that was never set up.
    wrote("claude", "claude-old", "hk_SOMEBODY_ELSE");
    unsetupTool("codex", { homeDir: s.home, env: { HOME: s.home, HELM_DATA_DIR: s.t.daemon.config.dataDir } });
    await s.look();
    expect(s.settings()).toEqual({ claude: "claude-old", codex: undefined });

    // `agy` has its address in the shell profile it was written to, also when helmd knows no shell.
    s.provide("gemini", "agy-seat");
    await s.admin("PATCH", `/api/admin/users/${s.userId}`, { allowedProviders: [] });
    wrote("antigravity", "agy-gone");
    await s.later();
    await until(() => readFileSync(join(s.home, ".zshrc"), "utf8").includes("/p/antigravity\""));
    expect(existsSync(join(s.home, ".bashrc"))).toBe(false);
  }, 30_000);

  test("two accounts in one pool: pausing the active account switches chats, direct API and terminal calls cleanly without waiting for cache expiry", async () => {
    const s = await setup({ accounts: [], inPod: true });
    const clA = s.provide("claude", "claude-a", { remainingPercent: 90 });
    const clB = s.provide("claude", "claude-b", { remainingPercent: 50 });
    const cxA = s.provide("codex", "codex-a", { remainingPercent: 90 });
    const cxB = s.provide("codex", "codex-b", { remainingPercent: 50 });
    await s.later();
    await until(() => s.settings().claude === "claude" && s.settings().codex === "codex");

    const claudeChat = s.thread("claude");
    const codexChat = s.thread("codex");
    expect(await s.say(claudeChat, "first")).toEqual(PAID);
    expect(await s.say(codexChat, "first")).toEqual(PAID);
    expect(s.hub.store.getProviderAccount(clA.id)?.lastUsedAt).toBeTruthy();
    expect(s.hub.store.getProviderAccount(clB.id)?.lastUsedAt).toBeNull();
    expect(s.hub.store.getProviderAccount(cxA.id)?.lastUsedAt).toBeTruthy();
    expect(s.hub.store.getProviderAccount(cxB.id)?.lastUsedAt).toBeNull();

    // Pause seat A in both pools WITHOUT refreshing the daemon's 10-second cache: chats, direct API, and terminal all switch to seat B.
    s.hub.store.updateProviderAccount(clA.id, { disabled: true });
    s.hub.store.updateProviderAccount(cxA.id, { disabled: true });
    expect(await s.say(claudeChat, "second")).toEqual(PAID);
    expect(await s.say(codexChat, "second")).toEqual(PAID);
    expect(s.hub.store.getProviderAccount(clB.id)?.lastUsedAt).toBeTruthy();
    expect(s.hub.store.getProviderAccount(cxB.id)?.lastUsedAt).toBeTruthy();

    const router = new LlmRouter({ secrets: s.t.daemon.secrets, hub: s.t.daemon.hubClient });
    const apiRes = await router.complete({
      system: "Be brief.",
      config: DEFAULT_FLAGSHIP_MODEL,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
    });
    expect(apiRes.content).toEqual([{ type: "text", text: "paid by subscription" }]);
    // Terminal settings stay on the canonical pool addresses `/p/claude` and `/p/codex`.
    expect(s.settings()).toEqual({ claude: "claude", codex: "codex" });
    expect(await s.typeClaude()).toBe("paid by subscription");
  }, 30_000);

  test("Hub settings in ~/.claude/settings.json or ~/.codex/config.toml without cli-tools-state.json are not treated as an own login, and a real vendor key in env survives", async () => {
    const s = await setup({ accounts: ["claude", "codex"], probeHarnesses: true });
    // Write Hub settings directly without any cli-tools-state.json (as after a changed HELM_DATA_DIR or manual edit).
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    writeFileSync(join(s.home, ".claude/settings.json"), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: `${s.hub.ctx.publicUrl}/p/claude-old`, ANTHROPIC_AUTH_TOKEN: s.key, ANTHROPIC_API_KEY: "" },
    }));
    mkdirSync(join(s.home, ".codex"), { recursive: true });
    writeFileSync(join(s.home, ".codex/config.toml"), `model_provider = "helm"\n\n[model_providers.helm]\nbase_url = "${s.hub.ctx.publicUrl}/p/codex-old/v1"\nexperimental_bearer_token = "${s.key}"\n`);
    for (const cli of ["claude", "codex"] as const) expect(await s.say(s.thread(cli), "hi")).toEqual(PAID);

    // Real vendor ANTHROPIC_API_KEY in env is not wiped out by --settings claude.json when own login is chosen.
    const access = new HarnessAccess({
      env: { HOME: s.home, PATH: "", ANTHROPIC_API_KEY: "sk-ant-vendor-real" },
      clientVersion: "1",
      logger: silentLogger,
      hub: { agentMode: () => "own_first", agentProvider: async () => ({ ready: false, message: "none", absent: true }) },
    });
    const own = await access.launch("claude-acp");
    const settingsIdx = own.args.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const override = JSON.parse(readFileSync(own.args[settingsIdx + 1]!, "utf8")) as { env: Record<string, string> };
    expect(override.env).toEqual({ ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "sk-ant-vendor-real" });
    access.stop();
  }, 30_000);

  test("overlapping provider changes serialize checkHarnesses and settle on the latest allowed provider", async () => {
    const s = await setup({ accounts: [], inPod: true });
    s.provide("claude", "claude-seat");
    s.provide("codex", "codex-seat");
    await s.admin("PATCH", `/api/admin/users/${s.userId}`, { allowedProviders: ["claude"] });
    await s.later();
    await until(() => s.settings().claude === "claude" && !s.settings().codex);
    // Fire two overlapping checks while switching allowed providers claude -> codex.
    const first = s.look();
    await s.admin("PATCH", `/api/admin/users/${s.userId}`, { allowedProviders: ["codex"] });
    await s.later();
    const second = s.look();
    await Promise.all([first, second]);
    await until(() => !s.settings().claude && s.settings().codex === "codex");
    expect(s.settings()).toEqual({ claude: undefined, codex: "codex" });
  }, 30_000);
});

describe("Antigravity (agy) via Helm Hub", () => {
  test("own login keeps precedence, hub_first uses Hub, never stays own, and model list + internal completions use Hub", async () => {
    const s = await setup({ logins: { agy: "ok" } });
    expect((await s.say(s.thread("agy"), "hi")).replies).toEqual(["agy with its own login"]);
    expect(s.turns("agy")[0]!.args).not.toContain("--gemini-dir");

    await s.configure({ agentMode: "hub_first" });
    expect((await s.say(s.thread("agy"), "hi")).replies).toEqual(["paid by subscription"]);
    expect(s.turns("agy")[1]!.args).toContain("--gemini-dir");

    await s.configure({ agentMode: "never" });
    expect((await s.say(s.thread("agy"), "hi")).replies).toEqual(["agy with its own login"]);

    // With no own login: model list and internal requests run through the Hub.
    const noOwn = await setup();
    const models = await noOwn.t.rpc("acp.models", { preset: "antigravity-acp", refresh: true });
    expect(models.source).toBe("acp_probe");
    expect(models.models.map((m: { id: string }) => m.id)).toContain("gemini-4-neon-high");
    noOwn.t.daemon.runtime.setInternalModel({ mode: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "antigravity-acp", fallback: false });
    expect((await noOwn.t.daemon.runtime.complete({ purpose: "test", system: "Be brief.", user: "hi" })).text).toBe("paid by subscription");
  }, 30_000);

  test("advertising, wrong/revoked Hub key messages, leaving the company, and Hub allowed AI accounts settings", async () => {
    const s = await setup({ accounts: [], connect: false, probeHarnesses: true });
    const listed = () => s.t.daemon.core.listPods().pods.find((p) => p.id === s.t.daemon.core.podId)!.capabilities.harnesses;
    const hasAgy = (via?: "own" | "hub") => listed().some((h) => h.preset === "antigravity-acp" && (!via || h.via === via));

    // Not signed in and not connected to Hub -> not advertised.
    await until(() => (s.t.daemon as unknown as { harnessesChecked: boolean }).harnessesChecked);
    expect(hasAgy()).toBe(false);

    // Connect with TWO Antigravity accounts inside the ONE Antigravity pool on the Hub.
    const agyA = s.provide("agy", "agy-a", { remainingPercent: 90 });
    const agyB = s.provide("agy", "agy-b", { remainingPercent: 50 });
    s.t.daemon.secrets.set("hub_api_key", s.key);
    await s.configure({ url: s.hub.ctx.publicUrl, apiKeyRef: "secret:hub_api_key", enabled: true });
    await until(() => hasAgy("hub"));

    // First turn picks agy-a (more room); pausing agy-a switches the chat to agy-b without waiting for cache expiry.
    const chat = s.thread("agy");
    expect((await s.say(chat, "first")).replies).toEqual(["paid by subscription"]);
    expect(s.turns("agy").at(-1)!.env.GOOGLE_GEMINI_BASE_URL).toBe(`${s.t.daemon.url}${ANTIGRAVITY_PROXY_PREFIX}`);
    expect(s.turns("agy").at(-1)!.env.GEMINI_API_KEY).not.toBe(s.key);
    expect(s.hub.store.getProviderAccount(agyA.id)?.lastUsedAt).toBeTruthy();
    expect(s.hub.store.getProviderAccount(agyB.id)?.lastUsedAt).toBeNull();

    s.hub.store.updateProviderAccount(agyA.id, { disabled: true });
    expect((await s.say(chat, "second")).replies).toEqual(["paid by subscription"]);
    expect(s.hub.store.getProviderAccount(agyB.id)?.lastUsedAt).toBeTruthy();

    // Exclude Antigravity from allowed providers -> not offered and chat explains why.
    await s.admin("PATCH", `/api/admin/users/${s.userId}`, { allowedProviders: ["only-other"] });
    await s.later();
    await until(() => !hasAgy());
    expect((await s.say(chat, "blocked")).error).toBe("Your Hub has no Antigravity for you. Whoever runs the Hub can add it.");

    // Hub admin "allowed AI accounts" (`accountAccess`): api_key-only refuses subscription-only Antigravity.
    await s.admin("PATCH", `/api/admin/users/${s.userId}`, { allowedProviders: [], accountAccess: "api_key" });
    await s.later();
    await until(() => !hasAgy());
    expect((await s.say(chat, "api-only")).error).toBe("Antigravity on your Hub has no API key for you.");

    await s.admin("PATCH", `/api/admin/users/${s.userId}`, { accountAccess: "subscription" });
    await s.later();
    await until(() => hasAgy("hub"));
    expect((await s.say(chat, "sub-ok")).replies).toEqual(["paid by subscription"]);

    // Wrong Hub key -> clear message in chat and not advertised.
    await s.t.rpc("hub.configure", { config: { url: s.hub.ctx.publicUrl, enabled: true }, apiKey: "hk_wrong_hub_key_9999" });
    await until(() => !hasAgy());
    expect((await s.say(chat, "bad-key")).error).toBe("Your company's server no longer accepts this computer's key. Connect again in Settings › Company.");

    // Restore valid key, then delete the Hub key secret (leaving company / key gone -> not offered).
    await s.t.rpc("hub.configure", { config: { url: s.hub.ctx.publicUrl, enabled: true }, apiKey: s.key });
    await until(() => hasAgy("hub"));
    await s.t.rpc("secrets.delete", { name: "hub_api_key" });
    await until(() => !hasAgy());

    // Restore valid key, then Hub admin offboards user ("Left the company") -> revoked key message and not offered.
    await s.t.rpc("hub.configure", { config: { url: s.hub.ctx.publicUrl, enabled: true }, apiKey: s.key });
    await until(() => hasAgy("hub"));
    await s.admin("POST", `/api/admin/users/${s.userId}/disable`);
    await s.later();
    await until(() => !hasAgy());
    const offboarded = await s.say(chat, "after-offboard");
    expect(offboarded.status).toBe("failed");
    expect(offboarded.error).toMatch(/disabled|no longer accepts|access/i);
  }, 30_000);

  test("hourly Antigravity probe accepts the Hub (including when own probe times out) without re-probing every check", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-agy-hourly-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const [bin, home, dataDir, log, modeFile] = [join(work, "bin"), join(work, "home"), join(work, "data"), join(work, "probes.log"), join(work, "mode")];
    mkdirSync(bin);
    mkdirSync(home);
    mkdirSync(dataDir);
    writeFileSync(join(bin, "agy"), `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "probe\\n");
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode === "timeout") process.exit(2);
for await (const chunk of Bun.stdin.stream()) {
  for (const line of new TextDecoder().decode(chunk).split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    else if (msg.method === "session/new") {
      if (mode === "signed_out") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }));
      else console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));
    }
  }
}
`, { mode: 0o755 });

    const countProbes = () => (existsSync(log) ? (readFileSync(log, "utf8").match(/probe/g) ?? []).length : 0);
    let clock = 1_000_000;
    let hubReady = true;
    const proxy = new AntigravityHubProxy({ baseUrl: () => `http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}` });
    const access = new HarnessAccess({
      env: { PATH: bin, HOME: home },
      dataDir,
      clientVersion: "test",
      logger: silentLogger,
      now: () => clock,
      antigravityProxy: proxy,
      hub: {
        agentMode: () => "own_first",
        agentProvider: async (type) => type === "antigravity"
          ? hubReady ? { ready: true, url: "https://hub.test/p/agy", apiKey: "hk_test" } : { ready: false, message: "paused" }
          : { ready: false, message: "none", absent: true },
      },
    });
    cleanups.push(() => access.stop());
    const agyEntry = async () => (await access.refresh()).find((h) => h.preset === "antigravity-acp");

    // 1. Even if startup probe times out (cannot say), Hub-backed Antigravity is accepted, and refresh leaves zero dangling proxy tokens.
    writeFileSync(modeFile, "timeout");
    expect(await agyEntry()).toEqual({ preset: "antigravity-acp", via: "hub" });
    expect(proxy.activeCount()).toBe(0);
    expect(countProbes()).toBe(1);

    // 2. Repeated checks within the hour do not spawn `agy acp` again.
    clock += 30 * 60_000;
    expect(await agyEntry()).toEqual({ preset: "antigravity-acp", via: "hub" });
    expect(countProbes()).toBe(1);

    // 3. Past the hour, probe runs once, sees signed_out, and still advertises via Hub.
    clock += 35 * 60_000;
    writeFileSync(modeFile, "signed_out");
    expect(await agyEntry()).toEqual({ preset: "antigravity-acp", via: "hub" });
    expect(countProbes()).toBe(2);

    // 4. Hub pauses -> no longer offered, still without re-probing `agy acp`.
    hubReady = false;
    expect(await agyEntry()).toBeUndefined();
    expect(countProbes()).toBe(2);

    // 5. Hub back -> offered again immediately without re-probing.
    hubReady = true;
    expect(await agyEntry()).toEqual({ preset: "antigravity-acp", via: "hub" });
    expect(countProbes()).toBe(2);

    // 6. Own sign-in file changes -> immediate re-probe finds own login and switches back to `via: "own"`.
    writeFileSync(modeFile, "ok");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), '{"signedIn":true}');
    expect(await agyEntry()).toEqual({ preset: "antigravity-acp", via: "own" });
    expect(countProbes()).toBe(3);
  }, 20_000);

  test("`helm hub setup antigravity` in env + settings.json is not treated as an own login", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-agy-setup-own-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const [bin, home, dataDir] = [join(work, "bin"), join(work, "home"), join(work, "data")];
    mkdirSync(bin);
    mkdirSync(home);
    mkdirSync(dataDir);
    installFakeCli(bin, "agy");
    setupTool("antigravity", { homeDir: home, env: { HOME: home, SHELL: "/bin/zsh", HELM_DATA_DIR: dataDir }, hubUrl: "https://hub.test", slug: "gone", apiKey: "hk_PERSON" });

    const proxy = new AntigravityHubProxy({ baseUrl: () => `http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}` });
    const launchFor = async (mode: HubAgentMode) => {
      const access = new HarnessAccess({
        env: { PATH: bin, HOME: home, GEMINI_API_KEY: "hk_PERSON", GOOGLE_GEMINI_BASE_URL: "https://hub.test/p/gone" },
        dataDir,
        clientVersion: "1",
        logger: silentLogger,
        antigravityProxy: proxy,
        hub: { agentMode: () => mode, agentProvider: async () => ({ ready: true, url: "https://hub.test/p/team", apiKey: "hk_PERSON" }) },
      });
      cleanups.push(() => access.stop());
      return access.launch("antigravity-acp");
    };
    const viaHub = await launchFor("own_first");
    expect(viaHub.via).toBe("hub");
    expect(viaHub.login).toBe("hub:https://hub.test/p/team");
    expect(viaHub.env.GOOGLE_GEMINI_BASE_URL).toBe(`http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}`);
    expect(viaHub.env.GEMINI_API_KEY).toBeTruthy();
    expect(viaHub.env.GEMINI_API_KEY).not.toBe("hk_PERSON");
    expect(viaHub.args).toEqual(["--gemini-dir", join(dataDir, "antigravity-hub")]);
    viaHub.release?.();
    expect(proxy.activeCount()).toBe(0);

    const never = await launchFor("never");
    expect(never.via).toBe("own");
    expect(never.env.GOOGLE_GEMINI_BASE_URL).toBe("https://hub.test/p/gone");
  }, 20_000);

  test("scrubs raw, URL-encoded, and base64/Basic-auth Hub keys from child env for agy, claude, codex, and gemini (F10)", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-f10-scrub-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const dataDir = join(work, "data");
    mkdirSync(dataDir);

    const hubKey = "hk_live_secret/with+chars=123456";
    const pctKey = encodeURIComponent(hubKey);
    const doublePctKey = encodeURIComponent(pctKey);
    const b64Key = Buffer.from(hubKey, "utf8").toString("base64");
    const b64UrlKey = Buffer.from(hubKey, "utf8").toString("base64url");
    const basicAuth = Buffer.from(`user:${hubKey}`, "utf8").toString("base64"); // 5-byte prefix shifts mod-3 alignment
    const basicAuth2 = Buffer.from(`u:${hubKey}`, "utf8").toString("base64"); // 2-byte prefix shifts mod-3 alignment
    const nodeDataUri = Buffer.from(`console.log("${hubKey}")`, "utf8").toString("base64");

    const poisonedEnv: Record<string, string> = {
      HOME: work,
      PATH: "/usr/bin:/bin",
      SAFE_KEEP: "ordinary-value-123",
      NODE_OPTIONS_SAFE: "--max-old-space-size=4096",
      HTTPS_PROXY: `http://user:${hubKey}@corp-proxy.local:8080`,
      HTTP_PROXY: `http://user:${pctKey}@corp-proxy.local:8080/100%`,
      ALL_PROXY: `http://user:${doublePctKey}@corp-proxy.local:8080`,
      ANTHROPIC_CUSTOM_HEADERS: `Authorization: Basic ${basicAuth}`,
      OPENAI_CUSTOM_HEADERS: `Authorization: Basic ${basicAuth2}`,
      GEMINI_CUSTOM_HEADERS: `X-Tok: ${b64UrlKey}`,
      EXTRA_B64: b64Key,
      EXTRA_URL_B64: `Basic%20${encodeURIComponent(basicAuth)}`,
      EXTRA_URL_PATH_B64: `https://proxy.local/path/${basicAuth}`,
      NODE_OPTIONS: `--require=data:text/javascript;base64,${nodeDataUri}`,
    };

    const proxy = new AntigravityHubProxy({ baseUrl: () => `http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}` });
    cleanups.push(() => proxy.revokeAll());

    const access = new HarnessAccess({
      env: poisonedEnv,
      dataDir,
      clientVersion: "test",
      logger: silentLogger,
      antigravityProxy: proxy,
      hub: {
        agentMode: () => "hub_first",
        agentProvider: async (type) => ({ ready: true, url: `https://hub.test/p/${type}`, apiKey: hubKey }),
      },
    });
    cleanups.push(() => access.stop());

    const poisonedNames = [
      "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "ANTHROPIC_CUSTOM_HEADERS", "OPENAI_CUSTOM_HEADERS",
      "GEMINI_CUSTOM_HEADERS", "EXTRA_B64", "EXTRA_URL_B64", "EXTRA_URL_PATH_B64", "NODE_OPTIONS",
    ];

    const cases: Array<[Exclude<AcpPreset, "custom" | "opencode">, string | undefined]> = [
      ["antigravity-acp", undefined],
      ["claude-acp", "ANTHROPIC_AUTH_TOKEN"],
      ["codex-acp", "HELM_CODEX_HUB_TOKEN"],
      ["gemini-acp", "GEMINI_API_KEY"],
    ];

    for (const [preset, expectedKeep] of cases) {
      const launch = await access.launch(preset);
      cleanups.push(() => launch.release?.());
      for (const bad of poisonedNames) {
        expect(launch.env[bad], `${preset} must drop ${bad}`).toBeUndefined();
      }
      expect(launch.env.SAFE_KEEP).toBe("ordinary-value-123");
      expect(launch.env.NODE_OPTIONS_SAFE).toBe("--max-old-space-size=4096");
      const varsWithKey = Object.entries(launch.env)
        .filter(([, v]) => typeof v === "string" && (v.includes(hubKey) || v.includes(b64Key) || v.includes(basicAuth)))
        .map(([k]) => k);
      expect(varsWithKey, `${preset} key-bearing env vars`).toEqual(expectedKeep ? [expectedKeep] : []);
    }
  });
});

describe("provider pools: x-helm-chat, busy time, and one-time CLI config address update", () => {
  test("every harness and direct API sends x-helm-chat to the connected Hub only, preserving user custom headers and separating threads", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-chat-header-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const [bin, home, log] = [join(work, "bin"), join(work, "home"), join(work, "cli.log")];
    mkdirSync(bin);
    mkdirSync(home);
    for (const cli of Object.keys(PRESET)) installFakeCli(bin, cli);

    const hubSeen: Array<{ path: string; chat: string | null; extraAnthropic: string | null; extraGemini: string | null }> = [];
    const fakeHub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/me") {
          return Response.json({
            hubId: "hub_pool", userId: "usr_1", email: "ana@example.com", name: "Ana", role: "member",
            gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: [],
          });
        }
        if (url.pathname === "/api/providers") {
          const meta = { accountCount: 1, activeAccountCount: 1, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" };
          return Response.json({
            items: [
              { id: "p_c", slug: "claude", name: "Claude", type: "claude", enabled: true, protocol: "anthropic", endpointUrl: `${url.origin}/p/claude`, ...meta, access: { state: "ready", message: "", resetAt: null } },
              { id: "p_x", slug: "codex", name: "Codex", type: "codex", enabled: true, protocol: "openai-responses", endpointUrl: `${url.origin}/p/codex`, ...meta, access: { state: "ready", message: "", resetAt: null } },
              { id: "p_a", slug: "antigravity", name: "Antigravity", type: "antigravity", enabled: true, protocol: "gemini", endpointUrl: `${url.origin}/p/antigravity`, ...meta, access: { state: "ready", message: "", resetAt: null } },
            ],
            vendors: [],
          });
        }
        if (url.pathname.startsWith("/p/")) {
          hubSeen.push({
            path: url.pathname,
            chat: req.headers.get("x-helm-chat"),
            extraAnthropic: req.headers.get("x-user-anthropic"),
            extraGemini: req.headers.get("x-user-gemini"),
          });
          if (url.pathname.includes(":streamGenerateContent")) {
            const payload = { candidates: [{ content: { role: "model", parts: [{ text: "paid by subscription" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } };
            return new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } });
          }
          return fakeVendor(req);
        }
        return Response.json({});
      },
    });
    cleanups.push(() => fakeHub.stop(true));
    const hubUrl = `http://127.0.0.1:${fakeHub.port}`;

    const t = await startDaemon({
      env: {
        PATH: bin,
        HOME: home,
        FAKE_CLI_LOG: log,
        HUB_KEY: "hk_pool_test_key",
        ANTHROPIC_CUSTOM_HEADERS: "X-User-Anthropic: keep-me\nx-helm-chat: stale-old-chat",
        GEMINI_CLI_CUSTOM_HEADERS: "X-User-Gemini: keep-gem, x-helm-chat: stale-old-gem",
      },
      llmProviders: { anthropic: new AnthropicProvider() },
      internalModel: "real",
    });
    cleanups.push(() => t.stop());
    expect((await t.rpc("hub.configure", { config: { url: hubUrl, apiKeyRef: "env:HUB_KEY", enabled: true, agentMode: "hub_first" } })).connected).toBe(true);

    const helm = t.daemon.core.getRole(t.daemon.core.getDefaultRoleId()!)!;
    const runOn = async (threadId: string, modelConfig: ModelConfig) => {
      t.daemon.core.upsertRole({ id: helm.id, role: { ...helm, modelConfig } });
      const { runId } = await t.rpc("threads.send", { threadId, content: "hello" });
      const run = await t.daemon.runtime.waitForRun(runId);
      expect(run.status).toBe("completed");
    };

    // 1. Main chat on Claude Code: sends x-helm-chat=<threadId>, keeps X-User-Anthropic, replaces stale x-helm-chat.
    const mainThread = t.daemon.core.ensureRoleMainThread(helm.id).id;
    await runOn(mainThread, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp", acpCwd: work });
    expect(hubSeen.at(-1)).toEqual({ path: "/p/claude/v1/messages", chat: mainThread, extraAnthropic: "keep-me", extraGemini: null });

    // 2. Side chat + Board task on shared Codex app-server: ONE process, distinct x-helm-chat per thread, never in env.
    const sideThread = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", title: "Side" }).id;
    const task = t.daemon.core.createTask({ title: "Board item" });
    const taskThread = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", taskId: task.id, title: "Task chat" }).id;
    await runOn(sideThread, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "codex-acp", acpCwd: work });
    await runOn(taskThread, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "codex-acp", acpCwd: work });
    expect(hubSeen.slice(-2)).toEqual([
      { path: "/p/codex/v1/responses", chat: sideThread, extraAnthropic: null, extraGemini: null },
      { path: "/p/codex/v1/responses", chat: taskThread, extraAnthropic: null, extraGemini: null },
    ]);
    const codexLogs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Seen).filter((s) => s.cli === "codex" && s.what === "thread/start");
    expect(codexLogs).toHaveLength(2);
    expect(codexLogs[0]!.params.config["model_providers.helm_hub.http_headers.x-helm-chat"]).toBe(sideThread);
    expect(codexLogs[1]!.params.config["model_providers.helm_hub.http_headers.x-helm-chat"]).toBe(taskThread);
    expect(JSON.stringify(codexLogs[0]!.env)).not.toContain(sideThread);

    // 3. Gemini CLI: sends x-helm-chat=<threadId>, keeps X-User-Gemini, redacts GEMINI_CLI_CUSTOM_HEADERS from shell commands.
    const gemThread = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", title: "Automation run" }).id;
    await runOn(gemThread, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "gemini-acp", acpCwd: work });
    expect(hubSeen.at(-1)).toEqual({ path: "/p/antigravity/v1beta/models/gemini-4-neon:generateContent", chat: gemThread, extraAnthropic: null, extraGemini: "keep-gem" });

    // 4. Antigravity (agy): two threads get separate grants with distinct x-helm-chat added by loopback proxy (never in agy env).
    const agy1 = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", title: "Agy 1" }).id;
    const agy2 = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", title: "Agy 2" }).id;
    await runOn(agy1, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "antigravity-acp", acpCwd: work });
    await runOn(agy2, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "antigravity-acp", acpCwd: work });
    expect(hubSeen.slice(-2)).toEqual([
      { path: "/p/antigravity/v1beta/models/gemini-4-neon:generateContent", chat: agy1, extraAnthropic: null, extraGemini: null },
      { path: "/p/antigravity/v1beta/models/gemini-4-neon:generateContent", chat: agy2, extraAnthropic: null, extraGemini: null },
    ]);
    const agyTurns = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Seen).filter((s) => s.cli === "agy" && s.what === "turn");
    expect(agyTurns).toHaveLength(2);
    expect(JSON.stringify(agyTurns[0]!.env)).not.toContain(agy1);
    expect(JSON.stringify(agyTurns[0]!.env)).not.toContain("hk_pool_test_key");

    // 5. Direct API (Anthropic, OpenAI, Gemini) via AgentRuntime sends x-helm-chat=<threadId> to connected Hub.
    for (const [provider, model, expectedPath] of [
      ["anthropic", "claude-sonnet-5-5", "/p/claude/v1/messages"],
      ["openai", "gpt-6.3-astra", "/p/codex/v1/responses"],
      ["gemini", "gemini-4-neon", "/p/antigravity/v1beta/models/gemini-4-neon:streamGenerateContent"],
    ] as const) {
      const directThread = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", title: provider }).id;
      await runOn(directThread, { provider, model });
      expect(hubSeen.at(-1)?.path).toBe(expectedPath);
      expect(hubSeen.at(-1)?.chat).toBe(directThread);
    }

    // 6. Non-Hub endpoints (own vendor key or custom baseUrl) NEVER receive x-helm-chat.
    const nonHubSeen: Array<{ url: string; chat: string | null }> = [];
    const nonHubRouter = new LlmRouter({
      secrets: new SecretStore(undefined, { OPENAI_API_KEY: "sk-own-vendor", CUSTOM_KEY: "sk-custom" }),
      hub: t.daemon.hubClient,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        nonHubSeen.push({ url: req.url, chat: req.headers.get("x-helm-chat") });
        return fakeVendor(req);
      }) as typeof fetch,
    });
    await t.rpc("hub.configure", { config: { agentMode: "own_first" } });
    await nonHubRouter.complete({
      config: { provider: "openai", model: "gpt-6.3-astra" },
      system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], chatId: "thr_never_to_vendor",
    });
    await nonHubRouter.complete({
      config: { provider: "openai", model: "gpt-6.3-astra", baseUrl: "https://other-hub.example/p/codex/v1", apiKeyEnvOrRef: "env:CUSTOM_KEY" },
      system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], chatId: "thr_never_to_other_hub",
    });
    expect(nonHubSeen).toEqual([
      { url: "https://api.openai.com/v1/responses", chat: null },
      { url: "https://other-hub.example/p/codex/v1/responses", chat: null },
    ]);

    // 7. Header merge helpers keep user headers cleanly.
    expect(withAnthropicCustomHeader("X-One: 1\nX-Helm-Chat: old\nX-Two: 2", "x-helm-chat", "thr_new")).toBe("X-One: 1\nX-Two: 2\nx-helm-chat: thr_new");
    expect(withGeminiCustomHeader("X-One: a, b, X-Helm-Chat: old, X-Two: 2", "x-helm-chat", "thr_new")).toBe("X-One: a, b, X-Two: 2, x-helm-chat: thr_new");
  }, 30_000);

  test("Hub busy message shows in the chat with the reset time (whole provider and per-model-group 429)", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    let busyMode: "all" | "group" = "all";
    const fakeHub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/me") {
          return Response.json({
            hubId: "hub_busy", userId: "usr_1", email: "ana@example.com", name: "Ana", role: "member",
            gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: [],
          });
        }
        if (url.pathname === "/api/providers") {
          return Response.json({
            items: [
              {
                id: "p_a", slug: "antigravity", name: "Antigravity", type: "antigravity", enabled: true, protocol: "gemini",
                endpointUrl: `${url.origin}/p/antigravity`,
                accountCount: 1, activeAccountCount: 1, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
                access: busyMode === "all"
                  ? { state: "busy", message: "Every Antigravity account on your Hub has reached its limit.", resetAt }
                  : { state: "ready", message: "", resetAt: null },
              },
            ],
            vendors: [],
          });
        }
        if (url.pathname.startsWith("/p/antigravity")) {
          return Response.json(
            { type: "error", error: { type: "hub_busy", message: "Every Antigravity account on your Hub has reached its limit.", resetAt } },
            { status: 429, headers: { "retry-after": "7200" } },
          );
        }
        return Response.json({});
      },
    });
    cleanups.push(() => fakeHub.stop(true));
    const hubUrl = `http://127.0.0.1:${fakeHub.port}`;
    const t = await startDaemon({ env: { PATH: "", HUB_KEY: "hk_busy_test" }, llmProviders: {}, internalModel: "real" });
    cleanups.push(() => t.stop());
    expect((await t.rpc("hub.configure", { config: { url: hubUrl, apiKeyRef: "env:HUB_KEY", enabled: true, agentMode: "hub_first" } })).connected).toBe(true);

    const helm = t.daemon.core.getRole(t.daemon.core.getDefaultRoleId()!)!;
    t.daemon.core.upsertRole({ id: helm.id, role: { ...helm, modelConfig: { provider: "gemini", model: "gemini-4-neon" } } });
    const ask = async () => {
      const { id } = t.daemon.core.createThread({ roleId: helm.id, kind: "side_chat", title: "busy" });
      const { runId } = await t.rpc("threads.send", { threadId: id, content: "hi" });
      return t.daemon.runtime.waitForRun(runId);
    };

    // Whole provider resting: /api/providers busy message + time.
    const r1 = await ask();
    expect(r1.status).toBe("failed");
    expect(r1.error).toMatch(/Every Antigravity account on your Hub has reached its limit\. Try again after .*\d{2}:\d{2}\./);

    // Only one model group resting: /api/providers still reports ready, 429 body still shows message + time.
    busyMode = "group";
    await t.daemon.hubClient.refreshLlm(0);
    const r2 = await ask();
    expect(r2.status).toBe("failed");
    expect(r2.error).toMatch(/Every Antigravity account on your Hub has reached its limit\. Try again after .*\d{2}:\d{2}\./);
  }, 20_000);

  test("helmd auto-corrects old /p/<old-slug> URLs in Helm-written CLI configs once, preserving formatting/comments/permissions and leaving non-Helm files alone", async () => {
    const home = mkdtempSync(join(tmpdir(), "helm-tool-migrate-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const dataDir = join(home, ".helm");
    const hubUrl = "https://hub.example.test";
    const apiKey = "hk_migrate_key_12345";
    const realZshrc = join(home, "dotfiles", "zshrc");
    mkdirSync(join(home, "dotfiles"), { recursive: true });
    writeFileSync(realZshrc, '# My zsh config\nexport EDITOR="nvim"\n', { mode: 0o640 });
    symlinkSync(realZshrc, join(home, ".zshrc"));

    // Pre-existing user configs with custom comments, formatting, and permissions.
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), '# Top comment\nmodel = "gpt-5.3"\n# Keep this comment\nmodel_provider = "openai"\n', { mode: 0o600 });
    const env = { HOME: home, SHELL: "/bin/zsh", HELM_DATA_DIR: dataDir };

    // Simulate previous `helm hub setup` with old slugs.
    setupTool("claude", { homeDir: home, env, hubUrl, slug: "claude-old", apiKey });
    setupTool("codex", { homeDir: home, env, hubUrl, slug: "codex-old", apiKey });
    setupTool("antigravity", { homeDir: home, env, hubUrl, slug: "agy-old", apiKey });

    // Customize Claude JSON formatting (4-space indent + extra key) to prove ONLY the URL value changes.
    const claudeFile = join(home, ".claude", "settings.json");
    const customClaude = [
      "{",
      '    "theme": "dark",',
      '    "env": {',
      `        "ANTHROPIC_BASE_URL": "${hubUrl}/p/claude-old",`,
      `        "ANTHROPIC_AUTH_TOKEN": "${apiKey}",`,
      '        "ANTHROPIC_API_KEY": ""',
      "    }",
      "}",
      "",
    ].join("\n");
    writeFileSync(claudeFile, customClaude, { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(claudeFile, 0o600);

    const changed: Array<[string, string | null]> = [];
    const failed: Array<[string, string]> = [];
    const runKeep = () =>
      keepToolsOnHub({
        env,
        hub: {
          agentMode: () => "own_first",
          agentProvider: async (type) => ({ ready: true, url: `${hubUrl}/p/${type}`, apiKey }),
        },
        access: { forTerminal: async () => "own" },
        changed: (tool, url) => changed.push([tool, url]),
        failed: (tool, err) => failed.push([tool, err.message]),
      });

    await runKeep();
    expect(failed).toEqual([]);
    expect(changed.sort()).toEqual([
      ["antigravity", `${hubUrl}/p/antigravity`],
      ["claude", `${hubUrl}/p/claude`],
      ["codex", `${hubUrl}/p/codex`],
    ]);

    // Claude: ONLY the URL changed; 4-space indentation, key order, and 0600 permissions preserved!
    expect(readFileSync(claudeFile, "utf8")).toBe(customClaude.replace("/p/claude-old", "/p/claude"));
    if (process.platform !== "win32") expect(statSync(claudeFile).mode & 0o777).toBe(0o600);
    // No extra backup file containing the Hub key was created beside settings.json or config.toml!
    expect(readdirSync(join(home, ".claude")).filter((f) => f !== "settings.json")).toEqual([]);
    expect(readdirSync(join(home, ".codex")).filter((f) => f !== "config.toml")).toEqual([]);

    // Codex: comments and top-level keys preserved, ONLY base_url updated.
    const codexText = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexText).toContain("# Top comment");
    expect(codexText).toContain("# Keep this comment");
    expect(codexText).toContain(`base_url = "${hubUrl}/p/codex/v1"`);
    expect(codexText).not.toContain("/p/codex-old");

    // Antigravity: symlinked zshrc updated through symlink, comments preserved, and key-bearing file tightened to 0600.
    const zshText = readFileSync(realZshrc, "utf8");
    expect(zshText).toContain("# My zsh config");
    expect(zshText).toContain(`export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/antigravity"`);
    expect(zshText).not.toContain("/p/agy-old");
    if (process.platform !== "win32") expect(statSync(realZshrc).mode & 0o777).toBe(0o600);

    // Running again is a no-op (corrected once).
    changed.length = 0;
    await runKeep();
    expect(changed).toEqual([]);

    // `helm hub unsetup` still restores pre-Helm settings from cli-tools-state.json.
    unsetupTool("codex", { homeDir: home, env });
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain('model_provider = "openai"');

    // Hand-written (non-Helm) files and files for ANOTHER Hub are left untouched!
    const manualHome = mkdtempSync(join(tmpdir(), "helm-tool-manual-"));
    cleanups.push(() => rmSync(manualHome, { recursive: true, force: true }));
    mkdirSync(join(manualHome, ".claude"), { recursive: true });
    const manualClaude = JSON.stringify({ env: { ANTHROPIC_BASE_URL: `${hubUrl}/p/claude-old`, ANTHROPIC_AUTH_TOKEN: apiKey } }, null, 2);
    writeFileSync(join(manualHome, ".claude", "settings.json"), manualClaude);
    const manualEnv = { HOME: manualHome, SHELL: "/bin/zsh", HELM_DATA_DIR: join(manualHome, ".helm") };
    const manualChanged: unknown[] = [];
    await keepToolsOnHub({
      env: manualEnv,
      hub: { agentMode: () => "own_first", agentProvider: async (type) => ({ ready: true, url: `${hubUrl}/p/${type}`, apiKey }) },
      access: { forTerminal: async () => "own" },
      changed: (tool, url) => manualChanged.push([tool, url]),
      failed: () => {},
    });
    expect(manualChanged).toEqual([]);
    expect(readFileSync(join(manualHome, ".claude", "settings.json"), "utf8")).toBe(manualClaude);

    // File written by Helm for a DIFFERENT Hub is also left untouched!
    setupTool("claude", { homeDir: manualHome, env: manualEnv, hubUrl: "https://other.example.test", slug: "claude-other", apiKey });
    const otherBefore = readFileSync(join(manualHome, ".claude", "settings.json"), "utf8");
    await keepToolsOnHub({
      env: manualEnv,
      hub: { agentMode: () => "own_first", agentProvider: async (type) => ({ ready: true, url: `${hubUrl}/p/${type}`, apiKey }) },
      access: { forTerminal: async () => "own" },
      changed: (tool, url) => manualChanged.push([tool, url]),
      failed: () => {},
    });
    expect(manualChanged).toEqual([]);
    expect(readFileSync(join(manualHome, ".claude", "settings.json"), "utf8")).toBe(otherBefore);
  });

  test("end-to-end handover: real Hub + two helmd computers + made-up CLIs keep a chat on its account across computers", async () => {
    const work = mkdtempSync(join(tmpdir(), "helm-pool-handover-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const [bin, home1, home2, log1, log2] = [
      join(work, "bin"),
      join(work, "home1"),
      join(work, "home2"),
      join(work, "cli1.log"),
      join(work, "cli2.log"),
    ];
    for (const d of [bin, home1, home2]) mkdirSync(d);
    for (const cli of ["claude", "agy"] as const) installFakeCli(bin, cli);

    const vendorCalls: Array<{ host: string; auth: string; leakedChatHeader: string | null }> = [];
    const hub = createHubServer({
      dataDir: join(work, "hub"),
      env: {},
      log: () => {},
      fetch: async (req) => {
        vendorCalls.push({
          host: new URL(req.url).host,
          auth: req.headers.get("authorization") ?? "",
          leakedChatHeader: req.headers.get("x-helm-chat"),
        });
        return fakeVendor(req);
      },
    });
    hub.listen(0);
    cleanups.push(() => hub.close());

    const key = await makeMember(hub, { email: "ana@example.com", name: "Ana" });
    const now = new Date().toISOString();

    const clPool = hub.store.ensurePooledProvider("claude").provider;
    const clA = hub.store.createProviderAccount({
      providerId: clPool.id,
      label: "Claude Seat A",
      email: "seat-a@example.com",
      accountId: "cl_a",
      accessToken: "oauth_cl_a",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 90, usedPercent: 10 }] },
      quotaUpdatedAt: now,
    });
    const clB = hub.store.createProviderAccount({
      providerId: clPool.id,
      label: "Claude Seat B",
      email: "seat-b@example.com",
      accountId: "cl_b",
      accessToken: "oauth_cl_b",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 50, usedPercent: 50 }] },
      quotaUpdatedAt: now,
    });

    const agyPool = hub.store.ensurePooledProvider("antigravity").provider;
    const agyA = hub.store.createProviderAccount({
      providerId: agyPool.id,
      label: "Agy Seat A",
      email: "agy-a@example.com",
      accountId: "agy_a",
      projectId: "proj_a",
      accessToken: "oauth_agy_a",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "gemini-4-neon", remainingPercent: 90, usedPercent: 10 }] },
      quotaUpdatedAt: now,
    });
    const agyB = hub.store.createProviderAccount({
      providerId: agyPool.id,
      label: "Agy Seat B",
      email: "agy-b@example.com",
      accountId: "agy_b",
      projectId: "proj_b",
      accessToken: "oauth_agy_b",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "gemini-4-neon", remainingPercent: 50, usedPercent: 50 }] },
      quotaUpdatedAt: now,
    });

    const startComputer = async (home: string, logFile: string) => {
      const t = await startDaemon({
        env: { PATH: bin, HOME: home, FAKE_CLI_LOG: logFile, HUB_KEY: key },
        probeHarnesses: false,
      });
      cleanups.push(() => t.stop());
      expect((await t.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true, agentMode: "hub_first" } })).connected).toBe(true);
      const send = async (threadId: string, cli: "claude" | "agy", content: string) => {
        const roleId = t.daemon.core.getThread(threadId)?.roleId ?? t.daemon.core.getDefaultRoleId()!;
        const role = t.daemon.core.getRole(roleId)!;
        t.daemon.core.upsertRole({
          id: role.id,
          role: { ...role, modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: PRESET[cli], acpCwd: work } },
        });
        const { runId } = await t.rpc("threads.send", { threadId, content });
        const run = await t.daemon.runtime.waitForRun(runId);
        expect(run.status).toBe("completed");
      };
      return { t, send };
    };

    const computer1 = await startComputer(home1, log1);
    const computer2 = await startComputer(home2, log2);

    // 1. Computer 1 starts a Claude chat and an Antigravity chat -> Hub picks Seat A (90% > 50%) for both.
    const clThread = computer1.t.daemon.core.createThread({ roleId: computer1.t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title: "Claude handover" }).id;
    const agyThread = computer1.t.daemon.core.createThread({ roleId: computer1.t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title: "Agy handover" }).id;
    await computer1.send(clThread, "claude", "turn 1 on computer 1");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_cl_a");
    await computer1.send(agyThread, "agy", "turn 1 on computer 1");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_agy_a");

    // 2. Flip quotas so Seat B has 99% room and Seat A only 15% room — any NEW chat would pick Seat B!
    const now2 = new Date().toISOString();
    hub.store.updateProviderAccountQuota(clA.id, { fetchedAt: now2, source: "poll", windows: [{ name: "5h", remainingPercent: 15, usedPercent: 85 }] }, now2);
    hub.store.updateProviderAccountQuota(clB.id, { fetchedAt: now2, source: "poll", windows: [{ name: "5h", remainingPercent: 99, usedPercent: 1 }] }, now2);
    hub.store.updateProviderAccountQuota(agyA.id, { fetchedAt: now2, source: "poll", windows: [{ name: "gemini-4-neon", remainingPercent: 15, usedPercent: 85 }] }, now2);
    hub.store.updateProviderAccountQuota(agyB.id, { fetchedAt: now2, source: "poll", windows: [{ name: "gemini-4-neon", remainingPercent: 99, usedPercent: 1 }] }, now2);

    // 3. Computer 2 syncs the threads from Computer 1 and takes over BOTH chats -> Hub keeps BOTH on Seat A!
    computer2.t.daemon.core.pullFrom(computer1.t.daemon.core);
    await computer2.send(clThread, "claude", "turn 2 taken over by computer 2");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_cl_a");
    await computer2.send(agyThread, "agy", "turn 2 taken over by computer 2");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_agy_a");

    // 4. A brand-new chat started on Computer 2 goes to Seat B (99% > 15%).
    const freshClThread = computer2.t.daemon.core.createThread({ roleId: computer2.t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title: "Fresh chat" }).id;
    await computer2.send(freshClThread, "claude", "new chat on computer 2");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_cl_b");

    // 5. Pause Seat A -> Turn 3 on Computer 2 moves clThread to Seat B; re-enabling Seat A does NOT jump it back on Computer 1!
    hub.store.updateProviderAccount(clA.id, { disabled: true });
    await computer2.send(clThread, "claude", "turn 3 after seat A paused");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_cl_b");

    hub.store.updateProviderAccount(clA.id, { disabled: false });
    hub.store.updateProviderAccountQuota(clA.id, { fetchedAt: now2, source: "poll", windows: [{ name: "5h", remainingPercent: 99, usedPercent: 1 }] }, now2);
    hub.store.updateProviderAccountQuota(clB.id, { fetchedAt: now2, source: "poll", windows: [{ name: "5h", remainingPercent: 20, usedPercent: 80 }] }, now2);
    await computer1.send(clThread, "claude", "turn 4 back on computer 1");
    expect(vendorCalls.at(-1)?.auth).toBe("Bearer oauth_cl_b");

    // 6. x-helm-chat never leaked to any upstream vendor!
    expect(vendorCalls.every((c) => c.leakedChatHeader === null)).toBe(true);
  }, 30_000);
});
