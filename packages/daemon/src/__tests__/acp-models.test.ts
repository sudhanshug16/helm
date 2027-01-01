import { afterAll, describe, expect, test } from "bun:test";
import { AcpModelsResult, CODEX_KNOWN_MODELS } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpModelRegistry, parseAcpModels, toReasoningEffort, type AcpModelRegistryOptions } from "../acp/models";
import { cleanupDirs, startDaemon, until, ownAccess } from "./helpers";

const AGENT = join(import.meta.dir, "fixtures", "mock-acp-models-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-acp-models-"));
const probeCwd = join(work, "probe");
let n = 0;

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
  cleanupDirs();
});

function registry(env: Record<string, string> = {}, extra: Partial<AcpModelRegistryOptions> = {}) {
  const log = join(work, `spawns-${++n}.log`);
  const reg = new AcpModelRegistry({
    access: ownAccess({ PATH: process.env.PATH ?? "", HOME: work, MOCK_MODELS_LOG: log, HELM_OWNER_TOKEN: "must-not-leak", HELM_API_KEY: "nope", ...env }),
    clientVersion: "test",
    probeCwd,
    ...extra,
  });
  const spawns = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { reg, spawns };
}
const q = { preset: "custom" as const, command: process.execPath, args: [AGENT] };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("parseAcpModels", () => {
  test("maps harness effort values onto ReasoningEffort", () => {
    expect(toReasoningEffort("off")).toBe("none");
    expect(toReasoningEffort("Disabled")).toBe("none");
    expect(toReasoningEffort("extra")).toBe("xhigh");
    expect(toReasoningEffort("HIGH")).toBe("high");
    expect(toReasoningEffort("max")).toBe("max");
    expect(toReasoningEffort("ultra-galaxy")).toBeUndefined();
    expect(toReasoningEffort(42)).toBeUndefined();
  });

  test("empty / missing session results parse to nothing (no codex augmentation elsewhere)", () => {
    expect(parseAcpModels("opencode", undefined)).toEqual({ models: [], efforts: [] });
    expect(parseAcpModels("codex-acp", undefined).models.map((m) => m.id)).toEqual(CODEX_KNOWN_MODELS.map((m) => m.id));
  });
});

describe("AcpModelRegistry", () => {
  test("probes configOptions (grouped models, thought_level efforts) in a clean temp dir with no MCP servers or Helm secrets", async () => {
    const { reg, spawns } = registry();
    const r = await reg.get(q);
    expect(AcpModelsResult.parse(r)).toEqual(r);
    expect(r.source).toBe("acp_probe");
    expect(r.models).toEqual([
      { id: "gemini-4-neon", name: "Gemini 4 Neon" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", description: "Deep reasoning" },
      { id: "gemini-3-flash", name: "gemini-3-flash" },
    ]);
    expect(r.defaultModelId).toBe("gemini-4-neon");
    expect(r.efforts).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(r.defaultEffort).toBe("medium");
    const [spawn] = spawns();
    expect(spawn.cwd).toBe(probeCwd);
    expect(spawn.paramsCwd).toBe(probeCwd);
    expect(spawn.mcpServers).toEqual([]);
    expect(spawn.leaked).toEqual([]);
    await until(() => !alive(spawn.pid), 4000);
  });

  test("falls back to legacy models.availableModels when configOptions has no model option", async () => {
    const { reg } = registry({ MOCK_MODELS_MODE: "legacy" });
    const r = await reg.get(q);
    expect(r.models).toEqual([
      { id: "legacy-pro", name: "Legacy Pro", description: "the big one" },
      { id: "legacy-lite", name: "legacy-lite" },
    ]);
    expect(r.defaultModelId).toBe("legacy-pro");
    expect(r.efforts).toEqual([]);
    expect(r.defaultEffort).toBeUndefined();
  });

  test("codex-acp: known flagship models are appended to an older bundled list", async () => {
    const { reg } = registry({ MOCK_MODELS_MODE: "codex-old" });
    const r = await reg.get({ ...q, preset: "codex-acp" });
    expect(r.models.map((m) => m.id)).toEqual(["gpt-5-codex", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]);
    // The harness's own name for a model it already lists wins.
    expect(r.models.find((m) => m.id === "gpt-6-luna")?.name).toBe("GPT-6 Luna (bundled)");
    expect(r.efforts).toEqual(["low", "medium", "high"]);
    expect(r.defaultModelId).toBe("gpt-6-luna");
  });

  test("caches for the TTL (source: cached), refresh re-probes, keys include command + args", async () => {
    const { reg, spawns } = registry();
    const first = await reg.get(q);
    const second = await reg.get(q);
    expect(first.source).toBe("acp_probe");
    expect(second.source).toBe("cached");
    expect(second.models).toEqual(first.models);
    expect(reg.probes).toBe(1);
    const fresh = await reg.get({ ...q, refresh: true });
    expect(fresh.source).toBe("acp_probe");
    expect(reg.probes).toBe(2);
    await reg.get({ ...q, args: [AGENT, "--other"] });
    expect(reg.probes).toBe(3);
    expect(spawns().length).toBe(3);
    expect(AcpModelRegistry.key(q)).toBe(JSON.stringify(["custom", process.execPath, [AGENT]]));
  });

  test("expired cache entries are re-probed", async () => {
    const { reg } = registry({}, { ttlMs: 0 });
    await reg.get(q);
    expect((await reg.get(q)).source).toBe("acp_probe");
    expect(reg.probes).toBe(2);
  });

  test("concurrent requests for the same harness share one in-flight probe", async () => {
    const { reg, spawns } = registry({ MOCK_MODELS_DELAY: "300" });
    const results = await Promise.all([reg.get(q), reg.get(q), reg.get(q)]);
    expect(reg.probes).toBe(1);
    expect(spawns().length).toBe(1);
    expect(new Set(results.map((r) => r.fetchedAt)).size).toBe(1);
  });

  test("sign-in required → catalog fallback with a note (never throws)", async () => {
    const { reg } = registry({ MOCK_MODELS_MODE: "auth" });
    const r = await reg.get(q);
    expect(r.source).toBe("catalog");
    expect(r.models).toEqual([]);
    expect(r.note).toContain("sign in");
  });

  test("timeout → catalog fallback, and the hung harness is killed", async () => {
    // A shell script starts in milliseconds; the Bun mock could be killed before it got as far as recording its pid.
    const hang = `read -r init; id=\${init#*'"id":'}; id=\${id%%[!0-9]*}
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}\\n' "$id"
      read -r session_new; printf '{"pid":%s,"request":%s}\\n' $$ "$session_new" >> "$MOCK_MODELS_LOG"
      exec sleep 60`;
    const { reg, spawns } = registry({}, { timeoutMs: 500 });
    const started = Date.now();
    const r = await reg.get({ preset: "custom", command: "/bin/sh", args: ["-c", hang] });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(r.source).toBe("catalog");
    expect(r.note).toContain("timed out");
    const [spawn] = spawns();
    expect(spawn.request.method).toBe("session/new");
    await until(() => !alive(spawn.pid), 4000);
  });

  test("missing binary / crashing harness → catalog fallback; codex-acp still offers known models", async () => {
    const missing = await registry().reg.get({ preset: "custom", command: join(work, "nope-not-here") });
    expect(missing.source).toBe("catalog");
    expect(missing.note).toBeTruthy();
    const crash = await registry({ MOCK_MODELS_MODE: "crash" }).reg.get(q);
    expect(crash.source).toBe("catalog");
    expect(crash.note).toContain("exited");
    // A stub `npx` first on PATH: the real one (found in /usr/local/bin on CI) would download the adapter from npm.
    const npxBin = join(work, "npx-bin");
    mkdirSync(npxBin, { recursive: true });
    writeFileSync(join(npxBin, "npx"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const codex = await registry({ PATH: npxBin }).reg.get({ preset: "codex-acp" });
    expect(codex.source).toBe("catalog");
    expect(codex.models.map((m) => m.id)).toContain("gpt-6.2-sol");
  });

  test("failed probes are cached briefly, refresh retries", async () => {
    const { reg } = registry({ MOCK_MODELS_MODE: "auth" });
    await reg.get(q);
    await reg.get(q);
    expect(reg.probes).toBe(1);
    await reg.get({ ...q, refresh: true });
    expect(reg.probes).toBe(2);
  });
});

describe("native CLI model discovery", () => {
  const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
  const bin = join(work, "native-bin");
  const codexLog = join(work, "native-codex.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${MOCK_CODEX}" "$@"\n`);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.341 (Claude Code)";;\n  --help) printf 'Options:\\n  --effort <level>  Effort level (low, medium, high)\\n';;\n  *) exit 1;;\nesac\n`,
  );
  chmodSync(join(bin, "codex"), 0o755);
  chmodSync(join(bin, "claude"), 0o755);
  const env = { PATH: bin, MOCK_CODEX_LOG: codexLog };

  test("codex-acp → installed `codex app-server` model/list, live models only (no stale catalog guesses)", async () => {
    const { reg } = registry(env);
    const r = await reg.get({ preset: "codex-acp" });
    expect(r.source).toBe("acp_probe");
    expect(r.models.map((m) => m.id)).toEqual(["mock-large", "mock-small", "mock-xl"]);
    expect(r).toMatchObject({ defaultModelId: "mock-large", defaultEffort: "high" });
    const methods = readFileSync(codexLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((f) => f.dir === "in").map((f) => f.m.method);
    expect(methods).toContain("model/list");
    expect(methods).not.toContain("session/new");
  });

  test("claude-acp → installed `claude` CLI (aliases + Anthropic models, efforts from --help)", async () => {
    const { reg, spawns } = registry({ ...env, MOCK_MODELS_MODE: "codex-old" });
    const r = await reg.get({ preset: "claude-acp" });
    expect(r.source).toBe("acp_probe");
    expect(r.models.map((m) => m.id)).toEqual(expect.arrayContaining(["opus", "sonnet", "claude-opus-5-5"]));
    expect(r.efforts).toEqual(["low", "medium", "high"]);
    expect(spawns()).toEqual([]);
  });

  test("an explicit custom command still probes over ACP session/new, even with the native CLI installed", async () => {
    const { reg, spawns } = registry({ ...env, MOCK_MODELS_MODE: "codex-old" });
    const r = await reg.get({ preset: "codex-acp", command: process.execPath, args: [AGENT] });
    expect(spawns().length).toBe(1);
    expect(r.models.map((m) => m.id)).toEqual(["gpt-5-codex", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]);
  });

  test("a failing native probe falls back to the catalog with a note", async () => {
    writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 3\n");
    const codex = await registry({ PATH: bin }).reg.get({ preset: "codex-acp" });
    expect(codex.source).toBe("catalog");
    expect(codex.note).toBeTruthy();
    expect(codex.models.map((m) => m.id)).toContain("gpt-6.2-sol");
  });
});

describe("acp.models RPC", () => {
  test("is a daemon system method returning AcpModelsResult", async () => {
    const t = await startDaemon({ env: { PATH: process.env.PATH ?? "", HOME: work, MOCK_MODELS_MODE: "legacy" } });
    try {
      const first = await t.rpc("acp.models", q);
      expect(first.source).toBe("acp_probe");
      expect(first.models.map((m: { id: string }) => m.id)).toEqual(["legacy-pro", "legacy-lite"]);
      expect((await t.rpc("acp.models", q)).source).toBe("cached");
      expect((await t.rpc("acp.models", { ...q, refresh: true })).source).toBe("acp_probe");
      const bad = await t.rpcRaw("acp.models", { preset: "nope" });
      expect(bad.body.ok).toBe(false);
      expect(bad.body.error.code).toBe("bad_request");
    } finally {
      await t.stop();
    }
  });
});
