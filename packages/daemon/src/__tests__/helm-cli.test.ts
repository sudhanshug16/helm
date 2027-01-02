import { afterEach, describe, expect, test } from "bun:test";
import { HUB_SETTING_KEY } from "@helm/protocol";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer } from "../../../hub/src/server";
import { HELMD_VERSION } from "../config";
import { makeMember, startHub } from "./hub-helper";
import {
  hubCliCredentialsPath,
  isInvokedAsHelmd,
  loadHubCliCredentials,
  parseManualCallbackInput,
  renderQuotaBar,
  resolveCliCommand,
  runHubCli,
  saveHubCliCredentials,
  type HubCliDeps,
} from "../hub/cli-hub";
import {
  cliToolsStatePath,
  detectInstalledTools,
  removeCodexConfigToml,
  setupAntigravity,
  setupClaude,
  setupCodex,
  setupOpenAi,
  setupTool,
  unsetupAntigravity,
  unsetupClaude,
  unsetupCodex,
  unsetupOpenAi,
  unsetupTool,
  updateCodexConfigToml,
} from "../hub/tool-config";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-cli-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutable(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function reserveFreePort(): number {
  // Pick outside Linux/macOS ephemeral ranges (32768-65535) so parallel test workers binding port 0
  // or making outbound loopback HTTP calls do not steal the port before `cmdAuth` binds it.
  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = 18_000 + Math.floor(Math.random() * 13_000);
    try {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: candidate, fetch: () => new Response("ok") });
      const port = probe.port!;
      probe.stop(true);
      return port;
    } catch {
      // Try another port.
    }
  }
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

/* ----------------------------- 1. CLI Dispatch ----------------------------- */

describe("CLI dispatch & helmd backward compatibility", () => {
  test("detects helmd vs helm across scripts, binaries, and compiled symlinks", () => {
    // Compiled binary invoked as `helmd` vs symlink `helm -> helmd` (both report /$bunfs/root/helmd in argv[1]).
    expect(isInvokedAsHelmd(["bun", "/$bunfs/root/helmd"], "/Users/me/.local/bin/helmd")).toBe(true);
    expect(isInvokedAsHelmd(["bun", "/$bunfs/root/helmd"], "/Users/me/.local/bin/helm")).toBe(false);
    expect(isInvokedAsHelmd(["bun", "/$bunfs/root/helmd"], "/opt/Helm.app/Contents/Resources/bin/helmd")).toBe(true);
    expect(isInvokedAsHelmd(["bun", "B:\\~BUN\\root\\helmd.exe"], "C:\\helm\\helmd.exe")).toBe(true);
    expect(isInvokedAsHelmd(["bun", "B:\\~BUN\\root\\helmd.exe"], "C:\\helm\\helm.exe")).toBe(false);
    // Script execution via bun.
    expect(isInvokedAsHelmd(["/usr/bin/bun", "/repo/packages/daemon/src/cli.ts"], "/usr/bin/bun")).toBe(false);
    expect(isInvokedAsHelmd(["/usr/bin/bun", "/usr/local/bin/helmd"], "/usr/bin/bun")).toBe(true);
    expect(isInvokedAsHelmd(["/usr/bin/bun", "/usr/local/bin/helm"], "/usr/bin/bun")).toBe(false);
  });

  test("resolves helm d, helm hub, helm join, help, and helmd / daemon flag compat", () => {
    // `helm` with no args prints help; `helmd` with no args boots daemon.
    expect(resolveCliCommand([], false)).toEqual({ kind: "help", topic: "helm" });
    expect(resolveCliCommand([], true)).toEqual({ kind: "daemon", args: [] });

    // `helm d` / `helm daemon` passes remaining flags to daemon.
    expect(resolveCliCommand(["d", "--port", "4343", "--data-dir", "/tmp/d"], false)).toEqual({
      kind: "daemon",
      args: ["--port", "4343", "--data-dir", "/tmp/d"],
    });
    expect(resolveCliCommand(["daemon", "--print-token"], false)).toEqual({
      kind: "daemon",
      args: ["--print-token"],
    });
    expect(resolveCliCommand(["d", "--help"], false)).toEqual({ kind: "help", topic: "daemon" });

    // Backward-compatible direct daemon flags without subcommand boot daemon even as `helm`.
    expect(resolveCliCommand(["--port", "4242"], false)).toEqual({ kind: "daemon", args: ["--port", "4242"] });
    expect(resolveCliCommand(["--host=127.0.0.1", "--no-mdns"], false)).toEqual({
      kind: "daemon",
      args: ["--host=127.0.0.1", "--no-mdns"],
    });
    expect(resolveCliCommand(["--data-dir", "/tmp/x"], false)).toEqual({
      kind: "daemon",
      args: ["--data-dir", "/tmp/x"],
    });

    // Subcommands work under both `helm` and `helmd`.
    expect(resolveCliCommand(["hub", "status"], false)).toEqual({ kind: "hub", args: ["status"] });
    expect(resolveCliCommand(["hub", "login", "--url", "https://hub.test"], true)).toEqual({
      kind: "hub",
      args: ["login", "--url", "https://hub.test"],
    });
    expect(resolveCliCommand(["join", "http://peer:4242"], false)).toEqual({
      kind: "join",
      args: ["http://peer:4242"],
    });
    expect(resolveCliCommand(["update", "--check"], false)).toEqual({
      kind: "update",
      args: ["--check"],
    });
    expect(resolveCliCommand(["upgrade", "--version", "v0.1.126"], true)).toEqual({
      kind: "update",
      args: ["--version", "v0.1.126"],
    });

    // Unknown command errors cleanly under `helm`.
    expect(resolveCliCommand(["bogus"], false)).toEqual({ kind: "unknown", arg: "bogus" });
  });

  test("cli.ts end-to-end handles --help, --version, d --help, d --print-token, and hub --help", async () => {
    const cliPath = join(import.meta.dir, "..", "cli.ts");
    const home = makeTempHome();
    const run = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, cliPath, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home, HELM_DATA_DIR: join(home, ".helm") },
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      return { stdout, stderr, exitCode };
    };

    const help = await run([]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("helm d [daemon flags]");
    expect(help.stdout).toContain("helm hub login");
    expect(help.stdout).toContain("helm join");
    expect(help.stdout).toContain("helm update");

    const updateHelp = await run(["update", "--help"]);
    expect(updateHelp.exitCode).toBe(0);
    expect(updateHelp.stdout).toContain("helm update");
    expect(updateHelp.stdout).toContain("--check");

    const ver = await run(["--version"]);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.trim()).toBe(HELMD_VERSION);

    const dHelp = await run(["d", "--help"]);
    expect(dHelp.exitCode).toBe(0);
    expect(dHelp.stdout).toContain("helmd");
    expect(dHelp.stdout).toContain("--port N");

    const hubHelp = await run(["hub", "--help"]);
    expect(hubHelp.exitCode).toBe(0);
    expect(hubHelp.stdout).toContain("helm hub setup");

    const printTok = await run(["d", "--print-token"]);
    expect(printTok.exitCode).toBe(0);
    const tokens = JSON.parse(printTok.stdout);
    expect(typeof tokens.ownerToken).toBe("string");
    expect(typeof tokens.chromeToken).toBe("string");

    const bad = await run(["nonexistent-subcmd"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("unknown command");
  });
});

/* ----------------------------- 2. tool-config.ts ----------------------------- */

describe("tool-config.ts config writers, dry-run, idempotency & backups", () => {
  test("Claude Code: dry-run, merge preserving keys, onboarding, idempotency, and clean unsetup restore", () => {
    const home = makeTempHome();
    const env = { HOME: home, PATH: "" };
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const settingsFile = join(claudeDir, "settings.json");
    const claudeJson = join(home, ".claude.json");

    writeFileSync(
      settingsFile,
      JSON.stringify(
        {
          theme: "dark",
          permissions: { allow: ["Bash(git status)"] },
          env: {
            EXISTING_VAR: "keep-me",
            ANTHROPIC_BASE_URL: "https://old-proxy.local",
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(claudeJson, JSON.stringify({ userId: "u_keep", hasCompletedOnboarding: false }, null, 2));
    writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ oauth: true }));

    // Dry-run writes nothing.
    const dry = setupClaude({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com/",
      slug: "claude",
      apiKey: "hk_secret_claude_key_1234",
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.providerUrl).toBe("https://hub.example.com/p/claude");
    expect(dry.warnings.some((w) => w.includes("claude /logout"))).toBe(true);
    expect(JSON.parse(readFileSync(settingsFile, "utf8")).env.ANTHROPIC_BASE_URL).toBe("https://old-proxy.local");
    expect(existsSync(cliToolsStatePath({ homeDir: home, env }))).toBe(false);

    // Real setup.
    const res1 = setupClaude({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com/",
      slug: "claude",
      apiKey: "hk_secret_claude_key_1234",
    });
    expect(res1.providerUrl).toBe("https://hub.example.com/p/claude");
    const after1 = JSON.parse(readFileSync(settingsFile, "utf8"));
    expect(after1.theme).toBe("dark");
    expect(after1.permissions).toEqual({ allow: ["Bash(git status)"] });
    expect(after1.env).toEqual({
      EXISTING_VAR: "keep-me",
      ANTHROPIC_BASE_URL: "https://hub.example.com/p/claude",
      ANTHROPIC_AUTH_TOKEN: "hk_secret_claude_key_1234",
      ANTHROPIC_API_KEY: "",
    });
    const afterClaudeJson = JSON.parse(readFileSync(claudeJson, "utf8"));
    expect(afterClaudeJson).toEqual({ userId: "u_keep", hasCompletedOnboarding: true });

    // State file permissions are 0600 on POSIX.
    if (process.platform !== "win32") {
      const mode = statSync(cliToolsStatePath({ homeDir: home, env })).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Re-running setup with a different slug updates cleanly AND keeps original backup!
    setupClaude({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "claude-team",
      apiKey: "hk_rotated_key_9999",
    });
    const after2 = JSON.parse(readFileSync(settingsFile, "utf8"));
    expect(after2.env.ANTHROPIC_BASE_URL).toBe("https://hub.example.com/p/claude-team");
    expect(after2.env.ANTHROPIC_AUTH_TOKEN).toBe("hk_rotated_key_9999");

    // Unsetup restores original ANTHROPIC_BASE_URL and removes keys added by Helm.
    const un = unsetupClaude({ homeDir: home, env });
    expect(un.changed).toBe(true);
    const restored = JSON.parse(readFileSync(settingsFile, "utf8"));
    expect(restored.theme).toBe("dark");
    expect(restored.permissions).toEqual({ allow: ["Bash(git status)"] });
    expect(restored.env).toEqual({
      EXISTING_VAR: "keep-me",
      ANTHROPIC_BASE_URL: "https://old-proxy.local",
    });
    expect(JSON.parse(readFileSync(claudeJson, "utf8"))).toEqual({ userId: "u_keep", hasCompletedOnboarding: false });
  });

  test("what comes back is what the person had last, not what was there before the first setup", () => {
    const home = makeTempHome(), env = { HOME: home, PATH: "" };
    const [claude, codex] = [join(home, ".claude", "settings.json"), join(home, ".codex", "config.toml")];
    const run = () => { for (const tool of ["claude", "codex"] as const) setupTool(tool, { homeDir: home, env, hubUrl: "https://hub.example.com", slug: "x", apiKey: "hk_key" }); };
    run();
    run();
    writeFileSync(claude, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://own-proxy.local", ANTHROPIC_AUTH_TOKEN: "own" } }));
    writeFileSync(codex, 'model_provider = "mine"\n');
    run();
    run();
    for (const tool of ["claude", "codex"] as const) unsetupTool(tool, { homeDir: home, env });
    expect(JSON.parse(readFileSync(claude, "utf8")).env).toEqual({ ANTHROPIC_BASE_URL: "https://own-proxy.local", ANTHROPIC_AUTH_TOKEN: "own" });
    expect(readFileSync(codex, "utf8")).toBe('model_provider = "mine"\n');
  });

  test("Codex CLI: preserves TOML comments, top-level keys, tables, idempotency, and restores model_provider", () => {
    const home = makeTempHome();
    const env = { HOME: home, PATH: "" };
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const configFile = join(codexDir, "config.toml");

    const originalToml = [
      "# My Codex settings",
      'model = "gpt-5.3-codex"',
      'model_provider = "openai"',
      'approval_policy = "on-request"',
      "",
      '[projects."/Users/me/repo"]',
      'trust_level = "trusted"',
      "",
      "[mcp_servers.helm]",
      'command = "helmd"',
      "",
    ].join("\n");
    writeFileSync(configFile, originalToml);

    // Dry-run leaves TOML untouched.
    const dry = setupCodex({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "codex",
      apiKey: "hk_codex_key_1234",
      dryRun: true,
    });
    expect(dry.providerUrl).toBe("https://hub.example.com/p/codex/v1");
    expect(readFileSync(configFile, "utf8")).toBe(originalToml);

    // Real setup.
    setupCodex({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "codex",
      apiKey: "hk_codex_key_1234",
    });
    const written1 = readFileSync(configFile, "utf8");
    expect(written1).toContain("# My Codex settings");
    expect(written1).toContain('model = "gpt-5.3-codex"');
    expect(written1).toContain('model_provider = "helm"');
    expect(written1).toContain('approval_policy = "on-request"');
    expect(written1).toContain('[projects."/Users/me/repo"]');
    expect(written1).toContain("[mcp_servers.helm]");
    expect(written1).toContain("[model_providers.helm]");
    expect(written1).toContain('base_url = "https://hub.example.com/p/codex/v1"');
    expect(written1).toContain('wire_api = "responses"');
    expect(written1).toContain("requires_openai_auth = false");
    expect(written1).toContain('experimental_bearer_token = "hk_codex_key_1234"');
    // model_provider MUST stay above the first [table]!
    expect(written1.indexOf('model_provider = "helm"')).toBeLessThan(written1.indexOf('[projects."/Users/me/repo"]'));

    // Idempotent second run produces identical content.
    setupCodex({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "codex",
      apiKey: "hk_codex_key_1234",
    });
    expect(readFileSync(configFile, "utf8")).toBe(written1);

    // Unsetup removes managed block and restores model_provider = "openai".
    const un = unsetupCodex({ homeDir: home, env });
    expect(un.changed).toBe(true);
    const restored = readFileSync(configFile, "utf8");
    expect(restored).toBe(originalToml);
  });

  test("Codex TOML helper places model_provider before leading [table] when none existed and removes it on unsetup", () => {
    const tableOnly = '[projects."/work"]\ntrust_level = "trusted"\n';
    const updated = updateCodexConfigToml(tableOnly, {
      baseUrl: "https://hub.test/p/codex/v1",
      apiKey: "hk_123",
    });
    expect(updated.previousModelProvider).toBeNull();
    expect(updated.content.indexOf('model_provider = "helm"')).toBeLessThan(updated.content.indexOf('[projects."/work"]'));

    const removed = removeCodexConfigToml(updated.content, null);
    expect(removed.changed).toBe(true);
    expect(removed.content).toBe(tableOnly);
  });

  test("Antigravity CLI & OpenAI-compatible: JSON merge + managed shell profile blocks without clobbering each other", () => {
    const home = makeTempHome();
    const env = { HOME: home, SHELL: "/bin/zsh", PATH: "" };
    const agyDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(agyDir, { recursive: true });
    const agyFile = join(agyDir, "settings.json");
    const zshrc = join(home, ".zshrc");

    writeFileSync(
      agyFile,
      JSON.stringify(
        {
          theme: "midnight",
          modelProvider: "google",
          // Simulate a broken legacy customModelsConfig left by v0.1.122–v0.1.125 so setup self-heals it.
          customModelsConfig: {
            customModels: [
              {
                modelName: "gemini-api://https://hub.example.com/p/antigravity/models/gemini-2.5-pro",
                label: "Helm Hub (antigravity)",
              },
            ],
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(zshrc, 'export EDITOR="vim"\n');

    // Dry-run does not modify files (writeShell defaults to true).
    const dry = setupAntigravity({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "antigravity",
      apiKey: "hk_agy_1234",
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.shellProfile).toBe(zshrc);
    expect(dry.shellNeedsReload).toBe(true);
    expect(dry.shellExports).toEqual([
      'export GEMINI_API_KEY="hk_agy_1234"',
      'export GOOGLE_GEMINI_BASE_URL="https://hub.example.com/p/antigravity"',
    ]);
    expect(readFileSync(zshrc, "utf8")).toBe('export EDITOR="vim"\n');

    // With writeShell: false (--no-shell), warns clearly that agy requires GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL in the shell.
    const noShellWarn = setupAntigravity({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "antigravity",
      apiKey: "hk_agy_1234",
      writeShell: false,
      dryRun: true,
    });
    expect(noShellWarn.shellProfile).toBeUndefined();
    expect(noShellWarn.warnings.join("\n")).toContain("GEMINI_API_KEY");
    expect(noShellWarn.warnings.join("\n")).toContain("--no-shell");

    // Default setup Antigravity (shell on by default): sets modelProvider="gemini", removes invalid legacy customModelsConfig, and updates ~/.zshrc.
    const agyRes = setupAntigravity({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "antigravity",
      apiKey: "hk_agy_1234",
    });
    expect(agyRes.shellProfile).toBe(zshrc);
    expect(agyRes.shellNeedsReload).toBe(true);
    const agyAfter = JSON.parse(readFileSync(agyFile, "utf8"));
    expect(agyAfter.theme).toBe("midnight");
    expect(agyAfter.modelProvider).toBe("gemini");
    expect(agyAfter.customModelsConfig).toBeUndefined();
    const zshAfterAgy = readFileSync(zshrc, "utf8");
    expect(zshAfterAgy).toContain('export EDITOR="vim"');
    expect(zshAfterAgy).toContain("# >>> helm-hub >>>");
    expect(zshAfterAgy).toContain('export GEMINI_API_KEY="hk_agy_1234"');
    expect(zshAfterAgy).toContain('export GOOGLE_GEMINI_BASE_URL="https://hub.example.com/p/antigravity"');

    // Default setup OpenAI (shell on by default) alongside Antigravity.
    const openaiRes = setupOpenAi({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "groq",
      apiKey: "hk_agy_1234",
    });
    expect(openaiRes.providerUrl).toBe("https://hub.example.com/p/groq/v1");
    expect(openaiRes.shellProfile).toBe(zshrc);
    const zshAfterBoth = readFileSync(zshrc, "utf8");
    expect(zshAfterBoth).toContain("# >>> helm-hub >>>");
    expect(zshAfterBoth).toContain("# >>> helm-hub-openai >>>");
    expect(zshAfterBoth).toContain('export OPENAI_BASE_URL="https://hub.example.com/p/groq/v1"');

    // Re-running Antigravity is idempotent (no duplicate shell block, still no customModelsConfig).
    setupAntigravity({
      homeDir: home,
      env,
      hubUrl: "https://hub.example.com",
      slug: "antigravity",
      apiKey: "hk_agy_1234",
    });
    expect(JSON.parse(readFileSync(agyFile, "utf8")).customModelsConfig).toBeUndefined();
    expect(readFileSync(zshrc, "utf8").match(/# >>> helm-hub >>>/g)).toHaveLength(1);

    // Unsetup Antigravity restores JSON & removes only the helm-hub block, keeping OpenAI block intact.
    unsetupAntigravity({ homeDir: home, env });
    const agyRestored = JSON.parse(readFileSync(agyFile, "utf8"));
    expect(agyRestored.modelProvider).toBe("google");
    expect(agyRestored.customModelsConfig).toBeUndefined();
    const zshAfterUnAgy = readFileSync(zshrc, "utf8");
    expect(zshAfterUnAgy).not.toContain("# >>> helm-hub >>>");
    expect(zshAfterUnAgy).toContain("# >>> helm-hub-openai >>>");
    expect(zshAfterUnAgy).toContain('export EDITOR="vim"');

    // Unsetup OpenAI cleans up remaining managed block.
    unsetupOpenAi({ homeDir: home, env });
    expect(readFileSync(zshrc, "utf8")).toBe('export EDITOR="vim"\n');

    // Fish shell writes `set -gx` to ~/.config/fish/config.fish and unsetup removes it cleanly.
    const fishEnv = { HOME: home, SHELL: "/usr/bin/fish", PATH: "" };
    const fishCfg = join(home, ".config", "fish", "config.fish");
    const fishRes = setupAntigravity({
      homeDir: home,
      env: fishEnv,
      hubUrl: "https://hub.example.com",
      slug: "antigravity",
      apiKey: "hk_fish_1234",
    });
    expect(fishRes.shellProfile).toBe(fishCfg);
    expect(readFileSync(fishCfg, "utf8")).toContain('set -gx GEMINI_API_KEY "hk_fish_1234"');
    expect(readFileSync(fishCfg, "utf8")).toContain('set -gx GOOGLE_GEMINI_BASE_URL "https://hub.example.com/p/antigravity"');
    unsetupAntigravity({ homeDir: home, env: fishEnv });
    expect(readFileSync(fishCfg, "utf8")).not.toContain("# >>> helm-hub >>>");
  });

  test("detectInstalledTools finds binaries on PATH and detects configured status", () => {
    const home = makeTempHome();
    const binDir = join(home, "fake-bin");
    const claudeBin = makeExecutable(binDir, "claude");
    const codexBin = makeExecutable(binDir, "codex");
    const env = { HOME: home, PATH: binDir };

    const before = detectInstalledTools({ homeDir: home, env });
    expect(before.find((t) => t.tool === "claude")).toMatchObject({ installed: true, path: claudeBin, configured: false });
    expect(before.find((t) => t.tool === "codex")).toMatchObject({ installed: true, path: codexBin, configured: false });
    expect(before.find((t) => t.tool === "antigravity")).toMatchObject({ installed: false, configured: false });

    setupClaude({ homeDir: home, env, hubUrl: "https://hub.test", slug: "claude", apiKey: "hk_1" });
    setupCodex({ homeDir: home, env, hubUrl: "https://hub.test", slug: "codex-work", apiKey: "hk_1" });

    const after = detectInstalledTools({ homeDir: home, env });
    expect(after.find((t) => t.tool === "claude")).toMatchObject({
      installed: true,
      configured: true,
      configuredUrl: "https://hub.test/p/claude",
      configuredSlug: "claude",
    });
    expect(after.find((t) => t.tool === "codex")).toMatchObject({
      installed: true,
      configured: true,
      configuredUrl: "https://hub.test/p/codex-work/v1",
      configuredSlug: "codex-work",
    });
  });
});

/* ----------------------------- 3. cli-hub.ts E2E against fake Hub ----------------------------- */

interface FakeHubState {
  providers: Array<{
    id: string;
    slug: string;
    name: string;
    type: "claude" | "codex" | "antigravity" | "openai_compatible";
    enabled: boolean;
    endpointUrl: string;
    protocol: string;
    models?: string[];
    accountCount: number;
    activeAccountCount: number;
  }>;
  createdPayloads: unknown[];
  oauthStartCalls: Array<{ slug: string; body: unknown }>;
  oauthCompleteCalls: Array<{ slug: string; body: unknown }>;
  nextCallbackPort: number;
  lastStatsAuth?: string | null;
}

function startFakeHubServer() {
  const state: FakeHubState = {
    providers: [
      {
        id: "prv_claude",
        slug: "claude",
        name: "Claude Max",
        type: "claude",
        enabled: true,
        endpointUrl: "",
        protocol: "anthropic",
        accountCount: 1,
        activeAccountCount: 1,
      },
      {
        id: "prv_codex",
        slug: "codex",
        name: "Codex Pro",
        type: "codex",
        enabled: true,
        endpointUrl: "",
        protocol: "openai-responses",
        accountCount: 1,
        activeAccountCount: 1,
      },
      {
        id: "prv_agy",
        slug: "antigravity",
        name: "Antigravity Pool",
        type: "antigravity",
        enabled: true,
        endpointUrl: "",
        protocol: "gemini",
        accountCount: 1,
        activeAccountCount: 1,
      },
    ],
    createdPayloads: [],
    oauthStartCalls: [],
    oauthCompleteCalls: [],
    nextCallbackPort: reserveFreePort(),
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      const token = auth?.replace(/^Bearer\s+/i, "") ?? "";

      if (!token || (token !== "hk_user_valid" && token !== "hka_admin_valid")) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }

      const origin = url.origin;
      const providersWithUrls = state.providers.map((p) => ({
        ...p,
        endpointUrl: `${origin}/p/${p.slug}`,
      }));

      if (req.method === "GET" && url.pathname === "/api/me") {
        if (token !== "hk_user_valid") return Response.json({ error: "User key required" }, { status: 403 });
        return Response.json({
          user: {
            id: "usr_1",
            email: "alice@acme.com",
            name: "Alice",
            role: "member",
            allowedProviders: [],
            limit5hUsd: 10,
            limitWeeklyUsd: 100,
          },
          limits: {
            window5h: {
              spentUsd: 2.5,
              limitUsd: 10,
              remainingUsd: 7.5,
              resetAt: "2026-12-26T12:30:00.000Z",
            },
            windowWeekly: {
              spentUsd: 18.75,
              limitUsd: 100,
              remainingUsd: 81.25,
              resetAt: "2026-12-30T10:00:00.000Z",
            },
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/api/session") {
        return Response.json(
          token === "hka_admin_valid"
            ? { role: "admin", authKind: "bootstrap_admin_key" }
            : { role: "member", authKind: "api_key", user: { id: "usr_1", email: "alice@acme.com", name: "Alice", role: "member" } },
        );
      }

      if (req.method === "GET" && url.pathname === "/api/providers") {
        return Response.json({ items: providersWithUrls });
      }

      if (req.method === "GET" && url.pathname === "/api/admin/providers/stats") {
        state.lastStatsAuth = token;
        if (token !== "hka_admin_valid") return Response.json({ error: "Admin required" }, { status: 403 });
        return Response.json({
          items: [
            {
              providerId: "prv_claude",
              slug: "claude",
              name: "Claude Max",
              type: "claude",
              enabled: true,
              accounts: [
                {
                  id: "acc_1",
                  label: "Work Max",
                  email: "max@acme.com",
                  planType: "max_20x",
                  disabled: false,
                  quota: {
                    planType: "max_20x",
                    status: "allowed",
                    windows: [
                      { name: "5h", label: "5h", usedPercent: 42, resetAt: "2026-12-26T12:15:00.000Z" },
                      { name: "7d", label: "7d", usedPercent: 18, resetAt: "2026-12-30T10:00:00.000Z" },
                    ],
                  },
                  quotaUpdatedAt: "2026-12-26T10:00:00.000Z",
                  lastError: null,
                },
              ],
            },
          ],
        });
      }

      if (req.method === "POST" && url.pathname === "/api/admin/providers") {
        if (token !== "hka_admin_valid") return Response.json({ error: "Admin required" }, { status: 403 });
        const body = (await req.json()) as {
          slug: string;
          name: string;
          type: "claude" | "codex" | "antigravity" | "openai_compatible";
          config?: { baseUrl?: string; apiKey?: string; models?: string[]; clientVariant?: string };
        };
        state.createdPayloads.push(body);
        const created = {
          id: `prv_${body.slug}`,
          slug: body.slug,
          name: body.name,
          type: body.type,
          enabled: true,
          endpointUrl: `${origin}/p/${body.slug}`,
          protocol: body.type === "openai_compatible" ? "openai" : body.type,
          models: body.config?.models,
          accountCount: 0,
          activeAccountCount: 0,
        };
        state.providers.push(created);
        return Response.json({ provider: created }, { status: 201 });
      }

      const startMatch = url.pathname.match(/^\/api\/admin\/providers\/([^/]+)\/oauth\/start$/);
      if (req.method === "POST" && startMatch) {
        if (token !== "hka_admin_valid") return Response.json({ error: "Admin required" }, { status: 403 });
        const slug = decodeURIComponent(startMatch[1]!);
        const body = await req.json();
        state.oauthStartCalls.push({ slug, body });
        const callbackPort = state.nextCallbackPort;
        const callbackPath = slug === "codex" ? "/auth/callback" : "/callback";
        return Response.json({
          sessionId: `sess_${slug}_1`,
          state: `state_${slug}_xyz`,
          authorizeUrl: `https://oauth.fake.test/authorize?slug=${slug}&state=state_${slug}_xyz`,
          redirectUri: `http://localhost:${callbackPort}${callbackPath}`,
          callbackPort,
          callbackPath,
          providerType: slug,
        });
      }

      const completeMatch = url.pathname.match(/^\/api\/admin\/providers\/([^/]+)\/oauth\/complete$/);
      if (req.method === "POST" && completeMatch) {
        if (token !== "hka_admin_valid") return Response.json({ error: "Admin required" }, { status: 403 });
        const slug = decodeURIComponent(completeMatch[1]!);
        const body = (await req.json()) as { label?: string };
        state.oauthCompleteCalls.push({ slug, body });
        return Response.json(
          {
            account: {
              id: `acc_${slug}_new`,
              label: body.label ?? "Primary",
              email: `${slug}@acme.com`,
              planType: slug === "claude" ? "max_20x" : "plus",
            },
          },
          { status: 201 },
        );
      }

      return Response.json({ error: `Not found: ${req.method} ${url.pathname}` }, { status: 404 });
    },
  });

  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, state };
}

function makeCliRunner(home: string, extra: Partial<HubCliDeps> = {}) {
  const binDir = join(home, "bin");
  makeExecutable(binDir, "claude");
  makeExecutable(binDir, "codex");
  makeExecutable(binDir, "agy");

  const run = async (args: string[], overrides: Partial<HubCliDeps> = {}) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runHubCli(args, {
      homeDir: home,
      dataDir: join(home, ".helm"),
      env: { HOME: home, PATH: binDir, SHELL: "/bin/zsh" },
      daemonUrl: null,
      now: () => new Date("2026-12-26T10:00:00.000Z"),
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      ...extra,
      ...overrides,
    });
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  };
  return { run, binDir };
}

describe("helm hub CLI end-to-end against fake Hub server", () => {
  test("login with an invite link makes a key for this computer, once", async () => {
    const { hub, memberKey, stop } = await startHub("alice@example.com");
    cleanups.push(stop);
    const home = makeTempHome(), { run } = makeCliRunner(home);
    const invite = async () => ((await (await fetch(`${hub.ctx.publicUrl}/api/me/invites`, { method: "POST", headers: { authorization: `Bearer ${memberKey}` } })).json()) as { invite: { url: string } }).invite.url;
    const link = await invite();
    const login = await run(["login", link]);
    expect([login.code, login.stdout]).toEqual([0, expect.stringContaining("alice@example.com")]);
    const { url, apiKey } = JSON.parse(readFileSync(hubCliCredentialsPath({ homeDir: home, dataDir: join(home, ".helm") }), "utf8"));
    expect(url).toBe(hub.ctx.publicUrl);
    expect(apiKey).toStartWith("hk_");
    expect(apiKey).not.toBe(memberKey);
    expect(login.stdout + login.stderr).not.toContain(apiKey);
    const again = await run(["login", link]);
    expect([again.code, again.stderr]).toEqual([1, expect.stringContaining("already used")]);
    // A shell without the quotes drops what comes after the #.
    expect((await run(["login", (await invite()).split("#")[0]!])).stderr).toContain("not complete");
  });

  test("login (user + admin key + local helmd sync), status, providers, --stats, provider add, setup, unsetup", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();

    // Fake local helmd RPC server to test best-effort daemon sync on login.
    const daemonRpcCalls: Array<{ method: string; params: unknown }> = [];
    const fakeDaemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.headers.get("authorization") !== "Bearer local_owner_tok") {
          return Response.json({ ok: false, error: { message: "unauthorized" } }, { status: 401 });
        }
        const body = (await req.json()) as { method: string; params: unknown };
        daemonRpcCalls.push({ method: body.method, params: body.params });
        return Response.json({ ok: true, result: { ok: true } });
      },
    });
    cleanups.push(() => fakeDaemon.stop(true));

    const { run } = makeCliRunner(home, {
      daemonUrl: `http://127.0.0.1:${fakeDaemon.port}`,
      daemonToken: "local_owner_tok",
    });

    // 1. Login with user key -> verifies /api/me, saves 0600 file, syncs to local helmd!
    const loginUser = await run(["login", "--url", hub.url, "--key", "hk_user_valid"]);
    expect(loginUser.code).toBe(0);
    expect(loginUser.stdout).toContain("Alice <alice@acme.com>");
    expect(loginUser.stdout).toContain("synced Hub configuration to local helmd");
    expect(daemonRpcCalls).toEqual([
      { method: "hub.configure", params: { config: { url: hub.url, enabled: true }, apiKey: "hk_user_valid" } },
    ]);

    const credsFile = hubCliCredentialsPath({ homeDir: home, dataDir: join(home, ".helm") });
    if (process.platform !== "win32") {
      expect(statSync(credsFile).mode & 0o777).toBe(0o600);
    }

    // 2. Login with bootstrap admin key (auto-detected hka_...) preserves existing user apiKey for same Hub URL!
    const loginAdmin = await run(["login", "--url", hub.url, "--key", "hka_admin_valid"]);
    expect(loginAdmin.code).toBe(0);
    expect(loginAdmin.stdout).toContain("bootstrap_admin_key");
    const savedCreds = JSON.parse(readFileSync(credsFile, "utf8"));
    expect(savedCreds.apiKey).toBe("hk_user_valid");
    expect(savedCreds.adminKey).toBe("hka_admin_valid");

    // 3. Status prints identity, 5h & weekly USD spend vs limits, providers, and local tools.
    const status = await run(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Alice <alice@acme.com>");
    expect(status.stdout).toContain("$2.50 / $10.00 ($7.50 left)");
    expect(status.stdout).toContain("resets in 2h 30m");
    expect(status.stdout).toContain("$18.75 / $100.00 ($81.25 left)");
    expect(status.stdout).toContain(`${hub.url}/p/claude`);
    expect(status.stdout).toContain("claude");
    expect(status.stdout).toContain("not configured");

    // 4. Providers list & --stats quota utilization bars.
    const provs = await run(["providers"]);
    expect(provs.code).toBe(0);
    expect(provs.stdout).toContain(`${hub.url}/p/claude`);
    expect(provs.stdout).toContain(`${hub.url}/p/codex`);
    expect(provs.stdout).toContain(`${hub.url}/p/antigravity`);

    const stats = await run(["providers", "--stats"]);
    expect(stats.code).toBe(0);
    expect(hub.state.lastStatsAuth).toBe("hka_admin_valid");
    expect(stats.stdout).toContain("max@acme.com (max_20x) [active]");
    expect(stats.stdout).toContain(renderQuotaBar(42));
    expect(stats.stdout).toContain(renderQuotaBar(18));

    // 5. Provider add creates openai_compatible provider via POST /api/admin/providers.
    const addRes = await run([
      "provider",
      "add",
      "openai_compatible",
      "groq-fast",
      "--name",
      "Groq Fast",
      "--base-url",
      "https://api.groq.com/openai/v1",
      "--api-key",
      "gsk_secret",
      "--models",
      "llama-3.3-70b,mixtral",
    ]);
    expect(addRes.code).toBe(0);
    expect(addRes.stdout).toContain(`${hub.url}/p/groq-fast`);
    expect(hub.state.createdPayloads).toEqual([
      {
        slug: "groq-fast",
        name: "Groq Fast",
        type: "openai_compatible",
        config: {
          baseUrl: "https://api.groq.com/openai/v1",
          apiKey: "gsk_secret",
          models: ["llama-3.3-70b", "mixtral"],
        },
      },
    ]);

    // 6. Setup all (--dry-run first, then default setup which updates shell profile + prints reload hint)
    //    and setup openai with --no-shell opt-out.
    const drySetup = await run(["setup", "all", "--dry-run"]);
    expect(drySetup.code).toBe(0);
    expect(drySetup.stdout).toContain("[dry-run] claude ->");
    expect(drySetup.stdout).toContain("[dry-run] codex ->");
    expect(drySetup.stdout).toContain("[dry-run] antigravity ->");
    expect(drySetup.stdout).not.toContain("Next: run 'source");
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);

    const realSetup = await run(["setup", "all"]);
    expect(realSetup.code).toBe(0);
    expect(realSetup.stdout).toContain(`claude -> ${hub.url}/p/claude`);
    expect(realSetup.stdout).toContain(`codex -> ${hub.url}/p/codex/v1`);
    expect(realSetup.stdout).toContain(`antigravity -> ${hub.url}/p/antigravity`);
    expect(realSetup.stdout).toContain("Next: run 'source ~/.zshrc' (or open a new shell)");
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toContain("# >>> helm-hub >>>");

    // --no-shell opts out of shell profile edits and prints raw exports instead.
    const openaiNoShell = await run(["setup", "openai", "--provider", "groq-fast", "--no-shell"]);
    expect(openaiNoShell.code).toBe(0);
    expect(openaiNoShell.stdout).toContain(`export OPENAI_BASE_URL="${hub.url}/p/groq-fast/v1"`);
    expect(openaiNoShell.stdout).toContain('export OPENAI_API_KEY="hk_user_valid"');
    expect(openaiNoShell.stdout).not.toContain("Next: run 'source");
    expect(readFileSync(join(home, ".zshrc"), "utf8")).not.toContain("# >>> helm-hub-openai >>>");

    // Default openai setup (without --no-shell) persists to ~/.zshrc and prints source hint.
    const openaiDefault = await run(["setup", "openai", "--provider", "groq-fast"]);
    expect(openaiDefault.code).toBe(0);
    expect(openaiDefault.stdout).toContain("Next: run 'source ~/.zshrc'");
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toContain("# >>> helm-hub-openai >>>");

    // Status now reflects configured local CLIs AND notes missing agy shell env in this session.
    const statusAfter = await run(["status"]);
    expect(statusAfter.code).toBe(0);
    expect(statusAfter.stdout).toContain(`configured -> ${hub.url}/p/claude`);
    expect(statusAfter.stdout).toContain(`configured -> ${hub.url}/p/codex/v1`);
    expect(statusAfter.stdout).toContain(`configured -> ${hub.url}/p/antigravity`);
    expect(statusAfter.stdout).toContain("env not loaded in this shell — run 'source ~/.zshrc'");

    // Once GEMINI_API_KEY & GOOGLE_GEMINI_BASE_URL are loaded in env, status omits the reload note.
    const statusLoaded = await run(["status"], {
      env: {
        HOME: home,
        PATH: join(home, "bin"),
        SHELL: "/bin/zsh",
        GEMINI_API_KEY: "hk_user_valid",
        GOOGLE_GEMINI_BASE_URL: `${hub.url}/p/antigravity`,
      },
    });
    expect(statusLoaded.code).toBe(0);
    expect(statusLoaded.stdout).not.toContain("env not loaded in this shell");

    // 7. Unsetup all cleanly restores everything.
    const unsetup = await run(["unsetup", "all"]);
    expect(unsetup.code).toBe(0);
    expect(unsetup.stdout).toContain("Unconfigured claude");
    expect(unsetup.stdout).toContain("Unconfigured codex");
    expect(unsetup.stdout).toContain("Unconfigured antigravity");
    expect(readFileSync(join(home, ".zshrc"), "utf8")).not.toContain("# >>> helm-hub >>>");
  });

  test("helm hub auth captures real loopback OAuth callback and completes on Hub", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();
    const { run } = makeCliRunner(home);

    expect((await run(["login", "--url", hub.url, "--key", "hka_admin_valid"])).code).toBe(0);

    let callbackStatus = 0;
    let callbackBody = "";
    const authRes = await run(["auth", "claude", "--label", "Work Max"], {
      oauthTimeoutMs: 5000,
      promptLine: async () => {
        throw new Error("unexpected manual paste fallback");
      },
      openBrowser: async (authorizeUrl) => {
        expect(authorizeUrl).toContain("slug=claude");
        // Simulate browser completing OAuth and redirecting to local loopback callback.
        const cbUrl = `http://127.0.0.1:${hub.state.nextCallbackPort}/callback?code=oauth_code_abc&state=state_claude_xyz`;
        const res = await fetch(cbUrl);
        callbackStatus = res.status;
        callbackBody = await res.text();
        return true;
      },
    });

    expect(authRes.code).toBe(0);
    expect(callbackStatus).toBe(200);
    expect(callbackBody).toContain("Helm Hub OAuth Connected");
    expect(authRes.stdout).toContain("Connected OAuth account for 'claude': claude@acme.com (max_20x)");
    expect(hub.state.oauthStartCalls).toEqual([{ slug: "claude", body: { label: "Work Max" } }]);
    expect(hub.state.oauthCompleteCalls).toHaveLength(1);
    expect(hub.state.oauthCompleteCalls[0]).toMatchObject({
      slug: "claude",
      body: {
        sessionId: "sess_claude_1",
        code: "oauth_code_abc",
        state: "state_claude_xyz",
        label: "Work Max",
      },
    });
  });

  test("helm hub auth --no-browser supports manual code#state paste fallback", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();
    const { run } = makeCliRunner(home);

    expect((await run(["login", "--url", hub.url, "--key", "hka_admin_valid"])).code).toBe(0);

    const authRes = await run(["auth", "codex", "--no-browser", "--label", "Team Codex"], {
      promptLine: async () => "manual_code_777#state_codex_xyz",
    });

    expect(authRes.code).toBe(0);
    expect(authRes.stdout).toContain("Connected OAuth account for 'codex': codex@acme.com (plus)");
    expect(hub.state.oauthCompleteCalls).toEqual([
      {
        slug: "codex",
        body: {
          sessionId: "sess_codex_1",
          code: "manual_code_777",
          state: "state_codex_xyz",
          label: "Team Codex",
        },
      },
    ]);
  });

  test("helm hub auth rejects missing or mismatched OAuth state on loopback callback and never fabricates state on manual paste", async () => {
    // Unit checks on parseManualCallbackInput: never fabricates a state when absent.
    expect(parseManualCallbackInput("bare_code_only")).toEqual({ code: "bare_code_only" });
    expect(parseManualCallbackInput("code_without_state#")).toEqual({ code: "code_without_state" });
    expect(parseManualCallbackInput("?code=query_only")).toEqual({ code: "query_only" });
    expect(parseManualCallbackInput("code_1#state_1")).toEqual({ code: "code_1", state: "state_1" });
    expect(parseManualCallbackInput("http://localhost:54545/callback?code=c")).toEqual({
      callbackUrl: "http://localhost:54545/callback?code=c",
    });

    const hub = startFakeHubServer();
    const home = makeTempHome();
    const { run } = makeCliRunner(home);
    expect((await run(["login", "--url", hub.url, "--key", "hka_admin_valid"])).code).toBe(0);

    // Loopback listener rejects missing state and mismatched state with HTTP 400, then accepts valid state.
    let missingStateStatus = 0;
    let wrongStateStatus = 0;
    let validStatus = 0;
    const authRes = await run(["auth", "claude"], {
      oauthTimeoutMs: 5000,
      promptLine: async () => {
        throw new Error("unexpected manual paste fallback");
      },
      openBrowser: async () => {
        const base = `http://127.0.0.1:${hub.state.nextCallbackPort}/callback`;
        missingStateStatus = (await fetch(`${base}?code=evil_no_state`)).status;
        wrongStateStatus = (await fetch(`${base}?code=evil_wrong_state&state=wrong_state`)).status;
        validStatus = (await fetch(`${base}?code=good_code&state=state_claude_xyz`)).status;
        return true;
      },
    });
    expect(missingStateStatus).toBe(400);
    expect(wrongStateStatus).toBe(400);
    expect(validStatus).toBe(200);
    expect(authRes.code).toBe(0);
    expect(hub.state.oauthCompleteCalls[0]).toMatchObject({
      slug: "claude",
      body: { sessionId: "sess_claude_1", code: "good_code", state: "state_claude_xyz" },
    });

    // Manual paste with bare code does NOT fabricate state in /oauth/complete request body.
    const manualRes = await run(["auth", "codex", "--no-browser"], {
      promptLine: async () => "bare_manual_code",
    });
    expect(manualRes.code).toBe(0);
    expect(hub.state.oauthCompleteCalls[1]).toEqual({
      slug: "codex",
      body: { sessionId: "sess_codex_1", code: "bare_manual_code" },
    });
  });

  test("helm hub auth falls back to manual callback paste when loopback port is busy", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();
    const { run } = makeCliRunner(home);

    // Occupy the callback port before running `helm hub auth`.
    const blocker = Bun.serve({ hostname: "127.0.0.1", port: hub.state.nextCallbackPort, fetch: () => new Response("busy") });
    cleanups.push(() => blocker.stop(true));

    expect((await run(["login", "--url", hub.url, "--key", "hka_admin_valid"])).code).toBe(0);

    const authRes = await run(["auth", "claude"], {
      oauthTimeoutMs: 80,
      promptLine: async () => `http://localhost:${hub.state.nextCallbackPort}/callback?code=busy_code&state=state_claude_xyz`,
    });

    expect(authRes.code).toBe(0);
    expect(authRes.stdout).toContain("falling back to manual paste");
    expect(authRes.stdout).toContain("Connected OAuth account for 'claude': claude@acme.com (max_20x)");
    expect(hub.state.oauthCompleteCalls[0]).toMatchObject({
      slug: "claude",
      body: {
        sessionId: "sess_claude_1",
        callbackUrl: `http://localhost:${hub.state.nextCallbackPort}/callback?code=busy_code&state=state_claude_xyz`,
      },
    });
    // A busy port must not leave a leaked loopback callback timer that later rejects an unawaited promise.
    let leaked: unknown;
    const onUnhandled = (reason: unknown) => { leaked = reason; };
    process.on("unhandledRejection", onUnhandled);
    try {
      await Bun.sleep(150);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(leaked).toBeUndefined();
  });

  test("helm hub auth clears its loopback timeout when opening the browser fails", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();
    const { run } = makeCliRunner(home);
    expect((await run(["login", "--url", hub.url, "--key", "hka_admin_valid"])).code).toBe(0);

    const authRes = await run(["auth", "claude"], {
      oauthTimeoutMs: 80,
      openBrowser: async () => {
        throw new Error("browser launch failed");
      },
    });
    expect(authRes.code).toBe(1);
    expect(authRes.stderr).toContain("browser launch failed");

    let leaked: unknown;
    const onUnhandled = (reason: unknown) => { leaked = reason; };
    process.on("unhandledRejection", onUnhandled);
    try {
      await Bun.sleep(150);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(leaked).toBeUndefined();
  });

  test("helm hub setup rejects bootstrap admin-only credentials with a helpful error", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();
    const { run } = makeCliRunner(home);

    expect((await run(["login", "--url", hub.url, "--key", "hka_admin_valid"])).code).toBe(0);
    const setupRes = await run(["setup", "claude"]);
    expect(setupRes.code).toBe(1);
    expect(setupRes.stderr).toContain("user API key (hk_...)");
  });

  test("falls back to local helmd config + secrets.json when hub-cli.json is absent", async () => {
    const hub = startFakeHubServer();
    const home = makeTempHome();
    const dataDir = join(home, ".helm");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "secrets.json"), JSON.stringify({ hub_api_key: "hk_user_valid" }), { mode: 0o600 });

    const fakeDaemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        return Response.json({
          ok: true,
          result: {
            url: hub.url,
            config: { url: hub.url, apiKeyRef: "secret:hub_api_key", enabled: true },
          },
        });
      },
    });
    cleanups.push(() => fakeDaemon.stop(true));

    const { run } = makeCliRunner(home, {
      daemonUrl: `http://127.0.0.1:${fakeDaemon.port}`,
      daemonToken: "local_tok",
    });

    const status = await run(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`Helm Hub: ${hub.url}`);
    expect(status.stdout).toContain("Alice <alice@acme.com>");
  });
});

test("a Hub named in HELM_HUB_URL never gets a key saved for another Hub", async () => {
  const home = makeTempHome();
  const env = { HOME: home, HELM_HUB_URL: "https://typed.example" };
  const load = (extra: Record<string, string> = {}) => loadHubCliCredentials({ homeDir: home, dataDir: join(home, ".helm"), env: { ...env, ...extra }, daemonUrl: null });
  mkdirSync(join(home, ".helm"), { recursive: true });

  // Saved by `helm hub login`.
  saveHubCliCredentials({ url: "https://hub.test", apiKey: "hk_saved", adminKey: "hka_saved", updatedAt: "" }, { homeDir: home, dataDir: join(home, ".helm") });
  expect(await load()).toBeNull();
  expect(await load({ HELM_HUB_API_KEY: "hk_env" })).toMatchObject({ url: "https://typed.example", apiKey: "hk_env" });
  expect((await load({ HELM_HUB_API_KEY: "hk_env" }))?.adminKey).toBeUndefined();
  expect(await load({ HELM_HUB_URL: "https://hub.test/" })).toMatchObject({ apiKey: "hk_saved", adminKey: "hka_saved" });

  // Saved in Helm's settings.
  rmSync(hubCliCredentialsPath({ homeDir: home, dataDir: join(home, ".helm") }));
  writeFileSync(join(home, ".helm", "secrets.json"), JSON.stringify({ hub_api_key: "hk_helm" }), { mode: 0o600 });
  const db = new Database(join(home, ".helm", "helm.db"));
  db.run("CREATE TABLE settings (key TEXT, value_json TEXT)");
  db.run("INSERT INTO settings VALUES (?, ?)", [HUB_SETTING_KEY, JSON.stringify({ url: "https://hub.test", apiKeyRef: "secret:hub_api_key" })]);
  db.close();
  expect(await load()).toBeNull();
  expect(await load({ HELM_HUB_URL: "https://hub.test" })).toMatchObject({ url: "https://hub.test", apiKey: "hk_helm" });
});

test("helm hub adds API keys, picks the kind used first and sets a user's accounts on a real Hub", async () => {
  const home = makeTempHome();
  const hub = createHubServer({ dataDir: join(home, "hub"), env: {}, log: () => {}, fetch: async () => Response.json({}) });
  hub.listen(0);
  cleanups.push(() => void hub.close());
  const { run } = makeCliRunner(home, { env: { HOME: home, HELM_HUB_URL: hub.ctx.publicUrl, HELM_HUB_ADMIN_KEY: hub.adminKey } });
  const key = "sk-ant-api03-company-key";
  const user = hub.store.createUser({ email: "dev@example.com", name: "Dev", role: "member", allowedProviders: [], monthlyTokenLimit: null });

  // Pooled types have no custom slug; a key on the command line would stay in the shell's history.
  expect((await run(["provider", "add", "claude", "team"])).stderr).toContain("one shared pool at /p/claude");
  expect((await run(["provider", "add", "claude", "--api-key", key])).stderr).toContain("helm hub add-key claude");
  expect((await run(["provider", "add", "claude"])).stdout).toContain("helm hub add-key claude (API key)");
  expect((await run(["add-key", "claude", key])).stderr).toContain("Do not put the API key on the command line");
  expect(hub.store.listProviderAccounts(hub.store.getProvider("claude")!.id)).toEqual([]);

  const added = await run(["add-key", "claude", "--label", "Company"], { promptSecret: async () => key });
  expect(added).toMatchObject({ code: 0, stdout: "Added API key 'Company' to 'claude'. It is not shown again." });
  expect(hub.store.listProviderAccounts(hub.store.getProvider("claude")!.id)).toMatchObject([{ kind: "api_key", label: "Company", accessToken: key }]);

  // Setup targets the single pooled /p/<type> provider and rejects custom --provider slugs for pooled types.
  hub.store.createProvider({ slug: "codex", name: "Codex", type: "codex" });
  expect((await run(["add-key", "codex"], { promptSecret: async () => "sk-proj-company" })).code).toBe(0);
  const memberCli = makeCliRunner(home, { env: { HOME: home, HELM_HUB_URL: hub.ctx.publicUrl, HELM_HUB_API_KEY: await makeMember(hub, { email: "eve@example.com" }) } });
  const { stdout: setup } = await memberCli.run(["setup", "codex", "--dry-run"]);
  expect(setup).toContain(`codex -> ${hub.ctx.publicUrl}/p/codex/v1 (provider: codex)`);
  expect(await memberCli.run(["setup", "codex", "--provider", "codex-other", "--dry-run"])).toMatchObject({ code: 1, stderr: expect.stringContaining("one shared pool") });

  // An admin with restricted allowedProviders must never get `helm hub setup` pointed at a disallowed provider.
  const restrictedKey = await makeMember(hub, { email: "ops@example.com", name: "Ops", role: "admin" });
  const restrictedAdmin = hub.store.getUserByEmail("ops@example.com")!;
  hub.store.updateUser(restrictedAdmin.id, { allowedProviders: ["claude"] });
  const opsCli = makeCliRunner(home, { env: { HOME: home, HELM_HUB_URL: hub.ctx.publicUrl, HELM_HUB_API_KEY: restrictedKey } });
  expect(await opsCli.run(["setup", "codex", "--dry-run"])).toMatchObject({ code: 1, stderr: expect.stringContaining("No enabled 'codex' provider") });
  hub.store.updateUser(restrictedAdmin.id, { allowedProviders: ["codex"] });
  hub.store.updateProvider("codex", { enabled: false });
  expect(await opsCli.run(["setup", "codex", "--dry-run"])).toMatchObject({ code: 1, stderr: expect.stringContaining("No enabled 'codex' provider") });
  hub.store.updateProvider("codex", { enabled: true });

  const stats = await run(["providers", "--stats"]);
  expect(stats.stdout).toContain("Company (API key) [active]");
  expect(stats.stdout).not.toContain(key);

  expect((await run(["provider", "first", "claude", "api_key"])).code).toBe(0);
  expect(hub.store.getProvider("claude")!.config.firstKind).toBe("api_key");
  expect((await run(["provider", "first", "claude", "both"])).code).toBe(1);
  expect((await run(["user", "accounts", "Dev@example.com", "api_key"])).stdout).toBe("dev@example.com may now use API keys only");
  expect(hub.store.getUser(user.id)!.accountAccess).toBe("api_key");
  expect((await run(["user", "accounts", "nobody@example.com", "any"])).stderr).toContain("No user with the email");
});
