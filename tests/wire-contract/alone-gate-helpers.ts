/**
 * Shared helpers for Round 4 `helmd-blood --alone` verification gates:
 * - Throwaway HOME / HELM_DATA_DIR, HELM_TAILSCALE=0, never touches ~/.helm or port 4242.
 * - Spawns either TS `helmd` or `helmd-blood --alone` against a caller-managed `dataDir`.
 * - Hard `SIGKILL` helper + chain/integrity verification via `HelmCore` (TS) and SQLite.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HelmCore } from "../../packages/core/src/index";
import { getFreePort } from "./harness";

export const REPO_ROOT = resolve(import.meta.dir, "../..");
export const ALONE_BIN = join(REPO_ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");
export const BUN_BIN = process.execPath;

export type EngineKind = "blood" | "ts";

export interface ManagedDaemon {
  readonly engine: EngineKind;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly dataDir: string;
  readonly homeDir: string;
  readonly dbPath: string;
  readonly ownerToken: string;
  readonly meshToken: string;
  readonly pid: number;
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly startupMs: number;
  rpc<T = unknown>(method: string, params?: unknown, token?: string): Promise<T>;
  rpcRaw<T = unknown>(method: string, params?: unknown, token?: string): Promise<{ status: number; body: { id: string; ok: boolean; result?: T; error?: { code: string; message: string } } }>;
  stopGraceful(): Promise<void>;
  killHard(): Promise<void>;
}

let seqId = 0;

export function ensureSeedCredentials(dataDir: string): { ownerToken: string; chromeToken: string; meshToken: string } {
  mkdirSync(dataDir, { recursive: true });
  const credPath = join(dataDir, "credentials.json");
  if (existsSync(credPath)) {
    const raw = JSON.parse(readFileSync(credPath, "utf8")) as { ownerToken: string; chromeToken: string; meshToken: string };
    return raw;
  }
  const creds = {
    ownerToken: `helm_gate_${crypto.randomUUID().replace(/-/g, "")}`,
    chromeToken: `hch_gate_${crypto.randomUUID().replace(/-/g, "")}`,
    meshToken: `hmesh_gate_${crypto.randomUUID().replace(/-/g, "")}`,
  };
  writeFileSync(credPath, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
  return creds;
}

export async function spawnOnDir(
  engine: EngineKind,
  dataDir: string,
  homeDir: string,
  opts: { port?: number; readyTimeoutMs?: number } = {},
): Promise<ManagedDaemon> {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const creds = ensureSeedCredentials(dataDir);
  const port = opts.port ?? (await getFreePort());
  const dbPath = join(dataDir, "helm.db");

  const cmd =
    engine === "blood"
      ? [ALONE_BIN, "--alone", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir, "--db", dbPath]
      : [BUN_BIN, join(REPO_ROOT, "packages/daemon/src/cli.ts"), "daemon", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir, "--db", dbPath];

  const t0 = performance.now();
  const winEnv: Record<string, string> = {};
  if (process.platform === "win32") {
    for (const k of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "OS", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)"]) {
      const v = process.env[k];
      if (v) winEnv[k] = v;
    }
  }
  const tmp = process.env.TMPDIR || tmpdir();
  const proc = Bun.spawn(cmd, {
    cwd: REPO_ROOT,
    env: {
      ...winEnv,
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: homeDir,
      USERPROFILE: homeDir,
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      HELM_DATA_DIR: dataDir,
      HELM_HOST: "127.0.0.1",
      HELM_PORT: String(port),
      HELM_TAILSCALE: "0",
      HELM_NO_BROWSER: "1",
      HELM_DISABLE_BACKGROUND_LOOPS: "1",
      HELM_DISABLE_CLOUD_SYNC: "1",
      HELM_DISABLE_AUTO_UPDATE: "1",
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  const stderrBuf: string[] = [];
  const drain = (async () => {
    const r = proc.stderr.getReader();
    const d = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await r.read();
        if (done) break;
        if (value) stderrBuf.push(d.decode(value, { stream: true }));
      }
    } catch {
      // ignore
    }
  })();

  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;
  const deadline = Date.now() + (opts.readyTimeoutMs ?? 15_000);
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      await drain;
      throw new Error(`${engine} exited early (${proc.exitCode}): ${stderrBuf.join("").slice(-800)}`);
    }
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // waiting
    }
    await Bun.sleep(engine === "blood" ? 5 : 15);
  }
  if (!ready) {
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    await drain;
    throw new Error(`${engine} timed out on port ${port}: ${stderrBuf.join("").slice(-800)}`);
  }
  const startupMs = performance.now() - t0;

  // Reload credentials in case daemon generated/rotated them
  const liveCreds = ensureSeedCredentials(dataDir);

  const daemon: ManagedDaemon = {
    engine,
    port,
    baseUrl,
    wsUrl,
    dataDir,
    homeDir,
    dbPath,
    ownerToken: liveCreds.ownerToken,
    meshToken: liveCreds.meshToken,
    pid: proc.pid,
    proc,
    startupMs,

    async rpcRaw<T = unknown>(method: string, params: unknown = {}, token?: string) {
      seqId += 1;
      const res = await fetch(`${baseUrl}/api/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token ?? liveCreds.ownerToken}`,
        },
        body: JSON.stringify({ id: `g_${seqId}`, method, params }),
      });
      const body = (await res.json()) as { id: string; ok: boolean; result?: T; error?: { code: string; message: string } };
      return { status: res.status, body };
    },

    async rpc<T = unknown>(method: string, params: unknown = {}, token?: string): Promise<T> {
      const r = await daemon.rpcRaw<T>(method, params, token);
      if (r.status !== 200 || !r.body.ok) {
        throw new Error(`RPC ${method} on ${engine} failed (${r.status}): ${JSON.stringify(r.body.error)}`);
      }
      return r.body.result as T;
    },

    async stopGraceful() {
      if (proc.exitCode === null) {
        try { proc.kill("SIGTERM"); } catch {}
        await Promise.race([proc.exited, Bun.sleep(4000)]);
        if (proc.exitCode === null) {
          try { proc.kill("SIGKILL"); } catch {}
          await proc.exited;
        }
      }
      await drain;
    },

    async killHard() {
      if (proc.exitCode === null) {
        try { proc.kill("SIGKILL"); } catch {}
        await proc.exited;
      }
      await drain;
    },
  };

  return daemon;
}

/** Verify SQLite integrity + full TS `HelmCore.verifyChain()` on an idle database. */
export function verifyDbIntegrityAndChain(dbPath: string): {
  integrity: string;
  userVersion: number;
  opCount: number;
  chainOk: boolean;
  brokenCount: number;
  podCount: number;
} {
  const core = new HelmCore({ path: dbPath, seedDefaults: false });
  try {
    const rawDb = core.db.raw;
    const ic = (rawDb.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
    const uv = (rawDb.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    const opCount = (rawDb.query("SELECT COUNT(*) as c FROM op_log").get() as { c: number }).c;
    const podCount = (rawDb.query("SELECT COUNT(DISTINCT pod_id) as c FROM op_log").get() as { c: number }).c;
    const vr = core.oplog.verifyChain();
    if (opCount <= 0) {
      throw new Error(`verifyDbIntegrityAndChain(${dbPath}): op_log unexpectedly empty!`);
    }
    return {
      integrity: ic,
      userVersion: uv,
      opCount,
      chainOk: vr.ok,
      brokenCount: vr.broken.length,
      podCount,
    };
  } finally {
    core.close();
  }
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}
