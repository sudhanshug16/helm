import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonSystemMethods, PodDiagnosticsBundle, RotatingDiagLog } from "@helm/protocol";
import { createHelmDaemon } from "../server";
import { createDaemonDiagLog, teeDiagLogger } from "../util/diag-log";
import { silentLogger, type Logger } from "../util/log";
import { OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

describe("system.diagnostics_bundle", () => {
  test("returns pod facts plus redacted diagnostic entries tagged by area", async () => {
    const t: TestDaemon = await startDaemon();
    cleanups.push(() => t.stop());
    t.daemon.logger.warn("mcp tool call failed", {
      area: "mcp", serverId: "github", tool: "search", error: "401 from https://api.github.com/search?q=secret&access_token=ghp_ABCDEFGHIJKLMNOPQRST",
      prompt: "summarize my private notes", authorization: "Bearer sk-live-abcdefghijklmnop",
    });
    t.daemon.logger.info("claude turn exited", { area: "harness", harness: "claude", code: 1, durationMs: 1234, transcript: "hello" });
    t.daemon.logger.info("untagged line from /Users/alice/project", { cwd: "/home/alice/code" });
    t.daemon.logger.debug("debug lines stay out of the diagnostic log");

    const raw = await t.rpc("system.diagnostics_bundle", { limit: 50 });
    const bundle = DaemonSystemMethods["system.diagnostics_bundle"].output.parse(raw);
    expect(PodDiagnosticsBundle.safeParse(bundle).success).toBe(true);
    expect(bundle.podId).toBe(t.daemon.core.podId);
    expect(bundle.version.length).toBeGreaterThan(0);
    expect(bundle.platform).toBe(process.platform);
    expect(bundle.runtime).toMatch(/^(bun|node) /);
    expect(bundle.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(bundle.logDir).toBeNull(); // `:memory:` test pods keep diagnostics in memory

    const text = JSON.stringify(bundle.entries);
    for (const leak of ["ghp_ABCDEFGHIJKLMNOPQRST", "q=secret", "private notes", "sk-live-abcdefghijklmnop", "alice", "debug lines"]) {
      expect(text).not.toContain(leak);
    }
    const mcp = bundle.entries.find((entry) => entry.msg === "mcp tool call failed");
    expect(mcp).toMatchObject({ level: "warn", area: "mcp", data: { serverId: "github", tool: "search", prompt: "[redacted 26 chars]" } });
    expect(String(mcp?.data?.error)).toContain("https://api.github.com/search?[redacted]");
    expect(bundle.entries.find((entry) => entry.msg === "claude turn exited")).toMatchObject({ area: "harness", data: { code: 1, durationMs: 1234, transcript: "[redacted 5 chars]" } });
    expect(bundle.entries.find((entry) => entry.msg.startsWith("untagged line"))).toMatchObject({ area: "app", msg: "untagged line from /Users/<user>/project", data: { cwd: "/home/<user>/code" } });
    expect(bundle.entries.some((entry) => entry.msg === "helmd listening")).toBe(true);

    // `limit` bounds the tail; the default input is accepted too.
    expect((await t.rpc("system.diagnostics_bundle", { limit: 1 })).entries).toHaveLength(1);
    expect(Array.isArray((await t.rpc("system.diagnostics_bundle")).entries)).toBe(true);
    // The existing pod health check is untouched.
    expect(DaemonSystemMethods["system.diagnostics"].output.safeParse(await t.rpc("system.diagnostics")).success).toBe(true);
  });

  test("requires the owner token like every other system method", async () => {
    const t = await startDaemon({ config: { allowLoopbackNoAuth: false } });
    cleanups.push(() => t.stop());
    expect((await t.rpcRaw("system.diagnostics_bundle", {})).status).toBe(401);
    const authed = await t.rpcRaw("system.diagnostics_bundle", {}, { authorization: `Bearer ${OWNER_TOKEN}` });
    expect(authed.status).toBe(200);
    expect(authed.body.ok).toBe(true);
  });

  test("a persistent pod writes helmd.jsonl under <dataDir>/logs", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helmd-diag-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const daemon = await createHelmDaemon({
      logger: silentLogger, background: false, env: {},
      playwrightLoader: () => Promise.reject(new Error("no playwright")),
      config: { host: "127.0.0.1", port: 0, dataDir, dbPath: join(dataDir, "helm.db"), tailscale: false, ownerToken: OWNER_TOKEN },
    });
    cleanups.push(() => daemon.stop());
    daemon.logger.warn("hub connect failed", { area: "hub", host: "hub.example.com", error: "token=abc123 rejected" });
    const file = join(dataDir, "logs", "helmd.jsonl");
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf8");
    expect(raw).toContain('"area":"hub"');
    expect(raw).not.toContain("abc123");
    const bundle = daemon.diagnosticsBundle(10);
    expect(bundle.logDir).toBe(join(dataDir, "logs").replace(/\/home\/[^/]+/, "/home/<user>").replace(/\/Users\/[^/]+/, "/Users/<user>"));
    expect(bundle.entries.at(-1)).toMatchObject({ area: "hub", msg: "hub connect failed", data: { error: "token=[redacted] rejected" } });
  });
});

describe("teeDiagLogger", () => {
  test("forwards every call to the base logger and info+ to the diagnostic log", () => {
    const calls: string[] = [];
    const base: Logger = {
      debug: (m) => calls.push(`debug:${m}`), info: (m) => calls.push(`info:${m}`), warn: (m) => calls.push(`warn:${m}`), error: (m) => calls.push(`error:${m}`),
    };
    const diag = new RotatingDiagLog();
    const logger = teeDiagLogger(base, diag);
    logger.debug("d");
    logger.info("i", { area: "focus" });
    logger.warn("w", { area: "not-an-area", n: 1 });
    logger.error("e", { area: "sidecar", apiKey: "k" });
    expect(calls).toEqual(["debug:d", "info:i", "warn:w", "error:e"]);
    expect(diag.tail(10).map(({ level, area, msg, data }) => ({ level, area, msg, data }))).toEqual([
      { level: "info", area: "focus", msg: "i", data: undefined },
      { level: "warn", area: "app", msg: "w", data: { n: 1 } },
      { level: "error", area: "sidecar", msg: "e", data: { apiKey: "[redacted 1 chars]" } },
    ]);
    expect(createDaemonDiagLog(undefined).persistent).toBe(false);
  });
});
