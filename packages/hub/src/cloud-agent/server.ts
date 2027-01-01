import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { MAX_CLIP_UPLOAD_BYTES } from "@helm/protocol";
import type { Server, ServerWebSocket } from "bun";
import { Hono } from "hono";
import { z } from "zod";
import { constantTimeEquals, sha256Hex } from "../auth";
import { AS_SENT, type FetchLike } from "../context";
import { CLOUD_AGENT_NO_POD_HEADER, CLOUD_AGENT_TOKEN_HEADER, containerNameForUser } from "../routes/cloud";
import SECCOMP from "../../../../deploy/cloud-pods/seccomp.json";
import { Containers, runPodman, type ContainerSpec, type PodmanCommand } from "./containers";
import { bytesOf, diskSpaceOf, PodsDisk, runOnMachine, unlockProfile, type MachineCommand } from "./folders";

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
 * What belongs to one person's pod alone comes from its number, which nobody else on the machine ever gets, also after this pod is deleted:
 * port, network, disk limit, and the user numbers it has on the machine. Root and everybody else in a container is there as `first` and up,
 * which is no user of the machine and of no other container: the public browser has numbers of its own too.
 * Nothing else uses these. Logins and what they may give to containers are far below, systemd's containers end at 0x6fffffff, and what it
 * keeps for images of systems begins at 0x7ffe0000.
 */
const USERS_PER_CONTAINER = 0x1_0000;
const FIRST_USER = 0x7000_0000;
const MAX_PODS_EVER = 2000;
const firstUserOf = (number: number) => ({ pod: FIRST_USER + 2 * number * USERS_PER_CONTAINER, browser: FIRST_USER + (2 * number + 1) * USERS_PER_CONTAINER });
/** The pod whose user this is, on the machine. */
const podOfUser = (uid: number) => Math.floor((uid - FIRST_USER) / (2 * USERS_PER_CONTAINER));
/** Who helmd and the agents are in the pod (Dockerfile.pod). */
const HELM_USER = 1000;

/**
 * All that root can do in a pod, and only to what is the pod's own. None of it reaches the machine: root there is one of the users above.
 * Each is here because something failed without it: `apt install` and sudo itself (the first five), a program that runs as another group such
 * as cron's (FSETID), stopping a service (KILL), and Chromium's sandbox (SYS_CHROOT).
 */
const ROOT_MAY = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "FSETID", "KILL", "SYS_CHROOT"];

/** All containers of all pods, which cli.ts holds together to what the machine can spare. */
export const PODS_SLICE = "helmpods.slice";

/**
 * Linux counts threads here, and Chromium alone has hundreds. At the limit its pages break for good and no command starts any more, so this
 * only stops what runs away: a pod's memory is what bounds its work.
 */
const POD_MAX_PROCESSES = "4096";

/** Docker's default profile, plus the user namespaces Chromium's sandbox is made of. */
const POD_SECCOMP = JSON.stringify(SECCOMP);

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
  /** See `firstUserOf`. */
  number: z.number().int(),
  /** Somebody had it stopped: it stays so until it is used, also when the machine starts again. */
  stopped: z.boolean().default(false),
  browserToken: z.string().min(32),
  createdAt: z.string(),
  updatedAt: z.string(),
});
type PodRecord = z.infer<typeof PodRecordSchema>;
const StateSchema = z.object({ next: z.number().int(), pods: z.array(z.unknown()) });

export interface CloudAgentOptions {
  region: string;
  agentToken: string;
  stateDir: string;
  /** For each person's `/data` (SQLite WAL, home folder, Chromium profile), on a fast local disk with XFS and its project quotas. */
  podsRootDir: string;
  /** For each person's `/workspace`, `podsRootDir` by default. Another disk, such as AWS EFS, has no limit per person. */
  workspacesRootDir?: string;
  podImage?: string;
  /** The most one pod can use. What needs more is killed, in that pod only. */
  memoryLimit?: string;
  cpuLimit?: string;
  /** The most a person's files can take on the local disk. */
  diskLimit?: string;
  /** The same for what is installed or written in the pod outside of those, which lasts until the next update. */
  systemDiskLimit?: string;
  basePort?: number;
  maxPods: number;
  /** DNS servers for pods. Podman's default is the machine's own, which is often on a private network that pods can't reach. */
  dns?: string[];
  /** The Hub's private address, when only the machine knows where the Hub's name leads. */
  hubIp?: string;
  /** Bytes on the disk that has this folder. */
  diskSpace?: (dir: string) => { free: number; total: number };
  podman?: PodmanCommand;
  /** Runs the programs that hold people to their limits on the disk. Only root can. */
  machine?: MachineCommand;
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
export function podEnv(rec: Omit<PodRecord, "number" | "stopped" | "createdAt" | "updatedAt" | "containerName" | "userId">): Record<string, string> {
  const tools = (["claude", "codex"] as const).flatMap((type) => {
    const provider = rec.providers.find((p) => p.type === type);
    return provider ? [`${type}=${provider.slug}`] : [];
  });
  return {
    HELM_OWNER_NAME: rec.userName || rec.userEmail.split("@")[0]!,
    HELM_OWNER_EMAIL: rec.userEmail,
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

/** What the machine's memory leaves for pods: an eighth, at least 1 GB and at most 4, is for the machine itself. */
export const memoryForPods = (machine: number): number => Math.floor(machine - Math.min(4 * GIB, Math.max(GIB, machine / 8)));

/** How many pods get a place when each, with its public browser, counts as `room`. That is less than they may use, because few work at once. */
export const podsThatFit = (machine: number, room: string): number => Math.max(1, Math.floor(memoryForPods(machine) / bytesOf(room)));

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
  const basePort = opts.basePort ?? 45000;
  const podImage = opts.podImage ?? "helm-cloud-pod:latest";
  const memoryLimit = opts.memoryLimit ?? "4g";
  const cpuLimit = opts.cpuLimit ?? "2";
  const diskLimit = opts.diskLimit ?? "50g";
  const systemDiskLimit = opts.systemDiskLimit ?? "20g";
  const disk = new PodsDisk({
    root: opts.podsRootDir, limits: { person: diskLimit, system: systemDiskLimit }, space: opts.diskSpace ?? diskSpaceOf, log,
    machine: opts.machine ?? (process.getuid?.() === 0 ? runOnMachine : undefined),
  });

  let closing = false;
  /** What Podman is changing. */
  const underWay = new Set<Promise<unknown>>();
  const makeRoom = () => disk.makeRoom().catch((err) => log(`could not make room on the pods' disk: ${errorText(err)}`));
  const containers = new Containers(async (args) => {
    await makeRoom();
    if (["start", "stop", "rm", "run"].includes(args[0]!)) {
      await disk.letPodmanWork().catch((err) => log(`could not give containers room to start and end: ${errorText(err)}`));
    }
    // Not an answer: that could be taken for a container that isn't there.
    if (closing) throw new Error("the agent is stopping");
    const command = (opts.podman ?? runPodman)(args);
    if (args[0] === "pull") return command; // Can take minutes, and begins again the next time.
    underWay.add(command);
    return command.finally(() => underWay.delete(command));
  }, log);
  const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const pods = new Map<string, PodRecord>();
  /** As they are in the state file: pods from before an update of the agent, which lack something it needs now. They keep their places. */
  const incomplete = new Map<string, unknown>();

  let next = 0;

  /** The number of somebody's new pod: the one that their files here are from, so that these are theirs as they are, or a new one. */
  const numberFor = (userId: string): number => {
    const taken = new Set([...pods.values()].map(({ number }) => number));
    // Of everybody, in case the state file was lost.
    for (const root of [opts.podsRootDir, workspacesRootDir]) {
      for (const person of readdirSync(root)) {
        for (const dir of [join(root, person, "data"), join(root, person, "workspace")]) {
          const number = existsSync(dir) ? podOfUser(statSync(dir).uid) : -1;
          if (number < 0) continue;
          if (person === dirNameOf(userId) && number < MAX_PODS_EVER && !taken.has(number)) return number;
          next = Math.max(next, number + 1);
        }
      }
    }
    if (next >= MAX_PODS_EVER) throw new Error(`this machine has had ${MAX_PODS_EVER} pods, and no user numbers for another: set a new one up`);
    return next++;
  };

  const persist = () => {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ next, pods: [...pods.values(), ...incomplete.values()] }, null, 2), { mode: 0o600 });
    renameSync(tmp, stateFile);
  };

  if (existsSync(stateFile)) {
    try {
      const state = StateSchema.parse(JSON.parse(readFileSync(stateFile, "utf8")));
      next = state.next;
      for (const raw of state.pods) {
        const rec = PodRecordSchema.safeParse(raw);
        if (rec.success) {
          pods.set(rec.data.userId, rec.data);
          continue;
        }
        const { userId } = PodRecordSchema.pick({ userId: true }).safeParse(raw).data ?? {};
        if (userId) incomplete.set(userId, raw);
        log("skipped a pod in the state file that is not complete; it comes back when its owner uses it");
      }
    } catch (err) {
      log(`could not load state file: ${errorText(err)}`);
    }
  }
  // Written here, because the agent is one file without the repository.
  const seccompFile = join(opts.stateDir, "seccomp.json");
  writeFileSync(seccompFile, POD_SECCOMP);

  const isAuthorized = (req: Request): boolean => {
    const presented = req.headers.get(CLOUD_AGENT_TOKEN_HEADER)?.trim();
    return !!presented && constantTimeEquals(presented, opts.agentToken);
  };

  /* ------------------------------ containers ------------------------------ */

  const networkOf = (rec: PodRecord) => `${rec.containerName}-net${rec.number}`; // Its addresses come from the number too.
  const browserOf = (containerName: string) => `${containerName}-browser`;
  const dirNameOf = (userId: string) => userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const portOf = (rec: PodRecord) => basePort + rec.number;
  /** Eight addresses each: the network's own, the machine's, the pod's, the browser's. deploy/cloud-pods/setup-host.sh has the whole range. */
  const addressOf = (rec: PodRecord, nth: number) => `10.231.${rec.number >> 5}.${(rec.number & 31) * 8 + nth}`;
  const podAddress = (rec: PodRecord) => addressOf(rec, 2);
  const browserAddress = (rec: PodRecord) => addressOf(rec, 3);

  const dns = (opts.dns ?? []).flatMap((server) => ["--dns", server]);

  const everyContainer = (rec: PodRecord, firstUser: number, memory: string) => [
    "--restart", "on-failure:10", "--cgroup-parent", PODS_SLICE, "--no-healthcheck",
    "--uidmap", `0:${firstUser}:${USERS_PER_CONTAINER}`, "--gidmap", `0:${firstUser}:${USERS_PER_CONTAINER}`, "--cap-drop", "ALL",
    // The second is memory and swap together.
    "--memory", memory, "--memory-swap", memory,
    // The machine drops a pod's IPv6 too (setup-host.sh). Without it here nothing in the pod tries it first.
    "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--sysctl", "net.ipv6.conf.default.disable_ipv6=1",
    "--network", networkOf(rec), ...dns,
  ];

  const browserSpec = (rec: PodRecord, envDir: string): ContainerSpec => ({
    name: browserOf(rec.containerName),
    image: BROWSER_IMAGE,
    options: [
      ...everyContainer(rec, firstUserOf(rec.number).browser, BROWSER_MEMORY), "--ip", browserAddress(rec),
      "--user", "65534:65534", "--read-only", "--tmpfs", "/tmp", "--security-opt", "no-new-privileges", "--cpus", "1", "--pids-limit", "256",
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
      ...everyContainer(rec, firstUserOf(rec.number).pod, memoryLimit), "--ip", podAddress(rec), "--add-host", `public-browser:${browserAddress(rec)}`, ...hubHost(rec),
      ...ROOT_MAY.flatMap((capability) => ["--cap-add", capability]), "--security-opt", `seccomp=${seccompFile}`,
      // Only in the pod's own network: nginx and others from Debian want port 80, and ping works without the right to send any packet.
      "--sysctl", "net.ipv4.ip_unprivileged_port_start=0", "--sysctl", "net.ipv4.ping_group_range=0 65535",
      "--label", `helm.seccomp=${sha256Hex(POD_SECCOMP)}`, // The path stays the same when the file changes.
      "--label", `helm.disk=${diskLimit}`, // `prepare` sets it, so another one needs a new container too.
      "--init", "--cpus", cpuLimit, "--pids-limit", POD_MAX_PROCESSES,
      "--storage-opt", `size=${systemDiskLimit}`, "--storage-opt", "inodes=2000000",
      "-p", `127.0.0.1:${portOf(rec)}:4242`, "-v", `${dataDir}:/data`, "-v", `${workspaceDir}:/workspace`,
    ],
    env: podEnv(rec),
    envFile: join(envDir, "pod.env"),
    prepare: async () => {
      await disk.prepareFolders({ dirs: [dataDir, workspaceDir], uid: firstUserOf(rec.number).pod + HELM_USER, id: rec.number + 1 });
      // On a network disk root in the pod is a stranger, and couldn't start a command from here. Nobody else gets this far: the folder above is closed.
      chmodSync(workspaceDir, 0o755);
      unlockProfile(dataDir);
    },
  });

  const askHealth = (rec: PodRecord): Promise<Response> =>
    fetchImpl(new Request(`http://127.0.0.1:${portOf(rec)}/health`, {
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
   * What is wrong with the disks that the pods share. One person can't fill them, but all together can, when the limits add up to more: this
   * says so in time, and keeps new people off. Podman's own data is on the same disk as `/data` (setup-host.sh). EFS never comes near it.
   */
  const diskProblem = (): string | undefined => {
    for (const dir of new Set([opts.podsRootDir, workspacesRootDir])) {
      const { free, total } = (opts.diskSpace ?? diskSpaceOf)(dir);
      if (free < Math.min(total / 10, 50 * GIB)) {
        return `the disk with ${dir} has only ${(free / GIB).toFixed(1)} of ${Math.round(total / GIB)} GB left, so this machine takes no new pods${disk.full ? ", and nobody in a pod can write more there" : ""}. Who uses it: sudo xfs_quota -xc 'report -ph' ${dir}`;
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

  /** Makes, starts or replaces the pod's containers, inside a turn. */
  const update = async (rec: PodRecord, mayReplace: () => Promise<boolean>): Promise<void> => {
    const userDir = dirNameOf(rec.userId);
    const envDir = join(opts.podsRootDir, userDir);
    mkdirSync(envDir, { recursive: true, mode: 0o700 });
    rec.stopped = false;
    persist();
    await containers.ensureNetwork(networkOf(rec), `${addressOf(rec, 0)}/29`);
    try {
      await containers.ensure(browserSpec(rec, envDir), mayReplace);
    } catch (err) {
      log(`no public browser for ${rec.userId}, its pages open in the pod's Chromium: ${errorText(err)}`);
    }
    await containers.ensure(podSpec(rec, envDir, join(envDir, "data"), join(workspacesRootDir, userDir, "workspace")), mayReplace);
    await makeRoom();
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
    await disk.keepReserve().catch((err) => log(`could not keep room on the pods' disk: ${errorText(err)}`));
    const problem = diskProblem();
    if (problem) log(problem);
    // Here and not when a pod starts, which must not wait for a download.
    await containers.pull(BROWSER_IMAGE).catch((err) => log(`could not get the public browser: ${errorText(err)}`));
    for (const userId of [...pods.keys()]) {
      if (closing) return;
      try {
        await inTurn(userId, async () => {
          const rec = pods.get(userId);
          // This also starts them again with the machine. A stopped pod stays so, and gets the current image when it is used.
          if (rec && !rec.stopped) await bringUp(rec);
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
      podCount: pods.size + incomplete.size,
      maxPods: opts.maxPods,
      podImage,
      problem: diskProblem(),
    }),
  );

  app.get("/agent/pods", async (c) => {
    const list = await Promise.all(
      [...pods.values()].map(async ({ userId, containerName, createdAt, updatedAt }) => ({
        userId, containerName, createdAt, updatedAt, status: await containers.status(containerName),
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
    let noRoom: string | undefined;
    try {
      await inTurn(input.userId, async () => {
        const known = pods.get(input.userId);
        // The Hub gives a pod a new key when a device was signed out. Whoever had that device may have something running in
        // the pod, so that ends now, also in the middle of work.
        if (known?.hubApiKey !== input.hubApiKey) {
          awake.delete(input.userId);
          await containers.stop(input.containerName);
        }
        // Nothing may be awaited from here until the place is taken: others ask at the same moment.
        if (!known && !incomplete.has(input.userId)) {
          noRoom = pods.size + incomplete.size >= opts.maxPods ? `all ${opts.maxPods} places on this machine are taken` : diskProblem();
          if (noRoom) return;
        }
        const now = new Date().toISOString();
        const rec: PodRecord = {
          ...input,
          number: known?.number ?? numberFor(input.userId),
          stopped: false,
          browserToken: known?.browserToken ?? randomBytes(32).toString("hex"),
          createdAt: known?.createdAt ?? now,
          updatedAt: now,
        };
        pods.set(input.userId, rec);
        incomplete.delete(input.userId);
        persist();
        await bringUp(rec);
      });
      return noRoom ? c.json({ error: noRoom }, 507) : c.json({ ok: true, region: opts.region });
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
    await containers.stop(rec.containerName);
    await update(rec, async () => true);
    await waitHealthy(rec);
    awake.add(rec.userId);
  });

  changePod("/agent/pods/:userId/stop", async (rec) => {
    rec.stopped = true;
    persist();
    await containers.stop(rec.containerName);
    await containers.stop(browserOf(rec.containerName));
  });

  /** `?data=1`: also the person's files, for an account that is deleted. A pod that was deleted before may have left some. */
  app.delete("/agent/pods/:userId", async (c) => {
    const userId = c.req.param("userId");
    const withData = c.req.query("data") === "1";
    if (!pods.has(userId) && !incomplete.has(userId) && !withData) return c.json({ error: "pod not found" }, 404);
    try {
      await inTurn(userId, async () => {
        awake.delete(userId);
        const rec = pods.get(userId);
        const name = rec?.containerName ?? containerNameForUser(userId);
        await containers.remove(name);
        await containers.remove(browserOf(name));
        if (rec) await containers.removeNetwork(networkOf(rec));
        if (withData) for (const root of new Set([opts.podsRootDir, workspacesRootDir])) rmSync(join(root, dirNameOf(userId)), { recursive: true, force: true });
        pods.delete(userId);
        incomplete.delete(userId);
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
    const targetUrl = `http://127.0.0.1:${portOf(rec)}${suffix}${reqUrl.search}`;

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
            const upstreamUrl = `ws://127.0.0.1:${portOf(rec)}${suffix}${reqUrl.search}`;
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
      closing = true;
      clearInterval(reconcileTimer);
      if (server) await server.stop(true);
      server = null;
      // One that is cut off in the middle can leave a container that runs and that nobody reaches. The next agent does what is left to do.
      await Promise.allSettled(underWay);
    },
  };
}
