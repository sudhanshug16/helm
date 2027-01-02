import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type WireCaller = "owner" | "computer" | "phone" | "agent" | "none";

export interface SpawnedHelmd {
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly homeDir: string;
  readonly ownerToken: string;
  readonly meshToken: string;
  readonly pid: number;
  phoneToken?: string;
  phoneDeviceId?: string;
  computerToken?: string;
  computerDeviceId?: string;
  http(
    method: string,
    path: string,
    opts?: {
      caller?: WireCaller;
      token?: string;
      headers?: Record<string, string>;
      body?: BodyInit | null;
    },
  ): Promise<Response>;
  rpcRaw<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { caller?: WireCaller; token?: string; id?: string; headers?: Record<string, string> },
  ): Promise<{ status: number; body: { id: string; ok: boolean; result?: T; error?: { code: string; message: string } } }>;
  rpc<T = unknown>(method: string, params?: unknown, opts?: { caller?: WireCaller; token?: string }): Promise<T>;
  pairDevice(kind: "phone" | "computer", deviceName: string): Promise<{ deviceId: string; token: string; meshToken?: string }>;
  connectWs(path?: string, opts?: { caller?: WireCaller; token?: string; query?: Record<string, string> }): Promise<WireWsClient>;
  stop(): Promise<void>;
}

export interface WireWsClient {
  readonly ws: WebSocket;
  readonly frames: Record<string, unknown>[];
  send(frame: unknown): void;
  nextFrame(predicate?: (f: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export interface SpawnedHub {
  readonly port: number;
  readonly baseUrl: string;
  readonly dataDir: string;
  readonly adminKey: string;
  createInvite(email: string, name: string): Promise<string>;
  stop(): Promise<void>;
}

const REPO_ROOT = resolve(import.meta.dir, "../..");
const REAL_BUN = process.execPath;

export async function getFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to bind free port")));
        return;
      }
      const p = addr.port;
      srv.close(() => resolvePort(p));
    });
  });
}

function parseHelmdCommand(): string[] {
  const raw = process.env.HELMD_CMD?.trim();
  if (!raw) {
    return [REAL_BUN, join(REPO_ROOT, "packages/daemon/src/cli.ts"), "daemon"];
  }
  if (raw.startsWith("[")) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
      throw new Error("HELMD_CMD JSON must be an array of strings");
    }
    return parsed as string[];
  }
  return raw.split(/\s+/).filter(Boolean);
}

let rpcSeq = 0;
function nextRpcId(): string {
  rpcSeq += 1;
  return `wc_${rpcSeq}`;
}

function winBaseEnv(homeDir: string): Record<string, string> {
  const t = process.env.TMPDIR || tmpdir();
  const base: Record<string, string> = {
    TMPDIR: t,
    TEMP: t,
    TMP: t,
    USERPROFILE: homeDir,
  };
  if (process.platform === "win32") {
    for (const k of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "OS", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)"]) {
      const v = process.env[k];
      if (v) base[k] = v;
    }
  }
  return base;
}

export async function startHelmd(opts?: {
  ownerToken?: string;
  meshToken?: string;
  extraArgs?: string[];
  extraEnv?: Record<string, string>;
  cmdOverride?: string[];
}): Promise<SpawnedHelmd> {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-wc-"));
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "helm.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const port = await getFreePort();
  if (port === 4242) {
    rmSync(root, { recursive: true, force: true });
    throw new Error("Refusing to bind port 4242");
  }

  const ownerToken = opts?.ownerToken ?? `wc_owner_${port}_${Date.now()}`;
  const meshToken = opts?.meshToken ?? `wc_mesh_${port}_${Date.now()}`;
  const baseCmd = opts?.cmdOverride ?? parseHelmdCommand();
  const fullCmd = [
    ...baseCmd,
    "--port",
    String(port),
    "--host",
    "127.0.0.1",
    "--data-dir",
    dataDir,
    "--db",
    dbPath,
    ...(opts?.extraArgs ?? []),
  ];

  const env: Record<string, string> = {
    ...winBaseEnv(homeDir),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    HELM_DATA_DIR: dataDir,
    HELM_TAILSCALE: "0",
    HELM_TOKEN: ownerToken,
    HELM_MESH_TOKEN: meshToken,
    HELM_TELEMETRY: "0",
    HELM_UPDATE_CHECK_MS: "0",
    NODE_ENV: "test",
    TZ: "UTC",
    ...(opts?.extraEnv ?? {}),
  };

  const proc = Bun.spawn(fullCmd, {
    cwd: REPO_ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const stderrChunks: string[] = [];
  const drainStderr = (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) stderrChunks.push(dec.decode(value, { stream: true }));
      }
    } catch {
      // ignore on exit
    }
  })();

  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;

  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      await drainStderr;
      rmSync(root, { recursive: true, force: true });
      throw new Error(`helmd exited early (${proc.exitCode}): ${stderrChunks.join("").slice(-1000)}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await Bun.sleep(20);
  }
  if (!ready) {
    proc.kill("SIGKILL");
    await proc.exited;
    await drainStderr;
    rmSync(root, { recursive: true, force: true });
    throw new Error(`helmd timed out waiting for /health on port ${port}: ${stderrChunks.join("").slice(-1000)}`);
  }

  const state: SpawnedHelmd = {
    port,
    baseUrl,
    wsUrl,
    dataDir,
    dbPath,
    homeDir,
    ownerToken,
    meshToken,
    pid: proc.pid,

    async http(method, path, reqOpts) {
      const caller = reqOpts?.caller ?? "owner";
      const headers: Record<string, string> = { ...(reqOpts?.headers ?? {}) };
      const explicitToken = reqOpts?.token;
      if (explicitToken !== undefined) {
        headers.authorization = `Bearer ${explicitToken}`;
      } else if (caller === "owner") {
        headers.authorization = `Bearer ${ownerToken}`;
      } else if (caller === "computer") {
        if (!state.computerToken) throw new Error("computer caller not paired yet");
        headers.authorization = `Bearer ${state.computerToken}`;
      } else if (caller === "phone") {
        if (!state.phoneToken) throw new Error("phone caller not paired yet");
        headers.authorization = `Bearer ${state.phoneToken}`;
      } else if (caller === "agent") {
        headers.authorization = `Bearer wc_agent_unpaired_token`;
        headers["x-helm-scope"] = "agent";
      }
      return await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: reqOpts?.body,
      });
    },

    async rpcRaw<T = unknown>(
      method: string,
      params: unknown = {},
      reqOpts?: { caller?: WireCaller; token?: string; id?: string; headers?: Record<string, string> },
    ) {
      const id = reqOpts?.id ?? nextRpcId();
      const res = await state.http("POST", "/api/rpc", {
        caller: reqOpts?.caller ?? "owner",
        token: reqOpts?.token,
        headers: { "content-type": "application/json", ...(reqOpts?.headers ?? {}) },
        body: JSON.stringify({ id, method, params }),
      });
      const text = await res.text();
      let parsed: { id: string; ok: boolean; result?: T; error?: { code: string; message: string } };
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { id, ok: false, error: { code: `http_${res.status}`, message: text.slice(0, 200) } };
      }
      return { status: res.status, body: parsed };
    },

    async rpc<T = unknown>(method: string, params: unknown = {}, reqOpts?: { caller?: WireCaller; token?: string }): Promise<T> {
      const { status, body } = await state.rpcRaw<T>(method, params, reqOpts);
      if (status !== 200 || !body.ok) {
        throw new Error(`RPC ${method} failed (status=${status}): ${JSON.stringify(body.error ?? body)}`);
      }
      return body.result as T;
    },

    async pairDevice(kind, deviceName) {
      const created = await state.rpc<{ code: string; ticketId: string }>("mesh.ticket.create", { kind });
      const b64 = created.code.replace(/^helm-pair:/, "").replace(/-/g, "+").replace(/_/g, "/");
      const decoded = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { ticket: string };
      const exRes = await state.http("POST", "/api/pair/exchange", {
        caller: "none",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: decoded.ticket, deviceName, kind }),
      });
      if (exRes.status !== 201) {
        throw new Error(`pair exchange failed (${exRes.status}): ${await exRes.text()}`);
      }
      const data = (await exRes.json()) as { deviceId: string; token: string; meshToken?: string };
      if (kind === "phone") {
        state.phoneToken = data.token;
        state.phoneDeviceId = data.deviceId;
      } else {
        state.computerToken = data.token;
        state.computerDeviceId = data.deviceId;
      }
      return data;
    },

    async connectWs(path = "/ws", wsOpts) {
      const caller = wsOpts?.caller ?? "owner";
      const token =
        wsOpts?.token ??
        (caller === "owner"
          ? ownerToken
          : caller === "computer"
            ? state.computerToken
            : caller === "phone"
              ? state.phoneToken
              : caller === "agent"
                ? "wc_agent_unpaired_token"
                : undefined);
      const q = new URLSearchParams(wsOpts?.query ?? {});
      if (token) q.set("token", token);
      const qs = q.toString();
      const url = `${wsUrl}${path}${qs ? `?${qs}` : ""}`;
      const ws = new WebSocket(url);
      const frames: Record<string, unknown>[] = [];
      const waiters: Array<{
        pred: (f: Record<string, unknown>) => boolean;
        resolve: (f: Record<string, unknown>) => void;
        reject: (e: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }> = [];

      ws.addEventListener("message", (ev) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        for (let i = 0; i < waiters.length; i++) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(parsed);
            return;
          }
        }
        frames.push(parsed);
      });

      await new Promise<void>((resolveOpen, rejectOpen) => {
        const timer = setTimeout(() => rejectOpen(new Error(`WS open timed out: ${url}`)), 5000);
        ws.addEventListener("open", () => {
          clearTimeout(timer);
          resolveOpen();
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          rejectOpen(new Error(`WS connection error: ${url}`));
        });
        ws.addEventListener("close", (ev) => {
          clearTimeout(timer);
          rejectOpen(new Error(`WS closed before open (${ev.code}): ${url}`));
        });
      });

      return {
        ws,
        frames,
        send(frame) {
          ws.send(JSON.stringify(frame));
        },
        async nextFrame(predicate = () => true, timeoutMs = 5000) {
          for (let i = 0; i < frames.length; i++) {
            if (predicate(frames[i]!)) {
              return frames.splice(i, 1)[0]!;
            }
          }
          return await new Promise<Record<string, unknown>>((resolveFrame, rejectFrame) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === resolveFrame);
              if (idx >= 0) waiters.splice(idx, 1);
              rejectFrame(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
            }, timeoutMs);
            waiters.push({ pred: predicate, resolve: resolveFrame, reject: rejectFrame, timer });
          });
        },
        async close() {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
            await new Promise<void>((res) => {
              const t = setTimeout(res, 500);
              ws.addEventListener("close", () => {
                clearTimeout(t);
                res();
              });
            });
          }
        },
      };
    },

    async stop() {
      try {
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(2500)]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await proc.exited;
        }
      } catch {
        // ignore
      }
      await drainStderr;
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };

  return state;
}

export async function startThrowawayHub(): Promise<SpawnedHub> {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-wc-hub-"));
  const homeDir = join(root, "home");
  const dataDir = join(root, "hub-data");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const port = await getFreePort();
  const adminKey = `wc_hub_admin_${port}_${Date.now()}`;
  const baseUrl = `http://127.0.0.1:${port}`;

  const proc = Bun.spawn(
    [REAL_BUN, join(REPO_ROOT, "packages/hub/src/cli.ts"), "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--public-url", baseUrl],
    {
      cwd: REPO_ROOT,
      env: {
        ...winBaseEnv(homeDir),
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: homeDir,
        HELM_HUB_DATA_DIR: dataDir,
        HELM_HUB_ADMIN_KEY: adminKey,
        HELM_TAILSCALE: "0",
        HELM_TELEMETRY: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      rmSync(root, { recursive: true, force: true });
      throw new Error(`helm-hub exited early (${proc.exitCode})`);
    }
    try {
      const r = await fetch(`${baseUrl}/healthz`);
      if (r.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await Bun.sleep(20);
  }
  if (!ready) {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
    throw new Error(`helm-hub timed out on port ${port}`);
  }

  return {
    port,
    baseUrl,
    dataDir,
    adminKey,
    async createInvite(email, name) {
      const res = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminKey}` },
        body: JSON.stringify({ email, name }),
      });
      if (!res.ok) throw new Error(`hub invite failed (${res.status}): ${await res.text()}`);
      const data = (await res.json()) as { invite?: { url?: string }; url?: string; link?: string };
      const url = data.invite?.url ?? data.url ?? data.link;
      if (!url) throw new Error(`hub invite returned no url: ${JSON.stringify(data)}`);
      return url;
    },
    async stop() {
      try {
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(2000)]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await proc.exited;
        }
      } catch {
        // ignore
      }
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const PREFIXED_ID_RE = /^(pod|thr|msg|prj|task|mtr|mte|mev|trg|clp|att|dev|tkt|run|str|lnk|agt|app|aut|iss|sec|whk|hab|skl)_[0-9A-Za-z_-]{6,}$/;

/**
 * Normalizes dynamic IDs, timestamps, ports, hostnames, and runtime counters
 * so TypeScript `helmd` snapshots can be compared deterministically against Blood `helmd`.
 */
export function normalizeWire(value: unknown, key?: string): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "number") {
    if (key === "uptimeSec" || key === "seq" || key === "lastSeq" || key === "durationMs" || key === "sizeBytes" || key === "mtimeMs") {
      return "<NUM>";
    }
    return value;
  }
  if (typeof value === "string") {
    if (key === "token" || key === "meshToken" || key === "ticket" || key === "shareSecret") return "<SECRET>";
    if (value === hostname()) return "<HOST>";
    if (ISO_RE.test(value)) return "<ISO_TS>";
    if (PREFIXED_ID_RE.test(value)) {
      const prefix = value.slice(0, value.indexOf("_"));
      if (/^0+$/.test(value.slice(prefix.length + 1, -1))) return value; // keep canonical fixed IDs like agt_000...001
      return `<ID:${prefix}>`;
    }
    return value
      .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
      .replace(/localhost:\d+/g, "localhost:<PORT>")
      .replace(/\?share=[A-Za-z0-9._~-]+/g, "?share=<SHARE_TOKEN>")
      .replace(/\/clips\/clp_[0-9A-Za-z_-]+/g, "/clips/<ID:clp>")
      .replace(/\/api\/attachments\/att_[0-9A-Za-z_-]+/g, "/api/attachments/<ID:att>");
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeWire(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (k === "name" && "podId" in (value as Record<string, unknown>)) {
        out[k] = "<POD_NAME>";
      } else if (k === "podName") {
        out[k] = "<POD_NAME>";
      } else if (k === "hostname") {
        out[k] = "<HOST>";
      } else if (k === "streamId") {
        out[k] = "<STREAM_ID>";
      } else if (k === "hash" || k === "prevHash" || k === "hlc" || k === "etag" || k === "sha256") {
        out[k] = "<HASH>";
      } else if (k === "desktopInstalled") {
        out[k] = "<BOOL>";
      } else if (k === "desktopVersion") {
        // Optional field only emitted when desktop app binary happens to be installed on host
        continue;
      } else if (k === "available" && "running" in (value as Record<string, unknown>)) {
        out[k] = "<BOOL>";
      } else if (k === "capabilities" && "managedPlaywright" in (value as Record<string, unknown>)) {
        out[k] = "<BROWSER_CAPS>";
      } else if (k === "browsers" && "status" in (value as Record<string, unknown>)) {
        out[k] = "<BROWSER_CAPS>";
      } else {
        out[k] = normalizeWire(v, k);
      }
    }
    return out;
  }
  return value;
}

const SNAPSHOT_DIR = join(import.meta.dir, "snapshots");

export function assertWireSnapshot(name: string, actual: unknown): void {
  const normalized = normalizeWire(actual);
  const file = join(SNAPSHOT_DIR, `${name}.json`);
  const update = process.env.UPDATE_SNAPSHOTS === "1";
  if (update || !existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    return;
  }
  const expected = JSON.parse(readFileSync(file, "utf8"));
  const gotJson = JSON.stringify(normalized, null, 2);
  const expJson = JSON.stringify(expected, null, 2);
  if (gotJson !== expJson) {
    throw new Error(`Wire snapshot mismatch for "${name}":\n--- expected ---\n${expJson}\n--- actual ---\n${gotJson}`);
  }
}
