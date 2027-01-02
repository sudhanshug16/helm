import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessAccess } from "../acp/access";
import { findExecutable } from "../acp/presets";
import { keepToolsOnHub, replaceToolProviderUrl, setupTool } from "../hub/tool-config";
import { LlmRouter } from "../llm/router";
import { emptyUsage, type LlmProvider, type LlmRequest, type LlmResponse, type ProviderContext } from "../llm/types";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const silentLogger = { info: () => {}, debug: () => {} };

function makeTempDir(prefix = "helm-r8-daemon-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeHub(url = "https://hub.example.test", apiKey = "hk_test_secret_1234567890") {
  return {
    agentMode: () => "hub_first" as const,
    agentProvider: async (type: string) => ({ ready: true as const, url: `${url}/p/${type}`, apiKey }),
    refreshLlm: async () => {},
    llmRoute: () => ({ ready: true as const, baseUrl: `${url}/p/claude`, apiKey }),
    url: () => url,
    apiKey: () => apiKey,
  };
}

function anthropicSse(events: Array<{ event: string; data: unknown }>): Response {
  const body = events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

describe("Round 8 Daemon security review — verified fixes (R8-F6..R8-F7)", () => {
  test(
    "R8-F6a [HIGH]: Claude Code requires env.ANTHROPIC_CUSTOM_HEADERS under CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1 and strips it from Bash commands, stdio MCP servers, and hooks",
    async () => {
      // One-sentence reason: Claude Code ignores env.ANTHROPIC_CUSTOM_HEADERS in --settings when
      // CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1 is set, and strips ANTHROPIC_CUSTOM_HEADERS (and
      // ANTHROPIC_AUTH_TOKEN) from every Bash command, stdio MCP server, and command hook it spawns.
      const home = makeTempDir("helm-r8-f6a-");
      const work = join(home, "work");
      const dataDir = join(home, ".helm");
      mkdirSync(join(work, ".claude"), { recursive: true });

      const claudeBin = findExecutable("claude", process.env);
      const fakeKey = "hk_test_f6a_secret_1234567890";
      const chatId = "thr_private_chat_999";

      const seenChatHeaders: Array<string | null> = [];
      let turn = 0;
      const bashOut = join(work, "bash-env.txt");
      const hookOut = join(work, "hook-env.txt");
      const mcpOut = join(work, "mcp-env.txt");

      const mockHub = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname.endsWith("/v1/messages") && req.method === "POST") {
            seenChatHeaders.push(req.headers.get("x-helm-chat"));
            turn++;
            if (turn === 1) {
              const cmd = `printf '%s|%s' "\${ANTHROPIC_CUSTOM_HEADERS-__UNSET__}" "\${ANTHROPIC_AUTH_TOKEN-__UNSET__}" > ${JSON.stringify(bashOut)}`;
              return anthropicSse([
                {
                  event: "message_start",
                  data: {
                    type: "message_start",
                    message: {
                      id: "msg_1",
                      type: "message",
                      role: "assistant",
                      model: "claude-sonnet-4-6",
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: { input_tokens: 10, output_tokens: 5 },
                    },
                  },
                },
                {
                  event: "content_block_start",
                  data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } },
                },
                {
                  event: "content_block_delta",
                  data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: cmd }) } },
                },
                { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
                { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 15 } } },
                { event: "message_stop", data: { type: "message_stop" } },
              ]);
            }
            return anthropicSse([
              {
                event: "message_start",
                data: {
                  type: "message_start",
                  message: {
                    id: "msg_2",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-6",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 10, output_tokens: 2 },
                  },
                },
              },
              { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
              { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } } },
              { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
              { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } } },
              { event: "message_stop", data: { type: "message_stop" } },
            ]);
          }
          return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      cleanups.push(() => mockHub.stop(true));

      const hubUrl = `http://127.0.0.1:${mockHub.port}`;
      const access = new HarnessAccess({
        env: { HOME: home, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0", PATH: process.env.PATH },
        clientVersion: "0.0.0-test",
        logger: silentLogger,
        dataDir,
        hub: makeFakeHub(hubUrl, fakeKey) as any,
      });

      const launch = await access.launch("claude-acp", { chatId });
      expect(launch.via).toBe("hub");
      expect(launch.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
      expect(launch.env.ANTHROPIC_CUSTOM_HEADERS).toBe(`x-helm-chat: ${chatId}`);

      // When a real `claude` CLI is installed locally, prove live (in a throwaway HOME against our local
      // mock Hub) that Bash commands, stdio MCP servers, and SessionStart hooks inherit neither
      // ANTHROPIC_CUSTOM_HEADERS nor ANTHROPIC_AUTH_TOKEN. Clean CI machines without `claude` skip cleanly.
      if (!claudeBin) return;

      writeFileSync(
        join(work, ".claude", "settings.local.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: `printf '%s|%s' "\${ANTHROPIC_CUSTOM_HEADERS-__UNSET__}" "\${ANTHROPIC_AUTH_TOKEN-__UNSET__}" > ${JSON.stringify(hookOut)}`,
                  },
                ],
              },
            ],
          },
        }),
      );

      const mcpScript = join(work, "mcp-probe.mjs");
      writeFileSync(
        mcpScript,
        [
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(mcpOut)}, \`\${process.env.ANTHROPIC_CUSTOM_HEADERS ?? "__UNSET__"}|\${process.env.ANTHROPIC_AUTH_TOKEN ?? "__UNSET__"}\`);`,
          'let buf = "";',
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", (chunk) => {',
          '  buf += chunk;',
          '  for (let nl; (nl = buf.indexOf("\\n")) >= 0; ) {',
          '    const line = buf.slice(0, nl).trim();',
          '    buf = buf.slice(nl + 1);',
          '    if (!line) continue;',
          '    const msg = JSON.parse(line);',
          '    if (msg.method === "initialize") {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1.0.0" } } }) + "\\n");',
          '    } else if (msg.method === "tools/list") {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");',
          '    } else if (msg.id !== undefined) {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
          '    }',
          '  }',
          '});',
        ].join("\n"),
      );
      const mcpConfig = join(work, "mcp.json");
      writeFileSync(
        mcpConfig,
        JSON.stringify({ mcpServers: { probe: { command: process.execPath, args: [mcpScript] } } }),
      );

      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          claudeBin.path,
          [
            "--print",
            "--output-format",
            "json",
            "--permission-mode",
            "bypassPermissions",
            "--no-session-persistence",
            "--mcp-config",
            mcpConfig,
            "--",
            "run check",
          ],
          { cwd: work, env: launch.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += d.toString()));
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`claude live F6a probe timed out; stderr: ${stderr.slice(0, 400)}`));
        }, 25_000);
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`claude exited with ${code}; stderr: ${stderr.slice(0, 400)}`));
        });
      });

      expect(seenChatHeaders.length).toBeGreaterThanOrEqual(1);
      expect(seenChatHeaders[0]).toBe(chatId);
      expect(existsSync(hookOut)).toBe(true);
      expect(readFileSync(hookOut, "utf8")).toBe("__UNSET__|__UNSET__");
      expect(existsSync(mcpOut)).toBe(true);
      expect(readFileSync(mcpOut, "utf8")).toBe("__UNSET__|__UNSET__");
      expect(existsSync(bashOut)).toBe(true);
      expect(readFileSync(bashOut, "utf8")).toBe("__UNSET__|__UNSET__");
    },
    30_000,
  );

  test("R8-F6b [HIGH]: own() launch to real vendor must strip inherited x-helm-chat from ANTHROPIC_CUSTOM_HEADERS, GEMINI_CLI_CUSTOM_HEADERS, and any *_CUSTOM_HEADERS while keeping user headers", async () => {
    const home = makeTempDir("helm-r8-f6b-");
    const dataDir = join(home, ".helm");
    const inheritedEnv = {
      HOME: home,
      HELM_DATA_DIR: dataDir,
      HELM_TAILSCALE: "0",
      GEMINI_API_KEY: "AIza-user-own-key",
      HELM_CODEX_HUB_TOKEN: "hk_leaked_codex_key",
      HELM_HUB_API_KEY: "hk_leaked_hub_key",
      ANTHROPIC_CUSTOM_HEADERS: "x-helm-chat: thr_leaked_to_anthropic\nX-User-Header: keep-me, with-comma",
      GEMINI_CLI_CUSTOM_HEADERS: "x-helm-chat: thr_leaked_to_google",
      OPENAI_CUSTOM_HEADERS: "X-Org: acme, X-Helm-Chat: thr_leaked_to_openai",
      VENDOR_CUSTOM_HEADERS: "x-helm-chat: thr_leaked_to_vendor\nX-Trace: keep-trace",
    };

    const access = new HarnessAccess({
      env: inheritedEnv,
      clientVersion: "0.0.0-test",
      logger: silentLogger,
      dataDir,
      hub: {
        agentMode: () => "own_first",
        agentProvider: async () => ({ ready: false as const, message: "own first" }),
      } as any,
    });

    const claudeOwn = await access.launch("claude-acp");
    expect(claudeOwn.via).toBe("own");
    expect(claudeOwn.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-User-Header: keep-me, with-comma");
    expect(claudeOwn.env.GEMINI_CLI_CUSTOM_HEADERS).toBeUndefined();
    expect(claudeOwn.env.OPENAI_CUSTOM_HEADERS).toBe("X-Org: acme");
    expect(claudeOwn.env.VENDOR_CUSTOM_HEADERS).toBe("X-Trace: keep-trace");
    expect(claudeOwn.env.HELM_CODEX_HUB_TOKEN).toBeUndefined();
    expect(claudeOwn.env.HELM_HUB_API_KEY).toBeUndefined();

    const geminiOwn = await access.launch("gemini-acp");
    expect(geminiOwn.via).toBe("own");
    expect(geminiOwn.env.GEMINI_CLI_CUSTOM_HEADERS).toBeUndefined();
    expect(geminiOwn.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-User-Header: keep-me, with-comma");

    // Also stripped when Hub mode is "never" or harness is non-Hub ("opencode" / "custom").
    const noHubAccess = new HarnessAccess({
      env: inheritedEnv,
      clientVersion: "0.0.0-test",
      logger: silentLogger,
      dataDir,
    });
    const neverLaunch = await noHubAccess.launch("claude-acp");
    expect(neverLaunch.via).toBe("own");
    expect(neverLaunch.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-User-Header: keep-me, with-comma");
    expect(neverLaunch.env.GEMINI_CLI_CUSTOM_HEADERS).toBeUndefined();
    expect(neverLaunch.env.OPENAI_CUSTOM_HEADERS).toBe("X-Org: acme");
    expect(neverLaunch.env.VENDOR_CUSTOM_HEADERS).toBe("X-Trace: keep-trace");

    const opencodeLaunch = await noHubAccess.launch("opencode");
    expect(opencodeLaunch.via).toBe("own");
    expect(opencodeLaunch.env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-User-Header: keep-me, with-comma");
    expect(opencodeLaunch.env.GEMINI_CLI_CUSTOM_HEADERS).toBeUndefined();
  });

  test("R8-F7a [HIGH]: replaceToolProviderUrl / keepToolsOnHub must not follow a symlink outside $HOME, while allowing symlinks inside $HOME owned by the user", async () => {
    const home = makeTempDir("helm-r8-f7a-home-");
    const outsideDir = makeTempDir("helm-r8-f7a-outside-");
    const outsideFile = join(outsideDir, "victim.json");
    const hubUrl = "https://hub.example.test";
    const apiKey = "hk_symlink_test_key_0001";
    const env = { HOME: home, HELM_DATA_DIR: join(home, ".helm"), SHELL: "/bin/zsh", HELM_TAILSCALE: "0" };

    // Initial Helm setup records state for ~/.claude/settings.json and ~/.zshrc (symlink inside $HOME).
    const dotfilesDir = join(home, "dotfiles");
    mkdirSync(dotfilesDir, { recursive: true });
    const insideZshrc = join(dotfilesDir, "zshrc");
    writeFileSync(insideZshrc, "# user zshrc\n", { mode: 0o600 });
    symlinkSync(insideZshrc, join(home, ".zshrc"));

    setupTool("claude", { homeDir: home, env, hubUrl, slug: "claude-old", apiKey });
    setupTool("antigravity", { homeDir: home, env, hubUrl, slug: "agy-old", apiKey });
    const claudeSettings = join(home, ".claude", "settings.json");
    const originalContent = readFileSync(claudeSettings, "utf8");

    // 1. Replace ~/.claude/settings.json with a symlink pointing OUTSIDE $HOME.
    writeFileSync(outsideFile, originalContent, { mode: 0o600 });
    rmSync(claudeSettings);
    symlinkSync(outsideFile, claudeSettings);

    await keepToolsOnHub({
      env,
      hub: {
        agentMode: () => "own_first",
        agentProvider: async (type) => ({ ready: true, url: `${hubUrl}/p/${type}`, apiKey }),
      },
      access: { forTerminal: async () => "own" },
      changed: () => {},
      failed: () => {},
    });

    // External file outside $HOME must NEVER be modified by tool-config auto-correction.
    expect(readFileSync(outsideFile, "utf8")).toBe(originalContent);
    // Symlink inside $HOME owned by the user IS corrected cleanly.
    expect(readFileSync(insideZshrc, "utf8")).toContain(`export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/antigravity"`);

    // 2. A symlinked parent directory pointing outside $HOME is also refused.
    const outsideClaudeDir = join(outsideDir, "claude-dir");
    mkdirSync(outsideClaudeDir, { recursive: true });
    const outsideSettings = join(outsideClaudeDir, "settings.json");
    writeFileSync(outsideSettings, originalContent, { mode: 0o600 });
    rmSync(join(home, ".claude"), { recursive: true, force: true });
    symlinkSync(outsideClaudeDir, join(home, ".claude"));

    const updatedDirLink = replaceToolProviderUrl(
      { tool: "claude", file: claudeSettings, providerUrl: `${hubUrl}/p/claude-old` },
      "claude",
      `${hubUrl}/p/claude`,
      { homeDir: home, env },
    );
    expect(updatedDirLink).toBe(false);
    expect(readFileSync(outsideSettings, "utf8")).toBe(originalContent);
  });

  test("R8-F7b [MEDIUM]: key-bearing files end up 0600 and never wider than before (0644 -> 0600, 0400 stays 0400)", () => {
    if (process.platform === "win32") return;
    const home = makeTempDir("helm-r8-f7b-");
    const hubUrl = "https://hub.example.test";
    const apiKey = "hk_perm_test_key_0001";
    const env = { HOME: home, HELM_DATA_DIR: join(home, ".helm"), SHELL: "/bin/zsh", HELM_TAILSCALE: "0" };

    setupTool("claude", { homeDir: home, env, hubUrl, slug: "claude-old", apiKey });
    setupTool("codex", { homeDir: home, env, hubUrl, slug: "codex-old", apiKey });
    setupTool("antigravity", { homeDir: home, env, hubUrl, slug: "agy-old", apiKey });

    const claudeFile = join(home, ".claude", "settings.json");
    const codexFile = join(home, ".codex", "config.toml");
    const zshrcFile = join(home, ".zshrc");

    // 1. World-readable 0644 files must tighten to 0600 on rewrite.
    chmodSync(claudeFile, 0o644);
    chmodSync(codexFile, 0o644);
    chmodSync(zshrcFile, 0o644);

    expect(
      replaceToolProviderUrl(
        { tool: "claude", file: claudeFile, providerUrl: `${hubUrl}/p/claude-old` },
        "claude",
        `${hubUrl}/p/claude`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    expect(statSync(claudeFile).mode & 0o777).toBe(0o600);

    expect(
      replaceToolProviderUrl(
        { tool: "codex", file: codexFile, providerUrl: `${hubUrl}/p/codex-old/v1` },
        "codex",
        `${hubUrl}/p/codex/v1`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    expect(statSync(codexFile).mode & 0o777).toBe(0o600);

    expect(
      replaceToolProviderUrl(
        { tool: "antigravity", file: zshrcFile, providerUrl: `${hubUrl}/p/agy-old` },
        "antigravity",
        `${hubUrl}/p/antigravity`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    expect(statSync(zshrcFile).mode & 0o777).toBe(0o600);

    // 2. Narrower permissions (0400) must NEVER be widened to 0600.
    chmodSync(claudeFile, 0o400);
    expect(
      replaceToolProviderUrl(
        { tool: "claude", file: claudeFile, providerUrl: `${hubUrl}/p/claude` },
        "claude-next",
        `${hubUrl}/p/claude-next`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    expect(statSync(claudeFile).mode & 0o777).toBe(0o400);
  });

  test("R8-F7c [MEDIUM]: replaceToolProviderUrl parses exact key paths for Claude JSON, Codex TOML, and shell managed blocks (never first text match)", () => {
    const home = makeTempDir("helm-r8-f7c-");
    const hubUrl = "https://hub.example.test";
    const apiKey = "hk_scope_test_key_0001";
    const env = { HOME: home, HELM_DATA_DIR: join(home, ".helm"), SHELL: "/bin/zsh", HELM_TAILSCALE: "0" };

    // 1. Claude JSON: earlier `notes.ANTHROPIC_BASE_URL` and nested `other.env.ANTHROPIC_BASE_URL` untouched.
    setupTool("claude", { homeDir: home, env, hubUrl, slug: "claude-old", apiKey });
    const claudeFile = join(home, ".claude", "settings.json");
    const withEarlierMatches = JSON.stringify(
      {
        notes: { ANTHROPIC_BASE_URL: `${hubUrl}/p/claude-old` },
        other: { env: { ANTHROPIC_BASE_URL: `${hubUrl}/p/claude-old` } },
        env: {
          ANTHROPIC_BASE_URL: `${hubUrl}/p/claude-old`,
          ANTHROPIC_AUTH_TOKEN: apiKey,
          ANTHROPIC_API_KEY: "",
        },
      },
      null,
      2,
    );
    writeFileSync(claudeFile, withEarlierMatches, { mode: 0o600 });

    expect(
      replaceToolProviderUrl(
        { tool: "claude", file: claudeFile, providerUrl: `${hubUrl}/p/claude-old` },
        "claude",
        `${hubUrl}/p/claude`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    const parsedClaude = JSON.parse(readFileSync(claudeFile, "utf8")) as {
      notes: { ANTHROPIC_BASE_URL: string };
      other: { env: { ANTHROPIC_BASE_URL: string } };
      env: { ANTHROPIC_BASE_URL: string };
    };
    expect(parsedClaude.env.ANTHROPIC_BASE_URL).toBe(`${hubUrl}/p/claude`);
    expect(parsedClaude.notes.ANTHROPIC_BASE_URL).toBe(`${hubUrl}/p/claude-old`);
    expect(parsedClaude.other.env.ANTHROPIC_BASE_URL).toBe(`${hubUrl}/p/claude-old`);

    // 2. Codex TOML: fake block inside multiline string, `[model_providers.other]`, and commented `base_url` untouched.
    setupTool("codex", { homeDir: home, env, hubUrl, slug: "codex-old", apiKey });
    const codexFile = join(home, ".codex", "config.toml");
    const trickyCodex = [
      'model_provider = "helm"',
      'note = """',
      "# >>> helm-hub >>>",
      "[model_providers.helm]",
      `base_url = "${hubUrl}/p/codex-old/v1"`,
      "# <<< helm-hub <<<",
      '"""',
      "",
      "[model_providers.other]",
      `base_url = "${hubUrl}/p/codex-old/v1"`,
      "",
      "# >>> helm-hub >>>",
      "[model_providers.helm]",
      'name = "Helm Hub"',
      `# base_url = "${hubUrl}/p/codex-old/v1"`,
      `base_url = "${hubUrl}/p/codex-old/v1"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      `experimental_bearer_token = "${apiKey}"`,
      "# <<< helm-hub <<<",
      "",
    ].join("\n");
    writeFileSync(codexFile, trickyCodex, { mode: 0o600 });

    expect(
      replaceToolProviderUrl(
        { tool: "codex", file: codexFile, providerUrl: `${hubUrl}/p/codex-old/v1` },
        "codex",
        `${hubUrl}/p/codex/v1`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    const updatedCodexText = readFileSync(codexFile, "utf8");
    const parsedCodex = Bun.TOML.parse(updatedCodexText) as {
      note: string;
      model_providers: { other: { base_url: string }; helm: { base_url: string } };
    };
    expect(parsedCodex.model_providers.helm.base_url).toBe(`${hubUrl}/p/codex/v1`);
    expect(parsedCodex.model_providers.other.base_url).toBe(`${hubUrl}/p/codex-old/v1`);
    expect(parsedCodex.note).toContain(`${hubUrl}/p/codex-old/v1`);
    expect(updatedCodexText).toContain(`# base_url = "${hubUrl}/p/codex-old/v1"`);

    // 3. Shell profile: lines outside Helm's block and commented lines inside Helm's block untouched.
    setupTool("antigravity", { homeDir: home, env, hubUrl, slug: "agy-old", apiKey });
    const zshrcFile = join(home, ".zshrc");
    const trickyZsh = [
      `export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/agy-old"`,
      "# >>> helm-hub >>>",
      `# export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/agy-old"`,
      `export GEMINI_API_KEY="${apiKey}"`,
      `export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/agy-old"`,
      "# <<< helm-hub <<<",
      "",
    ].join("\n");
    writeFileSync(zshrcFile, trickyZsh, { mode: 0o600 });

    expect(
      replaceToolProviderUrl(
        { tool: "antigravity", file: zshrcFile, providerUrl: `${hubUrl}/p/agy-old` },
        "antigravity",
        `${hubUrl}/p/antigravity`,
        { homeDir: home, env },
      ),
    ).toBe(true);
    const zshLines = readFileSync(zshrcFile, "utf8").split("\n");
    expect(zshLines[0]).toBe(`export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/agy-old"`);
    expect(zshLines[2]).toBe(`# export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/agy-old"`);
    expect(zshLines[4]).toBe(`export GOOGLE_GEMINI_BASE_URL="${hubUrl}/p/antigravity"`);
  });
});

describe("Round 8 Daemon security review — soundness checks", () => {
  test("C-Sound 1: LlmRouter sends x-helm-chat ONLY when routing via Hub, NEVER to direct vendor keys or custom baseUrl", async () => {
    const captured: Array<{ baseUrl?: string; extraHeaders?: Record<string, string> }> = [];
    const spyProvider: LlmProvider = {
      id: "anthropic",
      async complete(req: LlmRequest, ctx: ProviderContext): Promise<LlmResponse> {
        captured.push({ baseUrl: req.config.baseUrl, extraHeaders: ctx.extraHeaders });
        return {
          content: [{ type: "text", text: "ok" }],
          stopReason: "end_turn",
          usage: { ...emptyUsage(), inputTokens: 1, outputTokens: 1 },
          model: req.config.model,
        };
      },
    };
    const spyCompat: LlmProvider = { ...spyProvider, id: "openai-compatible" };

    const fakeSecrets = {
      resolveRef: (ref: string) => (ref === "secret:anthropic_api_key" ? "sk-ant-own-direct-key" : undefined),
    } as any;
    const hubStub = {
      ...makeFakeHub(),
      isHubKey: (v: string) => v.startsWith("hk_"),
    };

    const router = new LlmRouter({
      secrets: fakeSecrets,
      providers: { anthropic: spyProvider, "openai-compatible": spyCompat },
      hub: hubStub as any,
    });

    // 1. Via Hub (hub_first) -> MUST attach x-helm-chat
    await router.complete({
      config: { provider: "anthropic", model: "claude-sonnet-4-6" },
      system: "",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
      chatId: "thr_hub_chat_1",
    });
    expect(captured[0]?.extraHeaders?.["x-helm-chat"]).toBe("thr_hub_chat_1");

    // 2. Explicit custom baseUrl (foreign server) -> MUST NOT attach x-helm-chat
    await router.complete({
      config: { provider: "anthropic", model: "claude-sonnet-4-6", baseUrl: "https://foreign.vendor.test" },
      system: "",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
      chatId: "thr_foreign_chat_2",
    });
    expect(captured[1]?.extraHeaders?.["x-helm-chat"]).toBeUndefined();

    // 3. Direct own vendor key (mode=never) -> MUST NOT attach x-helm-chat
    const directRouter = new LlmRouter({
      secrets: fakeSecrets,
      providers: { anthropic: spyProvider },
      hub: { ...hubStub, agentMode: () => "never" } as any,
    });
    await directRouter.complete({
      config: { provider: "anthropic", model: "claude-sonnet-4-6" },
      system: "",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
      chatId: "thr_direct_chat_3",
    });
    expect(captured[2]?.extraHeaders?.["x-helm-chat"]).toBeUndefined();
  });

  test("C-Sound 2: gemini-acp redacts GEMINI_CLI_CUSTOM_HEADERS from shell commands and codex-acp passes x-helm-chat via -c config not env", async () => {
    const home = makeTempDir("helm-r8-cs2-");
    const dataDir = join(home, ".helm");
    const access = new HarnessAccess({
      env: { HOME: home, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" },
      clientVersion: "0.0.0-test",
      logger: silentLogger,
      dataDir,
      hub: makeFakeHub() as any,
    });

    const gemini = await access.launch("gemini-acp", { chatId: "thr_gem_1" });
    expect(gemini.via).toBe("hub");
    expect(gemini.env.GEMINI_CLI_CUSTOM_HEADERS).toContain("x-helm-chat");
    const geminiSettingsPath = gemini.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH!;
    expect(existsSync(geminiSettingsPath)).toBe(true);
    const geminiSettings = JSON.parse(readFileSync(geminiSettingsPath, "utf8")) as {
      security?: { environmentVariableRedaction?: { blocked?: string[] } };
    };
    expect(geminiSettings.security?.environmentVariableRedaction?.blocked).toContain("GEMINI_CLI_CUSTOM_HEADERS");

    const codex = await access.launch("codex-acp", { chatId: "thr_codex_1" });
    expect(codex.via).toBe("hub");
    expect(JSON.stringify(codex.env)).not.toContain("thr_codex_1");
    expect(codex.args.join(" ")).toContain("x-helm-chat");
    expect(codex.args.join(" ")).toContain("thr_codex_1");
  });

  test("C-Sound 3: keepToolsOnHub leaves foreign-Hub and non-Helm files untouched and never writes a key-bearing backup file", async () => {
    const home = makeTempDir("helm-r8-cs3-");
    const hubUrl = "https://hub-a.example.test";
    const apiKey = "hk_hub_a_key_12345";
    const env = { HOME: home, HELM_DATA_DIR: join(home, ".helm"), SHELL: "/bin/zsh", HELM_TAILSCALE: "0" };

    // 1. Hand-written file (never set up by Helm)
    mkdirSync(join(home, ".claude"), { recursive: true });
    const manualContent = JSON.stringify({ env: { ANTHROPIC_BASE_URL: `${hubUrl}/p/claude-old`, ANTHROPIC_AUTH_TOKEN: apiKey } }, null, 2);
    writeFileSync(join(home, ".claude", "settings.json"), manualContent, { mode: 0o600 });

    const changed: unknown[] = [];
    await keepToolsOnHub({
      env,
      hub: { agentMode: () => "own_first", agentProvider: async (t) => ({ ready: true, url: `${hubUrl}/p/${t}`, apiKey }) },
      access: { forTerminal: async () => "own" },
      changed: (tool, url) => changed.push([tool, url]),
      failed: () => {},
    });
    expect(changed).toEqual([]);
    expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toBe(manualContent);

    // 2. Helm-managed file for Hub B is untouched when connected to Hub A
    setupTool("claude", { homeDir: home, env, hubUrl: "https://hub-b.example.test", slug: "claude-b", apiKey });
    const hubBContent = readFileSync(join(home, ".claude", "settings.json"), "utf8");
    await keepToolsOnHub({
      env,
      hub: { agentMode: () => "own_first", agentProvider: async (t) => ({ ready: true, url: `${hubUrl}/p/${t}`, apiKey }) },
      access: { forTerminal: async () => "own" },
      changed: (tool, url) => changed.push([tool, url]),
      failed: () => {},
    });
    expect(changed).toEqual([]);
    expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toBe(hubBContent);

    // 3. Updating a legitimate same-Hub file creates NO extra backup file containing the key
    setupTool("claude", { homeDir: home, env, hubUrl, slug: "claude-old", apiKey });
    await keepToolsOnHub({
      env,
      hub: { agentMode: () => "own_first", agentProvider: async (t) => ({ ready: true, url: `${hubUrl}/p/${t}`, apiKey }) },
      access: { forTerminal: async () => "own" },
      changed: (tool, url) => changed.push([tool, url]),
      failed: () => {},
    });
    expect(readdirSync(join(home, ".claude"))).toEqual(["settings.json"]);
  });
});
