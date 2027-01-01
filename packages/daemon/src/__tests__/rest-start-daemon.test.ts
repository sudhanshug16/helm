import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultQuietTimeZone, QuietTimeConfig } from "@helm/protocol";
import { HelmDaemon } from "../server";

const dirs: string[] = [];
const daemons: HelmDaemon[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function startThrowawayDaemon(opts: { env?: Record<string, string | undefined> } = {}) {
  const dataDir = tempDir("helm-rest-start-");
  const daemon = new HelmDaemon({
    config: {
      dataDir,
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      podName: "Test Computer",
      ownerToken: "test-token",
    },
    background: false,
    probeHarnesses: false,
    tailscaleWatch: false,
    env: {
      PATH: "",
      HOME: dataDir,
      ...opts.env,
    },
  });
  await daemon.start();
  daemons.push(daemon);
  return { daemon, dataDir };
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop().catch(() => {});
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("xd/rest-start daemon contracts", () => {
  test("ai.readiness reports not ready when no AI apps or keys exist, and ready once an API key is saved", async () => {
    const { daemon } = await startThrowawayDaemon();
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${daemon.url}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${daemon.config.ownerToken}` },
        body: JSON.stringify({ id: "req_1", method, params }),
      });
      const json = await res.json() as { ok: boolean; result?: any; error?: any };
      expect(json.ok).toBe(true);
      return json.result;
    };

    const before = await rpc("ai.readiness", {});
    expect(before.ready).toBe(false);
    expect(before.currentModelReady).toBe(false);
    expect(before.harnesses.slice(0, 3).map((h: any) => h.label)).toEqual(["Claude Code", "Codex", "Antigravity"]);
    expect(before.harnesses.every((h: any) => !h.signedIn && typeof h.installed === "boolean")).toBe(true);
    expect(before.apiProviders.every((p: any) => !p.configured)).toBe(true);
    expect(before.company.connected).toBe(false);

    await rpc("secrets.set", { name: "anthropic_api_key", value: "sk-ant-test-key" });
    const after = await rpc("ai.readiness", {});
    expect(after.ready).toBe(true);
    expect(after.currentModelReady).toBe(true);
    expect(after.apiProviders.find((p: any) => p.provider === "anthropic")?.configured).toBe(true);
  });

  test("POST /api/attachments/upload returns HTTP 507 with plain message on ENOSPC", async () => {
    const { daemon } = await startThrowawayDaemon();
    // Simulate ENOSPC inside AttachmentStore.save
    daemon.attachments.save = () => {
      const err = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      throw err;
    };

    const form = new FormData();
    form.append("file", new File(["hello"], "report.pdf", { type: "application/pdf" }));
    const res = await fetch(`${daemon.url}/api/attachments/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.config.ownerToken}` },
      body: form,
    });
    expect(res.status).toBe(507);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("disk is full");
    expect(body.error).not.toContain("ENOSPC");
  });

  test("QuietTimeConfig defaults to this computer's local timezone", () => {
    const parsed = QuietTimeConfig.parse({});
    expect(parsed.timezone).toBe(defaultQuietTimeZone());
  });
});
