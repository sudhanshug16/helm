import { randomBytes } from "node:crypto";
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { totalmem } from "node:os";
import { join } from "node:path";
import { MAX_CLIP_UPLOAD_BYTES } from "@helm/protocol";
import type { Server, ServerWebSocket } from "bun";
import { Hono } from "hono";
import { z } from "zod";
import { constantTimeEquals, sha256Hex } from "../auth";
import { AS_SENT, type FetchLike } from "../context";
import { CLOUD_AGENT_NO_POD_HEADER, CLOUD_AGENT_TOKEN_HEADER, containerNameForUser } from "../routes/cloud";
import { Containers, runDocker, type ContainerSpec, type DockerCommand } from "./containers";

/**
 * Cloud Pod Agent — runs on each machine that has pods, rented or in an office. deploy/cloud-pods/setup-host.sh sets that up and
 * keeps the pods away from the machine itself and its private networks.
 *
 * Each person has two containers here: `helm-pod-<userId>` runs helmd and the agents, on `127.0.0.1:<port>` with
 * persistent bind mounts, and `helm-pod-<userId>-browser` runs Blood Browser for signed-out public pages, with no
 * folders, secrets or published port. Only those two share a network. The agent keeps them on the current image and
 * settings, starts a stopped pod when somebody uses it, and exposes one authenticated HTTP + WebSocket reverse proxy
 * (`/agent/proxy/:userId/*`) for Helm Hub.
 */

/** Blood Browser 0.1.14 (linux/amd64 + linux/arm64). Its own packaging runs it as nobody, behind a token. */
export const BROWSER_IMAGE = "ghcr.io/context-dot-dev/blood-browser@sha256:12343a44e5bd7d149901e3797134084972164f31de98d83e900031ed81216e79";

/**
 * Each person's pod runs as a user number of its own, so that to Linux it is neither somebody who can log in to the machine nor another
 * pod. Ubuntu gives these to nobody: logins end at 60000, and what it reserves for their own containers starts at 100000.
 */
const FIRST_POD_UID = 70_000;
const LAST_POD_UID = 99_999;

/**
 * Linux counts threads here, and Chromium alone has hundreds. At the limit its pages break for good and no command starts any more, so this
 * only stops what runs away: a pod's memory is what bounds its work.
 */
const POD_MAX_PROCESSES = "4096";

/** Docker's default profile, plus the user namespaces Chromium's sandbox is made of. */
const POD_SECCOMP = join(import.meta.dir, "../../../../deploy/cloud-pods/seccomp.json");

const EnsureBodySchema = z.object({
  userId: z.string().trim().min(1).max(120),
  userEmail: z.string().trim().max(254).default(""),
  userName: z.string().trim().max(120).default(""),
  containerName: z.string().trim().regex(/^[a-z0-9][a-z0-9_.-]{2,96}$/i),
  ownerToken: z.string().trim().min(8).max(512),
  syncKey: z.string().trim().min(8).max(512),
  hubUrl: z.string().trim().url(),
  hubApiKey: z.string().trim().min(4).max(512),
  providers: z.array(z.object({ slug: z.string().min(1), type: z.string().min(1) })).default([]),
});

/** All that a pod's containers are made from, so that the agent can make them again by itself. */
const PodRecordSchema = EnsureBodySchema.extend({
  port: z.number().int(),
  /** The user and group number the pod runs as and its files belong to. */
  uid: z.number().int(),
  browserToken: z.string().min(32),
  createdAt: z.string(),
  updatedAt: z.string(),
});
type PodRecord = z.infer<typeof PodRecordSchema>;

export interface CloudAgentOptions {
  region: string;
  agentToken: string;
  stateDir: string;
  /** Local EBS root for fast per-user `/data` (SQLite WAL, home folder, Chromium profile). */
  podsRootDir: string;
  /** Optional separate root (e.g. AWS EFS One Zone at `/mnt/helm-efs`) for per-user `/workspace`. Defaults to `podsRootDir`. */
  workspacesRootDir?: string;
  podImage?: string;
  memoryLimit?: string;
  cpuLimit?: string;
  basePort?: number;
  /** Otherwise as many as fit in the machine's memory. */
  maxPods?: number;
  /** DNS servers for pods. Docker's default is the machine's own, which is often on a private network that pods can't reach. */
  dns?: string[];
  /** The Hub's private address, when only the machine knows where the Hub's name leads. */
  hubIp?: string;
  /** Bytes on the disk that has this folder. */
  diskSpace?: (dir: string) => { free: number; total: number };
  docker?: DockerCommand;
  fetch?: FetchLike;
  log?: (msg: string) => void;
  /** How long a started pod may take to answer. */
  startTimeoutMs?: number;
  /** How often running pods are compared with the current image and settings. */
  reconcileMs?: number;
  /** A request in which nothing moved for this long counts as hung, and does not hold up a new container. */
  hungRequestMs?: number;
}

interface AgentWsData {
  userId: string;
  upstreamUrl: string;
  authorization: string | null;
  upstream?: WebSocket;
  pending: (string | Uint8Array)[];
}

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

/** What differs between people. What every pod has is in Dockerfile.pod. */
export function podEnv(rec: Omit<PodRecord, "port" | "uid" | "createdAt" | "updatedAt" | "containerName" | "userId">): Record<string, string> {
  const tools = (["claude", "codex"] as const).flatMap((type) => {
    const provider = rec.providers.find((p) => p.type === type);
    return provider ? [`${type}=${provider.slug}`] : [];
  });
  return {
    HELM_POD_NAME: `${(rec.userName || rec.userEmail || "cloud").slice(0, 60)}-cloud`,
    HELM_TOKEN: rec.ownerToken,
    HELM_MESH_TOKEN: rec.syncKey,
    HELM_HUB_URL: rec.hubUrl.replace(/\/+$/, ""),
    HELM_HUB_API_KEY: rec.hubApiKey,
    HELM_HUB_TOOLS: tools.join(","),
    HELM_PUBLIC_BROWSER_URL: "ws://public-browser:9222",
    HELM_PUBLIC_BROWSER_TOKEN: rec.browserToken,
  };
}

const GIB = 1024 ** 3;
const BROWSER_MEMORY = "1g";

const bytesOf = (size: string): number => {
  const [, amount, unit] = /^(\d+)([bkmg]?)$/i.exec(size) ?? [];
  if (!amount) throw new Error(`"${size}" is not an amount of memory, such as 4g`);
  return Number(amount) * 1024 ** "bkmg".indexOf(unit!.toLowerCase() || "b");
};

/** How many pods, each with its public browser, can use all the memory they may at once, next to 1 GB for the system. */
export const podsThatFit = (machineMemory: number, podMemory: string): number =>
  Math.max(1, Math.floor((machineMemory - GIB) / (bytesOf(podMemory) + bytesOf(BROWSER_MEMORY))));

const diskSpaceOf = (dir: string) => {
  const { bavail, blocks, bsize } = statfsSync(dir);
  return { free: bavail * bsize, total: blocks * bsize };
};

/**
 * Gives a folder to the pod's user. What a pod wrote as another user (once root, then 1000 for everybody) becomes that user's too;
 * links in there are changed themselves, never what they point at.
 */
async function ownDir(dir: string, uid: number): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.getuid?.() !== 0 || statSync(dir).uid === uid) return;
  const inside = readdirSync(dir).map((name) => join(dir, name));
  if (inside.length && (await Bun.spawn(["chown", "-Rh", `${uid}:${uid}`, "--", ...inside]).exited) !== 0) {
    throw new Error(`could not give ${dir} to the pod's user`);
  }
  chownSync(dir, uid, uid); // Last, because it marks the folder as done.
}

/** Passes a body on, and tells when a part of it went by and when it is over. */
function watched(body: ReadableStream<Uint8Array>, moved: () => void, ended: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        moved();
        if (!done) return controller.enqueue(value);
        ended();
        controller.close();
      } catch (error) {
        ended();
        controller.error(error);
      }
    },
    cancel(reason) {
      ended();
      return reader.cancel(reason);
    },
  });
}

export interface CloudAgentServer {
  app: Hono;
  fetch: (req: Request) => Response | Promise<Response>;
  listen(port?: number, hostname?: string): Server<AgentWsData>;
  /** Moves running pods that are not at work to the current image and settings, and removes images that nothing uses any more. */
  reconcile(): Promise<void>;
  close(): Promise<void>;
}

export function createCloudAgentServer(opts: CloudAgentOptions): CloudAgentServer {
  mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(opts.podsRootDir, { recursive: true, mode: 0o700 });
  const workspacesRootDir = opts.workspacesRootDir?.trim() || opts.podsRootDir;
  mkdirSync(workspacesRootDir, { recursive: true, mode: 0o700 });

  const stateFile = join(opts.stateDir, "pods.json");
  const fetchImpl: FetchLike = opts.fetch ?? ((req, init) => fetch(req, init));
  const log = opts.log ?? ((m: string) => console.error(`[helm-cloud-agent:${opts.region}] ${m}`));
  const containers = new Containers(opts.docker ?? runDocker, log);
  const basePort = opts.basePort ?? 45000;
  const podImage = opts.podImage ?? "helm-cloud-pod:latest";
  const memoryLimit = opts.memoryLimit ?? "4g";
  const maxPods = opts.maxPods ?? podsThatFit(totalmem(), memoryLimit);
  const cpuLimit = opts.cpuLimit ?? "2";
  const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const pods = new Map<string, PodRecord>();

  const newUid = (): number => {
    const taken = [...pods.values()].map(({ uid }) => uid);
    // Also those of people whose pod was deleted, because their files are still here.
    for (const root of [opts.podsRootDir, workspacesRootDir]) {
      for (const dir of readdirSync(root).flatMap((person) => [join(root, person, "data"), join(root, person, "workspace")])) {
        if (existsSync(dir)) taken.push(statSync(dir).uid);
      }
    }
    return Math.max(FIRST_POD_UID - 1, ...taken.filter((uid) => uid <= LAST_POD_UID)) + 1;
  };

  const persist = () => {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...pods.values()], null, 2), { mode: 0o600 });
    renameSync(tmp, stateFile);
  };

  if (existsSync(stateFile)) {
    try {
      for (const raw of JSON.parse(readFileSync(stateFile, "utf8")) as unknown[]) {
        // A pod from when all were user 1000 gets a number of its own here, and its folders with its next container.
        const rec = PodRecordSchema.safeParse({ uid: newUid(), ...(raw as object) });
        if (rec.success) pods.set(rec.data.userId, rec.data);
        else log("skipped a pod in the state file that is not complete; it comes back when its owner uses it");
      }
      persist();
    } catch (err) {
      log(`could not load state file: ${errorText(err)}`);
    }
  }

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

  /* ------------------------------ containers ------------------------------ */

  const networkOf = (containerName: string) => `${containerName}-net`;
  const browserOf = (containerName: string) => `${containerName}-browser`;
  const dirNameOf = (userId: string) => userId.replace(/[^a-zA-Z0-9_-]/g, "_");

  const dns = (opts.dns ?? []).flatMap((server) => ["--dns", server]);

  const browserSpec = (rec: PodRecord, envDir: string): ContainerSpec => ({
    name: browserOf(rec.containerName),
    image: BROWSER_IMAGE,
    options: [
      "--restart", "unless-stopped", "--network", networkOf(rec.containerName), "--network-alias", "public-browser", ...dns,
      "--user", "65534:65534", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--memory", BROWSER_MEMORY, "--memory-swap", BROWSER_MEMORY, "--cpus", "1", "--pids-limit", "256",
    ],
    env: { BLOOD_BROWSER_TOKEN: rec.browserToken },
    envFile: join(envDir, "browser.env"),
  });

  const hubHost = (rec: PodRecord): string[] => {
    const name = new URL(rec.hubUrl).hostname;
    return opts.hubIp && !isIP(name) ? ["--add-host", `${name}:${opts.hubIp}`] : [];
  };

  const podSpec = (rec: PodRecord, envDir: string, dataDir: string, workspaceDir: string): ContainerSpec => ({
    name: rec.containerName,
    image: podImage,
    options: [
      "--restart", "unless-stopped", "--init", "--network", networkOf(rec.containerName), ...dns, ...hubHost(rec), "--user", `${rec.uid}:${rec.uid}`,
      "--security-opt", "no-new-privileges", "--security-opt", `seccomp=${POD_SECCOMP}`,
      "--label", `helm.seccomp=${sha256Hex(readFileSync(POD_SECCOMP, "utf8"))}`, // The path stays the same when the file changes.
      // The second is memory and swap together: without it Docker allows as much swap again on top.
      "--memory", memoryLimit, "--memory-swap", memoryLimit, "--cpus", cpuLimit, "--pids-limit", POD_MAX_PROCESSES,
      "-p", `127.0.0.1:${rec.port}:4242`,
      "-v", `${dataDir}:/data`, "-v", `${workspaceDir}:/workspace`, "-v", `${join(envDir, "passwd")}:/etc/passwd:ro`,
    ],
    env: podEnv(rec),
    envFile: join(envDir, "pod.env"),
    prepare: async () => {
      // ssh, git and Node want a name and a home folder for the user they run as.
      writeFileSync(join(envDir, "passwd"), `root:x:0:0:root:/root:/bin/bash\nhelm:x:${rec.uid}:${rec.uid}::/data/home:/bin/bash\n`, { mode: 0o644 });
      await ownDir(dataDir, rec.uid);
      await ownDir(workspaceDir, rec.uid);
      // A Chromium that was killed leaves its profile locked, in the name of a container that is gone. The next one would
      // take that for another computer's and never open it.
      rmSync(join(dataDir, "browser-profile/SingletonLock"), { force: true });
    },
  });

  const askHealth = (rec: PodRecord): Promise<Response> =>
    fetchImpl(new Request(`http://127.0.0.1:${rec.port}/health`, {
      headers: { authorization: `Bearer ${rec.ownerToken}` }, signal: AbortSignal.timeout(5000),
    }));

  /** The requests on their way to each pod or back, such as a large upload, and when something last moved in them. */
  const passing = new Map<string, Set<{ movedAt: number }>>();
  const isPassing = (userId: string): boolean => {
    const since = Date.now() - (opts.hungRequestMs ?? 2 * 60_000);
    return [...(passing.get(userId) ?? [])].some((request) => request.movedAt > since);
  };
  const startPassing = (userId: string) => {
    const request = { movedAt: Date.now() };
    const open = passing.get(userId) ?? new Set();
    passing.set(userId, open.add(request));
    return { moved: () => { request.movedAt = Date.now(); }, ended: () => { open.delete(request); } };
  };

  /**
   * Whether the pod can be replaced without ending any work in it. One that can't be reached has none, but one that is
   * only slow to answer may have a lot. No new request reaches it meanwhile, so the short ones are over in a moment.
   */
  const isIdle = async (rec: PodRecord): Promise<boolean> => {
    for (let waited = 0; isPassing(rec.userId); waited += 50) {
      if (waited >= 1000) return false;
      await Bun.sleep(50);
    }
    try {
      const health = (await (await askHealth(rec)).json()) as { activeRuns?: number; activeJobs?: number };
      return !health.activeRuns && !health.activeJobs && !isPassing(rec.userId);
    } catch (err) {
      return (err as Error).name !== "TimeoutError";
    }
  };

  const waitHealthy = async (rec: PodRecord): Promise<void> => {
    const deadline = Date.now() + (opts.startTimeoutMs ?? 60_000);
    while (!(await askHealth(rec).then((res) => res.ok, () => false))) {
      if (Date.now() >= deadline) throw new Error(`${rec.containerName} was started but does not answer`);
      await Bun.sleep(250);
    }
  };

  /**
   * What is wrong with the disks that the pods share. Nothing limits what one person puts there, so one can still fill them for everybody:
   * this only says so in time, and keeps new people off. An elastic disk (EFS) never comes near it.
   */
  const diskProblem = (): string | undefined => {
    for (const dir of new Set([opts.podsRootDir, workspacesRootDir])) {
      const { free, total } = (opts.diskSpace ?? diskSpaceOf)(dir);
      if (free < Math.min(total / 10, 50 * GIB)) {
        return `the disk with ${dir} has only ${(free / GIB).toFixed(1)} of ${Math.round(total / GIB)} GB left, so this machine takes no new pods. Who uses it: sudo du -xhd1 ${dir}`;
      }
    }
    return undefined;
  };

  /** Pods known to be up. Any other is looked at, and started if need be, before a request goes to it. */
  const awake = new Set<string>();
  /** One change to a pod's containers at a time. */
  const queues = new Map<string, Promise<unknown>>();
  const inTurn = <T>(userId: string, change: () => Promise<T>): Promise<T> => {
    const turn = (queues.get(userId) ?? Promise.resolve()).then(change);
    queues.set(userId, turn.catch(() => undefined));
    return turn;
  };

  /** The pod as it is now, for use inside a turn: it may have been deleted or changed while the turn was waited for. */
  const current = (userId: string): PodRecord => {
    const rec = pods.get(userId);
    if (!rec) throw new Error("the pod was deleted");
    return rec;
  };

  /** Makes, starts or replaces the pod's containers, inside a turn. True when the pod's own was started. */
  const update = async (rec: PodRecord, mayReplace: () => Promise<boolean>): Promise<boolean> => {
    const userDir = dirNameOf(rec.userId);
    const envDir = join(opts.podsRootDir, userDir);
    mkdirSync(envDir, { recursive: true, mode: 0o700 });
    // Eight addresses each: Docker's own pools run out after about 30 networks. deploy/cloud-pods/setup-host.sh has the range.
    const nth = rec.port - basePort;
    await containers.ensureNetwork(networkOf(rec.containerName), `10.231.${nth >> 5}.${(nth & 31) * 8}/29`);
    try {
      await containers.ensure(browserSpec(rec, envDir), mayReplace);
    } catch (err) {
      log(`no public browser for ${rec.userId}, its pages open in the pod's Chromium: ${errorText(err)}`);
    }
    return containers.ensure(podSpec(rec, envDir, join(envDir, "data"), join(workspacesRootDir, userDir, "workspace")), mayReplace);
  };

  /** Has the pod run, on the current image and settings unless it is at work. Inside a turn. */
  const bringUp = async (rec: PodRecord): Promise<void> => {
    await update(rec, async () => {
      // From here its requests wait for the new container, so that none starts work in the old one or is lost with it.
      const wasAwake = awake.delete(rec.userId);
      const idle = await isIdle(rec);
      if (!idle && wasAwake) awake.add(rec.userId);
      return idle;
    });
    await waitHealthy(rec);
    awake.add(rec.userId);
  };

  const waking = new Map<string, Promise<void>>();
  const wake = async (userId: string): Promise<void> => {
    if (awake.has(userId)) return;
    let turn = waking.get(userId);
    if (!turn) {
      turn = inTurn(userId, () => bringUp(current(userId))).finally(() => waking.delete(userId));
      waking.set(userId, turn);
    }
    await turn;
  };

  const reconcile = async (): Promise<void> => {
    const problem = diskProblem();
    if (problem) log(problem);
    // Here and not when a pod starts, which must not wait for a download.
    await containers.pull(BROWSER_IMAGE).catch((err) => log(`could not get the public browser: ${errorText(err)}`));
    for (const userId of [...pods.keys()]) {
      try {
        await inTurn(userId, async () => {
          const rec = pods.get(userId);
          // A stopped pod stays so. It gets the current image when it is used.
          if (rec && (await containers.status(rec.containerName)) === "running") await bringUp(rec);
        });
      } catch (err) {
        log(`could not update the pod of ${userId}: ${errorText(err)}`);
      }
    }
    await containers.removeOldImages().catch((err) => log(`could not remove old images: ${errorText(err)}`));
  };

  /* -------------------------------- routes -------------------------------- */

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
      problem: diskProblem(),
    }),
  );

  app.get("/agent/pods", async (c) => {
    const list = await Promise.all(
      [...pods.values()].map(async ({ userId, containerName, port, createdAt, updatedAt }) => ({
        userId, containerName, port, createdAt, updatedAt, status: await containers.status(containerName),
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
    if (!pods.has(input.userId)) {
      const problem = pods.size >= maxPods ? `all ${maxPods} places on this machine are taken` : diskProblem();
      if (problem) return c.json({ error: problem }, 507);
    }
    try {
      await inTurn(input.userId, async () => {
        const known = pods.get(input.userId);
        // The Hub gives a pod a new key when a device was signed out. Whoever had that device may have something running in
        // the pod, so that ends now, also in the middle of work.
        if (known?.hubApiKey !== input.hubApiKey) {
          awake.delete(input.userId);
          await containers.stop(input.containerName);
        }
        const now = new Date().toISOString();
        const rec: PodRecord = {
          ...input,
          port: known?.port ?? allocatePort(),
          uid: known?.uid ?? newUid(),
          browserToken: known?.browserToken ?? randomBytes(32).toString("hex"),
          createdAt: known?.createdAt ?? now,
          updatedAt: now,
        };
        pods.set(input.userId, rec);
        persist();
        await bringUp(rec);
      });
      return c.json({ ok: true, region: opts.region });
    } catch (err) {
      log(`ensure failed for ${input.userId}: ${errorText(err)}`);
      return c.json({ error: errorText(err) }, 500);
    }
  });

  /** A change that somebody asked for, to a pod that is there. */
  const changePod = (path: string, change: (rec: PodRecord) => Promise<void>) =>
    app.post(path, async (c) => {
      const userId = c.req.param("userId")!;
      if (!pods.has(userId)) return c.json({ error: "pod not found" }, 404);
      try {
        await inTurn(userId, async () => {
          const rec = current(userId);
          awake.delete(userId);
          await change(rec);
        });
        return c.json({ ok: true });
      } catch (err) {
        return c.json({ error: errorText(err) }, 500);
      }
    });

  // Also for a pod that hangs, so nothing is asked of it first.
  changePod("/agent/pods/:userId/restart", async (rec) => {
    if (!(await update(rec, async () => true))) await containers.restart(rec.containerName);
    await waitHealthy(rec);
    awake.add(rec.userId);
  });

  changePod("/agent/pods/:userId/stop", async (rec) => {
    await containers.stop(rec.containerName);
    await containers.stop(browserOf(rec.containerName));
  });

  /** `?data=1`: also the person's files, for an account that is deleted. A pod that was deleted before may have left some. */
  app.delete("/agent/pods/:userId", async (c) => {
    const userId = c.req.param("userId");
    const withData = c.req.query("data") === "1";
    if (!pods.has(userId) && !withData) return c.json({ error: "pod not found" }, 404);
    try {
      await inTurn(userId, async () => {
        awake.delete(userId);
        const name = pods.get(userId)?.containerName ?? containerNameForUser(userId);
        if (withData) await containers.discard(name);
        else await containers.remove(name);
        await containers.remove(browserOf(name));
        await containers.removeNetwork(networkOf(name));
        if (withData) for (const root of new Set([opts.podsRootDir, workspacesRootDir])) rmSync(join(root, dirNameOf(userId)), { recursive: true, force: true });
        pods.delete(userId);
        persist();
      });
      return c.json({ ok: true, dataDeleted: withData });
    } catch (err) {
      return c.json({ error: errorText(err) }, 500);
    }
  });

  // Internal HTTP / SSE proxy to the user's container loopback port.
  app.all("/agent/proxy/:userId/*", async (c) => {
    const userId = c.req.param("userId");
    const rec = pods.get(userId);
    if (!rec) return c.json({ error: "pod not found on this host" }, 404, { [CLOUD_AGENT_NO_POD_HEADER]: "1" });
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
    for (let attempt = 1; ; attempt++) {
      let request: ReturnType<typeof startPassing> | undefined;
      try {
        await wake(userId);
        request = startPassing(userId);
        const { moved, ended } = request;
        const res = await fetchImpl(new Request(targetUrl, {
          method: c.req.method,
          headers,
          body: hasBody && c.req.raw.body ? watched(c.req.raw.body, moved, () => undefined) : undefined,
          duplex: hasBody ? "half" : undefined,
        } as RequestInit), AS_SENT);
        const outHeaders = new Headers();
        res.headers.forEach((value, key) => {
          if (!HOP_HEADERS.has(key.toLowerCase())) outHeaders.set(key, value);
        });
        // An event stream stays open for as long as somebody listens, and is no work.
        const counts = res.body && !res.headers.get("content-type")?.startsWith("text/event-stream");
        if (!counts) ended();
        return new Response(counts ? watched(res.body!, moved, ended) : res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
      } catch (err) {
        request?.ended();
        // It may have been stopped behind the agent's back: look again. A body can be sent only once.
        const wasUp = awake.delete(userId);
        if (!wasUp || hasBody || attempt > 1) return c.json({ error: `container unreachable: ${errorText(err)}` }, 502);
      }
    }
  });

  let server: Server<AgentWsData> | null = null;
  let reconcileTimer: ReturnType<typeof setInterval> | undefined;

  return {
    app,
    fetch: (req) => app.fetch(req),
    reconcile,
    listen(port = 4444, hostname = "127.0.0.1") {
      void reconcile();
      reconcileTimer = setInterval(() => void reconcile(), opts.reconcileMs ?? 5 * 60_000);
      reconcileTimer.unref();
      server = Bun.serve<AgentWsData>({
        port,
        hostname,
        idleTimeout: 255,
        // As in helmd, which holds each route to its own limit. Bun's default of 128 MB would refuse clips and Cloud folder files.
        maxRequestBodySize: 2 * MAX_CLIP_UPLOAD_BYTES,
        async fetch(req, srv) {
          if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
            if (!isAuthorized(req)) return new Response("unauthorized", { status: 401 });
            const reqUrl = new URL(req.url);
            const m = /^\/agent\/proxy\/([^/]+)(\/.*)?$/.exec(reqUrl.pathname);
            if (!m) return new Response("not found", { status: 404 });
            const userId = decodeURIComponent(m[1]!);
            const rec = pods.get(userId);
            if (!rec) return new Response("pod not found", { status: 404 });
            try {
              await wake(userId);
            } catch (err) {
              return new Response(`container unreachable: ${errorText(err)}`, { status: 502 });
            }
            const suffix = m[2] || "/ws";
            const upstreamUrl = `ws://127.0.0.1:${rec.port}${suffix}${reqUrl.search}`;
            const ok = srv.upgrade(req, {
              data: {
                userId,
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
              awake.delete(data.userId); // The client comes back, and then the pod is looked at.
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
      clearInterval(reconcileTimer);
      if (server) await server.stop(true);
      server = null;
    },
  };
}
