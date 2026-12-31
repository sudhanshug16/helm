import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { Hono } from "hono";
import { z } from "zod";
import { constantTimeEquals } from "../auth";
import { CLOUD_AGENT_TOKEN_HEADER } from "../routes/cloud";

/**
 * Regional Cloud Pod Agent — runs on each regional AWS EC2 host (e.g. `ap-south-1`, `us-east-1`).
 *
 * Manages per-user Docker containers (`helm-pod-<userId>`) bound strictly to `127.0.0.1:<port>`
 * with persistent EBS bind mounts (`/srv/helm-pods/<userId>/{data,workspace}`), and exposes a
 * single authenticated HTTP + WebSocket reverse proxy (`/agent/proxy/:userId/*`) for Helm Hub.
 */

export interface EnsureContainerInput {
  userId: string;
  userEmail: string;
  userName: string;
  containerName: string;
  port: number;
  ownerToken: string;
  syncKey: string;
  hubUrl: string;
  hubApiKey: string;
  dataDir: string;
  workspaceDir: string;
  /** Has `.claude` and `.codex`: the agents' sessions and logins, which outlive the container. */
  homeDir: string;
  envFilePath: string;
  image: string;
  memoryLimit: string;
  cpuLimit: string;
}

export interface PodContainerRuntime {
  ensure(input: EnsureContainerInput): Promise<void>;
  restart(containerName: string): Promise<void>;
  stop(containerName: string): Promise<void>;
  remove(containerName: string): Promise<void>;
  inspectStatus(containerName: string): Promise<"running" | "stopped" | "missing">;
}

export interface ManagedPodRecord {
  userId: string;
  containerName: string;
  port: number;
  userEmail: string;
  userName: string;
  createdAt: string;
  updatedAt: string;
}

export interface CloudAgentOptions {
  region: string;
  agentToken: string;
  stateDir: string;
  /** Local EBS root for fast per-user `/data` (SQLite WAL + Chromium profile). */
  podsRootDir: string;
  /** Optional separate root (e.g. AWS EFS One Zone at `/mnt/helm-efs`) for per-user `/workspace`. Defaults to `podsRootDir`. */
  workspacesRootDir?: string;
  podImage?: string;
  memoryLimit?: string;
  cpuLimit?: string;
  basePort?: number;
  maxPods?: number;
  runtime?: PodContainerRuntime;
  fetch?: (req: Request) => Promise<Response>;
  log?: (msg: string) => void;
}

interface AgentWsData {
  upstreamUrl: string;
  authorization: string | null;
  upstream?: WebSocket;
  pending: (string | Uint8Array)[];
}

const EnsureBodySchema = z.object({
  userId: z.string().trim().min(1).max(120),
  userEmail: z.string().trim().max(254).default(""),
  userName: z.string().trim().max(120).default(""),
  containerName: z.string().trim().regex(/^[a-z0-9][a-z0-9_.-]{2,96}$/i),
  ownerToken: z.string().trim().min(8).max(512),
  syncKey: z.string().trim().min(8).max(512),
  hubUrl: z.string().trim().url(),
  hubApiKey: z.string().trim().min(4).max(512),
  providers: z
    .array(
      z.object({
        slug: z.string().min(1),
        type: z.string().min(1),
        name: z.string().optional(),
      }),
    )
    .default([]),
});

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const safeDirOf = (userId: string): string => userId.replace(/[^a-zA-Z0-9_-]/g, "_");

/** Run a Docker CLI command cleanly and throw a concise error on non-zero exit. */
async function runDocker(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}

/** Real Docker container runtime used on AWS EC2 hosts. */
export function createDockerPodRuntime(): PodContainerRuntime {
  return {
    async inspectStatus(containerName) {
      const res = await runDocker(["inspect", "-f", "{{.State.Running}}", containerName]);
      if (!res.ok) return "missing";
      return res.stdout === "true" ? "running" : "stopped";
    },
    async ensure(input) {
      const status = await this.inspectStatus(input.containerName);
      if (status === "running") return;
      if (status === "stopped") {
        const started = await runDocker(["start", input.containerName]);
        if (started.ok) return;
        await runDocker(["rm", "-f", input.containerName]);
      }
      const res = await runDocker([
        "run",
        "-d",
        "--name",
        input.containerName,
        "--restart",
        "unless-stopped",
        "--init",
        "--memory",
        input.memoryLimit,
        "--cpus",
        input.cpuLimit,
        "--pids-limit",
        "512",
        "-p",
        `127.0.0.1:${input.port}:4242`,
        "-v",
        `${input.dataDir}:/data`,
        "-v",
        `${input.workspaceDir}:/workspace`,
        "-v",
        `${join(input.homeDir, ".claude")}:/root/.claude`,
        "-v",
        `${join(input.homeDir, ".codex")}:/root/.codex`,
        "--env-file",
        input.envFilePath,
        input.image,
      ]);
      if (!res.ok) throw new Error(`docker run failed: ${res.stderr || res.stdout}`);
    },
    async restart(containerName) {
      const res = await runDocker(["restart", containerName]);
      if (!res.ok) throw new Error(`docker restart failed: ${res.stderr || res.stdout}`);
    },
    async stop(containerName) {
      const res = await runDocker(["stop", containerName]);
      if (!res.ok && !res.stderr.includes("No such container")) {
        throw new Error(`docker stop failed: ${res.stderr || res.stdout}`);
      }
    },
    async remove(containerName) {
      const res = await runDocker(["rm", "-f", containerName]);
      if (!res.ok && !res.stderr.includes("No such container")) {
        throw new Error(`docker rm failed: ${res.stderr || res.stdout}`);
      }
    },
  };
}

/** Build the per-container `.env` lines pre-wiring Hub sync, LLM proxy, coding CLIs, and lazy Chromium. */
export function buildPodEnvFile(input: {
  userName: string;
  userEmail: string;
  ownerToken: string;
  syncKey: string;
  hubUrl: string;
  hubApiKey: string;
  providers: readonly { slug: string; type: string }[];
}): string {
  const cleanHub = input.hubUrl.replace(/\/+$/, "");
  const lines: string[] = [
    "HELM_HOST=0.0.0.0",
    "HELM_PORT=4242",
    "HELM_DATA_DIR=/data",
    "HELM_CLOUD_WORKSPACE_DIR=/workspace",
    "HELM_TAILSCALE=0",
    "HELM_ALLOW_LOOPBACK_NO_AUTH=0",
    "HELM_PLAYWRIGHT=1",
    "HELM_PLAYWRIGHT_HEADLESS=1",
    "HELM_PLAYWRIGHT_IDLE_MS=600000",
    `HELM_POD_NAME=${(input.userName || input.userEmail || "cloud").replace(/[\r\n]/g, " ").slice(0, 60)}-cloud`,
    `HELM_TOKEN=${input.ownerToken}`,
    `HELM_MESH_TOKEN=${input.syncKey}`,
    `HELM_HUB_URL=${cleanHub}`,
    `HELM_HUB_API_KEY=${input.hubApiKey}`,
    "HELM_HUB_SYNC=1",
  ];
  const claude = input.providers.find((p) => p.type === "claude");
  const codex = input.providers.find((p) => p.type === "codex");
  const agy = input.providers.find((p) => p.type === "antigravity");
  const openaiCompat = input.providers.find((p) => p.type === "openai_compat");
  if (claude) {
    lines.push(`ANTHROPIC_BASE_URL=${cleanHub}/p/${claude.slug}`);
    lines.push(`ANTHROPIC_API_KEY=${input.hubApiKey}`);
  }
  if (codex || openaiCompat) {
    const slug = (codex ?? openaiCompat)!.slug;
    lines.push(`OPENAI_BASE_URL=${cleanHub}/p/${slug}/v1`);
    lines.push(`OPENAI_API_KEY=${input.hubApiKey}`);
  }
  if (agy) {
    lines.push(`GOOGLE_GEMINI_BASE_URL=${cleanHub}/p/${agy.slug}`);
    lines.push(`GEMINI_API_KEY=${input.hubApiKey}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface CloudAgentServer {
  app: Hono;
  fetch: (req: Request) => Response | Promise<Response>;
  listen(port?: number, hostname?: string): Server<AgentWsData>;
  close(): Promise<void>;
  listPods(): ManagedPodRecord[];
}

export function createCloudAgentServer(opts: CloudAgentOptions): CloudAgentServer {
  mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(opts.podsRootDir, { recursive: true, mode: 0o700 });
  const workspacesRootDir = opts.workspacesRootDir?.trim() || opts.podsRootDir;
  mkdirSync(workspacesRootDir, { recursive: true, mode: 0o700 });

  const stateFile = join(opts.stateDir, "pods.json");
  const runtime = opts.runtime ?? createDockerPodRuntime();
  const fetchImpl = opts.fetch ?? ((req: Request) => fetch(req));
  const log = opts.log ?? ((m: string) => console.error(`[helm-cloud-agent:${opts.region}] ${m}`));
  const basePort = opts.basePort ?? 45000;
  const maxPods = opts.maxPods ?? 100;
  const podImage = opts.podImage ?? "helm-cloud-pod:latest";
  const memoryLimit = opts.memoryLimit ?? "4g";
  const cpuLimit = opts.cpuLimit ?? "2";

  const pods = new Map<string, ManagedPodRecord>();
  if (existsSync(stateFile)) {
    try {
      const loaded = JSON.parse(readFileSync(stateFile, "utf8")) as ManagedPodRecord[];
      if (Array.isArray(loaded)) {
        for (const rec of loaded) {
          if (rec?.userId && typeof rec.port === "number") pods.set(rec.userId, rec);
        }
      }
    } catch (err) {
      log(`could not load state file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const persist = () => {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...pods.values()], null, 2), { mode: 0o600 });
    renameSync(tmp, stateFile);
  };

  const allocatePort = (): number => {
    const used = new Set([...pods.values()].map((p) => p.port));
    for (let p = basePort; p < basePort + Math.max(maxPods * 2, 1000); p++) {
      if (!used.has(p)) return p;
    }
    throw new Error("no free local ports available for cloud pod");
  };

  const isAuthorized = (req: Request): boolean => {
    const presented = req.headers.get(CLOUD_AGENT_TOKEN_HEADER)?.trim();
    return !!presented && constantTimeEquals(presented, opts.agentToken);
  };

  const app = new Hono();

  app.use("*", async (c, next) => {
    if (!isAuthorized(c.req.raw)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  app.get("/agent/health", (c) =>
    c.json({
      ok: true,
      service: "helm-cloud-agent",
      region: opts.region,
      podCount: pods.size,
      maxPods,
      podImage,
    }),
  );

  app.get("/agent/pods", async (c) => {
    const list = await Promise.all(
      [...pods.values()].map(async (rec) => ({
        ...rec,
        status: await runtime.inspectStatus(rec.containerName),
      })),
    );
    return c.json({ region: opts.region, pods: list });
  });

  app.post("/agent/pods/ensure", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "request body must be JSON" }, 400);
    }
    const parsed = EnsureBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "invalid body", issues: parsed.error.issues }, 400);
    }
    const input = parsed.data;
    let rec = pods.get(input.userId);
    if (!rec) {
      if (pods.size >= maxPods) {
        return c.json({ error: `host capacity reached (${maxPods} pods)` }, 507);
      }
      const now = new Date().toISOString();
      rec = {
        userId: input.userId,
        containerName: input.containerName,
        port: allocatePort(),
        userEmail: input.userEmail,
        userName: input.userName,
        createdAt: now,
        updatedAt: now,
      };
      pods.set(input.userId, rec);
      persist();
    } else {
      rec.updatedAt = new Date().toISOString();
      persist();
    }

    const safeUserDir = safeDirOf(input.userId);
    const userDataRoot = join(opts.podsRootDir, safeUserDir);
    const dataDir = join(userDataRoot, "data");
    const workspaceDir = workspacesRootDir === opts.podsRootDir
      ? join(userDataRoot, "workspace")
      : join(workspacesRootDir, safeUserDir, "workspace");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
    const homeDir = join(userDataRoot, "home");
    for (const dir of [".claude", ".codex"]) mkdirSync(join(homeDir, dir), { recursive: true, mode: 0o700 });
    const envFilePath = join(userDataRoot, "pod.env");
    const envFile = buildPodEnvFile({
      userName: input.userName,
      userEmail: input.userEmail,
      ownerToken: input.ownerToken,
      syncKey: input.syncKey,
      hubUrl: input.hubUrl,
      hubApiKey: input.hubApiKey,
      providers: input.providers,
    });
    const changed = existsSync(envFilePath) && readFileSync(envFilePath, "utf8") !== envFile;

    try {
      if (changed) {
        // A container keeps the environment it was made with, so its new Hub key needs a new container. Its files are outside it.
        await runtime.stop(rec.containerName);
        await runtime.remove(rec.containerName);
      }
      writeFileSync(envFilePath, envFile, { mode: 0o600 });
      await runtime.ensure({
        userId: input.userId,
        userEmail: input.userEmail,
        userName: input.userName,
        containerName: rec.containerName,
        port: rec.port,
        ownerToken: input.ownerToken,
        syncKey: input.syncKey,
        hubUrl: input.hubUrl,
        hubApiKey: input.hubApiKey,
        dataDir,
        workspaceDir,
        homeDir,
        envFilePath,
        image: podImage,
        memoryLimit,
        cpuLimit,
      });
      return c.json({ ok: true, pod: rec, region: opts.region });
    } catch (err) {
      log(`ensure failed for ${input.userId}: ${err instanceof Error ? err.message : String(err)}`);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/agent/pods/:userId/restart", async (c) => {
    const rec = pods.get(c.req.param("userId"));
    if (!rec) return c.json({ error: "pod not found" }, 404);
    try {
      await runtime.restart(rec.containerName);
      rec.updatedAt = new Date().toISOString();
      persist();
      return c.json({ ok: true, pod: rec });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/agent/pods/:userId/stop", async (c) => {
    const rec = pods.get(c.req.param("userId"));
    if (!rec) return c.json({ error: "pod not found" }, 404);
    try {
      await runtime.stop(rec.containerName);
      return c.json({ ok: true, pod: rec });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  /** `?data=1`: also the user's files, for an account that is deleted. */
  app.delete("/agent/pods/:userId", async (c) => {
    const userId = c.req.param("userId");
    const withData = c.req.query("data") === "1";
    const rec = pods.get(userId);
    if (!rec && !withData) return c.json({ error: "pod not found" }, 404);
    try {
      if (rec) await runtime.remove(rec.containerName);
      if (withData) for (const root of new Set([opts.podsRootDir, workspacesRootDir])) rmSync(join(root, safeDirOf(userId)), { recursive: true, force: true });
      pods.delete(userId);
      persist();
      return c.json({ ok: true, dataDeleted: withData });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Internal HTTP / SSE proxy to the user's container loopback port.
  app.all("/agent/proxy/:userId/*", async (c) => {
    const userId = c.req.param("userId");
    const rec = pods.get(userId);
    if (!rec) return c.json({ error: "pod not found on this host" }, 404);
    const reqUrl = new URL(c.req.url);
    const prefix = `/agent/proxy/${encodeURIComponent(userId)}`;
    const rawPrefix = `/agent/proxy/${userId}`;
    const suffix = reqUrl.pathname.startsWith(prefix)
      ? reqUrl.pathname.slice(prefix.length) || "/"
      : reqUrl.pathname.startsWith(rawPrefix)
        ? reqUrl.pathname.slice(rawPrefix.length) || "/"
        : "/";
    const targetUrl = `http://127.0.0.1:${rec.port}${suffix}${reqUrl.search}`;

    const headers = new Headers();
    c.req.raw.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (HOP_HEADERS.has(lower) || lower === CLOUD_AGENT_TOKEN_HEADER) return;
      headers.set(key, value);
    });

    const hasBody = !["GET", "HEAD"].includes(c.req.method.toUpperCase());
    const upstreamReq = new Request(targetUrl, {
      method: c.req.method,
      headers,
      body: hasBody ? c.req.raw.body : undefined,
      duplex: hasBody ? "half" : undefined,
    } as RequestInit);
    try {
      const res = await fetchImpl(upstreamReq);
      const outHeaders = new Headers();
      res.headers.forEach((value, key) => {
        if (!HOP_HEADERS.has(key.toLowerCase())) outHeaders.set(key, value);
      });
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
    } catch (err) {
      return c.json({ error: `container unreachable: ${err instanceof Error ? err.message : String(err)}` }, 502);
    }
  });

  let server: Server<AgentWsData> | null = null;

  return {
    app,
    fetch: (req) => app.fetch(req),
    listPods: () => [...pods.values()],
    listen(port = 4444, hostname = "127.0.0.1") {
      server = Bun.serve<AgentWsData>({
        port,
        hostname,
        idleTimeout: 255,
        async fetch(req, srv) {
          if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
            if (!isAuthorized(req)) return new Response("unauthorized", { status: 401 });
            const reqUrl = new URL(req.url);
            const m = /^\/agent\/proxy\/([^/]+)(\/.*)?$/.exec(reqUrl.pathname);
            if (!m) return new Response("not found", { status: 404 });
            const userId = decodeURIComponent(m[1]!);
            const rec = pods.get(userId);
            if (!rec) return new Response("pod not found", { status: 404 });
            const suffix = m[2] || "/ws";
            const upstreamUrl = `ws://127.0.0.1:${rec.port}${suffix}${reqUrl.search}`;
            const ok = srv.upgrade(req, {
              data: {
                upstreamUrl,
                authorization: req.headers.get("authorization"),
                pending: [],
              },
            });
            if (ok) return undefined;
            return new Response("websocket upgrade failed", { status: 400 });
          }
          return app.fetch(req);
        },
        websocket: {
          open(ws: ServerWebSocket<AgentWsData>) {
            const data = ws.data;
            const NativeWs = WebSocket as unknown as new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;
            const upstream = new NativeWs(data.upstreamUrl, {
              headers: data.authorization ? { authorization: data.authorization } : undefined,
            });
            data.upstream = upstream;
            upstream.binaryType = "arraybuffer";
            upstream.addEventListener("open", () => {
              while (data.pending.length > 0 && upstream.readyState === WebSocket.OPEN) {
                upstream.send(data.pending.shift()!);
              }
            });
            upstream.addEventListener("message", (ev) => {
              try {
                if (typeof ev.data === "string") ws.send(ev.data);
                else if (ev.data instanceof ArrayBuffer) ws.send(new Uint8Array(ev.data));
              } catch {
                /* closed */
              }
            });
            upstream.addEventListener("close", (ev) => {
              try {
                ws.close(ev.code || 1000, ev.reason || "");
              } catch {
                /* ignore */
              }
            });
            upstream.addEventListener("error", () => {
              try {
                ws.close(1011, "pod upstream error");
              } catch {
                /* ignore */
              }
            });
          },
          message(ws: ServerWebSocket<AgentWsData>, message: string | Buffer) {
            const data = ws.data;
            const payload = typeof message === "string" ? message : new Uint8Array(message);
            if (data.upstream && data.upstream.readyState === WebSocket.OPEN) {
              data.upstream.send(payload);
            } else if (data.pending.length < 256) {
              data.pending.push(payload);
            }
          },
          close(ws: ServerWebSocket<AgentWsData>) {
            try {
              ws.data.upstream?.close();
            } catch {
              /* ignore */
            }
            ws.data.upstream = undefined;
            ws.data.pending.length = 0;
          },
        },
      });
      return server;
    },
    async close() {
      if (server) await server.stop(true);
      server = null;
    },
  };
}
