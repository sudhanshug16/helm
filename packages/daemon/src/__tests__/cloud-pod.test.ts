import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { HUB_SETTING_KEY } from "@helm/protocol";
import { FakeDocker } from "../../../hub/src/__tests__/fake-docker";
import { createCloudAgentServer, podEnv } from "../../../hub/src/cloud-agent/server";
import { createHubServer } from "../../../hub/src/server";
import { resolveConfig } from "../config";
import { setupToolsFromEnv } from "../hub/tool-config";
import { cleanupDirs, OWNER_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

/** What only a Cloud Pod has: its image and the environment the Cloud Pod Agent gives it. */

const ROOT = resolve(import.meta.dir, "../../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const failed = (tool: string, error: Error) => { throw new Error(`${tool}: ${error.message}`); };

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  cleanupDirs();
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-cloud-pod-"));
  dirs.push(dir);
  return dir;
};

const stages = read("deploy/cloud-pods/Dockerfile.pod").replace(/^#.*$/gm, "").replace(/\\\n/g, " ").split(/^FROM /m);
const image = stages.at(-1)!;
const imageEnv = Object.fromEntries([...image.match(/^ENV (.+)$/m)![1]!.matchAll(/(\w+)=(\S+)/g)].map(([, name, value]) => [name!, value!]));
const env = {
  ...imageEnv,
  ...podEnv({
    userEmail: "ada@example.com", userName: "Ada", ownerToken: "hcp_owner_token", syncKey: "sync_key_1234", hubUrl: "http://127.0.0.1:9", hubApiKey: "hk_pod_key",
    providers: [{ type: "claude", slug: "team-claude" }, { type: "codex", slug: "team-codex" }], browserToken: "t".repeat(64),
  }),
};

test("helmd knows every setting a pod is given, and there is no way in without a token", () => {
  const src = join(ROOT, "packages/daemon/src");
  const code = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.includes("__tests__")).map((file) => readFileSync(join(src, file), "utf8")).join("\n");
  const names = Object.keys(env).filter((name) => name.startsWith("HELM_"));
  expect(names).toContain("HELM_PUBLIC_BROWSER_TOKEN");
  expect(names.filter((name) => !new RegExp(`\\b${name}\\b`).test(code))).toEqual([]);
  expect(resolveConfig({ dataDir: tempDir() }, env)).toMatchObject({ allowLoopbackNoAuth: false, host: "0.0.0.0", tailscale: false, ownerToken: "hcp_owner_token" });
});

test("the pod runs as a user, with its home on the data volume, and its agents start in the synced folder", () => {
  expect(image).toMatch(/^USER 1000:1000$/m);
  expect(imageEnv.HOME).toBe("/data/home");
  expect(image).toContain(`usermod -l helm -d ${imageEnv.HOME} node`);
  // Agents without a folder of their own work in helmd's.
  expect(image.match(/^WORKDIR (.+)$/gm)).toEqual([`WORKDIR ${imageEnv.HELM_CLOUD_WORKSPACE_DIR}`]);
  expect(image).not.toMatch(/no-sandbox|\|\| true/);
});

test("the images have every folder they are built from", () => {
  for (const name of ["pod", "agent"]) {
    const copied = [...read(`deploy/cloud-pods/Dockerfile.${name}`).matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap(([, from]) => from!.split(" "));
    const allowed = read(`deploy/cloud-pods/Dockerfile.${name}.dockerignore`).split("\n").filter((line) => line.startsWith("!")).map((line) => line.slice(1));
    const inside = (folders: string[]) => (path: string) => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
    expect(copied.length).toBeGreaterThan(4);
    expect(copied.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
    expect(copied.filter((path) => !inside(allowed)(path))).toEqual([]);
    // CI builds the images when one of these changes. Of the packages themselves it only follows what is about pods.
    const followed = (path: string) => [...read(".github/workflows/cloud-pods.yml").matchAll(/^ {6}- "(.+)"$/gm)].some(([, glob]) => new Bun.Glob(glob!).match(path) || glob === `${path}/**`);
    expect(copied.filter((path) => !/^packages\/\w+$/.test(path) && !followed(path))).toEqual([]);
  }
});

test("whoever follows the commands gets a helmd that knows its version", () => {
  for (const [file, command, version] of [
    ["setup-host.sh", /docker build .*Dockerfile\.pod/g, '--build-arg "HELM_BUILD_VERSION=$VERSION"'],
    ["Dockerfile.pod", /docker build .*Dockerfile\.pod/g, "--build-arg HELM_BUILD_VERSION="],
    ["provision-aws.sh", /git archive .*setup-host\.sh.*/g, "--version"],
    ["README.md", /git archive .*setup-host\.sh.*/g, "--version $(git describe --tags)"],
    ["smoke.ts", /sudo .*setup-host\.sh.*/g, "--version ${VERSION}"],
  ] as const) {
    const commands = read(`deploy/cloud-pods/${file}`).match(command) ?? [];
    expect([file, commands.length > 0, commands.filter((line) => !line.includes(version))]).toEqual([file, true, []]);
  }
});

test("a host has the firewall before any pod, and it knows the pods' networks", async () => {
  const setup = read("deploy/cloud-pods/setup-host.sh");
  const [rules, start] = ["nft -f /etc/helm-pods.nft\n", "docker compose -f deploy/cloud-pods/docker-compose.yml up"].map((command) => setup.indexOf(command));
  expect(rules).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(rules!);
  const c = await cloud();
  await c.asOwner("POST", "/api/cloud/pod/ensure", {});
  const create = c.docker.calls.find(([what, how]) => what === "network" && how === "create")!;
  const [, prefix] = setup.match(/^PODS=(\d+\.\d+\.)0\.0\/16 /m)!;
  expect(create[create.indexOf("--subnet") + 1]).toStartWith(prefix!);
});

test("a pod starts, and sets up the other CLI, when a CLI's settings file is broken", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude/settings.json"), '{ "model": "opus", }');
  const t = await startDaemon({ env: { HOME: home, HELM_DATA_DIR: home, HELM_HUB_URL: "http://127.0.0.1:9", HELM_HUB_API_KEY: "hk_first", HELM_HUB_TOOLS: "claude=c,codex=x" } });
  cleanups.push(() => t.stop());
  expect(readFileSync(join(home, ".claude/settings.json"), "utf8")).toBe('{ "model": "opus", }');
  expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toContain("http://127.0.0.1:9/p/x/v1");
});

const workIn = async ({ daemon }: Awaited<ReturnType<typeof startDaemon>>) =>
  (await (await fetch(`${daemon.url}/health`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } })).json()) as { activeRuns: number; activeJobs: number };

test("a pod says it is at work during an App Builder edit and an automation", async () => {
  const t = await startDaemon();
  cleanups.push(() => t.stop());
  const { studio, automationStore, automationRunner } = t.daemon;
  expect(await workIn(t)).toMatchObject({ activeRuns: 0, activeJobs: 0 });

  const edit = Promise.withResolvers<void>();
  t.llm.setScript(async () => { await edit.promise; return { text: "{}" }; });
  const { draft } = studio.create({ name: "Home" });
  studio.jobs.ask({ appId: draft.id, anchor: { kind: "app" }, prompt: "Rename the app", baseRevision: draft.revision });
  expect((await workIn(t)).activeJobs).toBe(1);

  const step = Promise.withResolvers<void>();
  automationStore.save({ manifest: { id: "slow", name: "Slow", kind: "headless" }, code: "export async function run(ctx) { await ctx.input.step; }" });
  const run = automationRunner.run("slow", { input: { step: step.promise } });
  expect((await workIn(t)).activeJobs).toBe(2);
  step.resolve();
  expect((await run).status).toBe("ok");
  expect((await workIn(t)).activeJobs).toBe(1);
  edit.resolve();
  await until(async () => (await workIn(t)).activeJobs === 0);
});

test("a pod counts only its own runs as work, not those synced from other computers", async () => {
  const [laptop, pod] = [await startDaemon(), await startDaemon()];
  cleanups.push(() => laptop.stop(), () => pod.stop());
  const activeRuns = async () => (await workIn(pod)).activeRuns;
  const start = ({ core }: typeof pod.daemon) => core.startRun({ agentId: core.roles.list()[0]!.id, threadId: core.createThread({ title: "x" }).id });
  for (const t of [laptop, pod]) t.daemon.runtime.stop(); // The runs stay queued.
  start(laptop.daemon);
  pod.daemon.core.pullFrom(laptop.daemon.core);
  expect(pod.daemon.core.listActiveRuns()).toHaveLength(1);
  expect(await activeRuns()).toBe(0);
  start(pod.daemon);
  expect(await activeRuns()).toBe(1);
});

test("Claude Code and Codex work through the Hub, and get their own login back when the Hub stops offering it", () => {
  const home = tempDir();
  const pod = { ...env, HOME: home, HELM_DATA_DIR: home };
  const claude = () => JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).env ?? {};
  const codex = () => readFileSync(join(home, ".codex/config.toml"), "utf8");
  setupToolsFromEnv(pod, failed);
  expect(claude()).toMatchObject({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9/p/team-claude", ANTHROPIC_AUTH_TOKEN: "hk_pod_key" });
  expect(Bun.TOML.parse(codex())).toMatchObject({
    model_provider: "helm", model_providers: { helm: { base_url: "http://127.0.0.1:9/p/team-codex/v1", experimental_bearer_token: "hk_pod_key" } },
  });
  setupToolsFromEnv({ ...pod, HELM_HUB_API_KEY: "hk_next", HELM_HUB_TOOLS: "claude=team-claude" }, failed);
  expect(claude().ANTHROPIC_AUTH_TOKEN).toBe("hk_next");
  expect(Bun.TOML.parse(codex())).toEqual({});

  // Only a pod has the variable. A computer's own CLI settings are its owner's.
  const laptop = tempDir();
  setupToolsFromEnv({ ...pod, HOME: laptop, HELM_DATA_DIR: laptop, HELM_HUB_TOOLS: undefined }, failed);
  expect(readdirSync(laptop)).toEqual([]);
});

test("a pod uses the Hub key it was started with, also after another one, and keeps it out of the shared secrets", async () => {
  const home = tempDir();
  const t = await startDaemon({ env: { HOME: home, HELM_DATA_DIR: home, HELM_HUB_URL: "http://127.0.0.1:9", HELM_HUB_API_KEY: "hk_first" } });
  cleanups.push(() => t.stop());
  t.daemon.secrets.set("hub_api_key", "hk_of_the_laptop");
  expect(t.daemon.hubClient.getActiveConnection()).toEqual({ url: "http://127.0.0.1:9", apiKey: "hk_first" });
  t.daemon.hubClient.bootstrapFromEnv({ HELM_HUB_URL: "http://127.0.0.1:9", HELM_HUB_API_KEY: "hk_second" });
  expect(t.daemon.hubClient.getActiveConnection()?.apiKey).toBe("hk_second");
  expect(t.daemon.secrets.resolveRef("secret:hub_api_key")).toBe("hk_of_the_laptop");
});

test("a pod is on its Hub without changing the Hub settings it shares with the owner's computers", async () => {
  const home = tempDir();
  const t = await startDaemon({ env: { HOME: home, HELM_DATA_DIR: home, HELM_HUB_URL: "http://127.0.0.1:9", HELM_HUB_API_KEY: "hk_first" } });
  cleanups.push(() => t.stop());
  const { hubClient, core } = t.daemon;
  const shared = () => core.settings.get<Record<string, unknown> | undefined>(HUB_SETTING_KEY, undefined);
  expect(hubClient.getConfig()).toMatchObject({ url: "http://127.0.0.1:9", enabled: true });
  expect(shared()).toBeUndefined();
  // The owner turned the Hub off on a laptop, and changes something else through the pod.
  core.settings.set(HUB_SETTING_KEY, { url: "https://hub.example.com", enabled: false, proxyLlm: true });
  await hubClient.configure({ proxyDictation: true });
  expect(shared()).toMatchObject({ url: "https://hub.example.com", enabled: false, proxyLlm: true, proxyDictation: true });
  expect(hubClient.getActiveConnection()).toEqual({ url: "http://127.0.0.1:9", apiKey: "hk_first" });
});

/**
 * A Hub, a Cloud Pod Agent and a laptop. Only Docker is not real: the pod's container is a helmd here, with the image's and the agent's
 * environment, on the folders the agent mounts.
 */
async function cloud() {
  const root = tempDir();
  const docker = new FakeDocker();
  let pod: TestDaemon | undefined;
  cleanups.push(async () => pod?.stop());
  const start = async (args: string[], envFile: string) => {
    const mounts = args.flatMap((arg, i) => (args[i - 1] === "-v" ? [arg.split(":") as [string, string]] : []));
    const onHost = (value: string) => mounts.reduce((path, [host, inside]) => (path === inside || path.startsWith(`${inside}/`) ? host + path.slice(inside.length) : path), value);
    const given = envFile.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]);
    const env: Record<string, string> = Object.fromEntries([...Object.entries(imageEnv), ...given].map(([name, value]) => [name, onHost(value!)]));
    const dataDir = env.HELM_DATA_DIR!;
    pod = await startDaemon({ env, config: { dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: env.HELM_TOKEN, meshToken: env.HELM_MESH_TOKEN, podName: env.HELM_POD_NAME } });
  };
  const agentToken = "hca_test_secret_token_123456";
  const agent = createCloudAgentServer({
    region: "us-east-1", agentToken, stateDir: join(root, "state"), podsRootDir: join(root, "ebs"), workspacesRootDir: join(root, "efs"), log: () => {},
    diskSpace: () => ({ free: 900e9, total: 1000e9 }),
    docker: async (args) => {
      const isPod = /^helm-pod-(?!.*-(browser|net)$)/.test(args[0] === "run" ? args[args.indexOf("--name") + 1]! : args.at(-1)!);
      if (isPod && args[0] === "stop") {
        await pod?.stop();
        pod = undefined;
      }
      const result = await docker.run(args);
      if (isPod && result.ok && ["run", "start"].includes(args[0]!)) {
        const { args: options, env } = [...docker.containers].find(([name]) => !name.endsWith("-browser"))![1];
        await start(options, env);
      }
      return result;
    },
    fetch: (req, init) => {
      const url = new URL(req.url);
      if (!pod) throw new Error("connection refused");
      return fetch(new Request(`${pod.url}${url.pathname}${url.search}`, req), init);
    },
  });
  const agentUrl = `http://127.0.0.1:${agent.listen(0).port}`;
  cleanups.push(() => agent.close());
  const hub = createHubServer({ dataDir: join(root, "hub"), env: {}, log: () => {} });
  const hubUrl = `http://127.0.0.1:${hub.listen(0).port}`;
  cleanups.push(() => hub.close());

  const call = async (key: string, method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${hubUrl}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  await call(hub.adminKey, "POST", "/api/admin/cloud/hosts", { region: "us-east-1", label: "East", endpointUrl: agentUrl, agentToken });
  const { user, apiKey } = await call(hub.adminKey, "POST", "/api/admin/users", { email: "ada@example.com", name: "Ada" });
  const userDir = user.id as string;
  const laptopFolder = join(root, "laptop");
  const home = tempDir();
  const laptop = await startDaemon({ env: { HOME: home, HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey.key, HELM_CLOUD_WORKSPACE_DIR: laptopFolder } });
  cleanups.push(() => laptop.stop());
  return {
    root, docker, agent, laptop, laptopFolder, hubUrl, userKey: apiKey.key as string,
    workspace: join(root, "efs", userDir, "workspace"),
    asOwner: (method: string, path: string, body?: unknown) => call(apiKey.key, method, path, body),
    /** Through the Hub and the agent, as an app does it. */
    syncPod: async () => {
      const { ok, result, error } = await call(apiKey.key, "POST", "/pods/me/api/rpc", { id: "sync", method: "hub.files.syncNow", params: {} });
      if (!ok) throw new Error(error.message);
      return result.files as { uploaded: number; downloaded: number; deleted: number; conflicts: number };
    },
    podStatus: () => pod!.daemon.hubSync.getStatus(),
  };
}

test("the pod's /workspace is the owner's Cloud folder, and its files survive a new container and a disk that isn't there", async () => {
  const c = await cloud();
  const nothing = { uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0 };
  const inPod = (name: string) => join(c.workspace, name);
  const onLaptop = (name: string) => join(c.laptopFolder, name);
  const syncLaptop = async () => (await c.laptop.daemon.hubSync.syncNow()).files;
  mkdirSync(c.laptopFolder);
  writeFileSync(onLaptop("run.sh"), "#!/bin/sh");
  chmodSync(onLaptop("run.sh"), 0o755);
  writeFileSync(onLaptop("plan.md"), "plan");
  await syncLaptop();
  await c.asOwner("POST", "/api/cloud/pod/ensure", {});
  expect(await c.syncPod()).toEqual({ ...nothing, downloaded: 2 });
  expect(statSync(inPod("run.sh")).mode & 0o100).toBe(0o100);
  // A phone puts a file into the pod, which doesn't replace one that is there.
  await c.asOwner("PUT", "/pods/me/api/files/content?path=photo.txt", "photo");
  await expect(c.asOwner("PUT", "/pods/me/api/files/content?path=plan.md", "other")).rejects.toThrow("409");
  writeFileSync(inPod("report.md"), "report");
  await c.syncPod();
  expect(await syncLaptop()).toEqual({ ...nothing, downloaded: 2 });
  expect(readFileSync(onLaptop("report.md"), "utf8")).toBe("report");

  // While a new container is made from a new image, the agent's last file is not synced yet and the laptop goes on.
  writeFileSync(inPod("late.md"), "late");
  rmSync(onLaptop("plan.md"));
  writeFileSync(onLaptop("report.md"), "edited");
  c.docker.images["helm-cloud-pod:latest"] = "sha256:two";
  await c.agent.reconcile();
  expect(c.docker.did("run").filter((name) => !name.endsWith("-browser"))).toHaveLength(2);
  await syncLaptop();
  expect(await c.syncPod()).toEqual({ uploaded: 1, downloaded: 1, deleted: 1, conflicts: 0 });
  expect([existsSync(inPod("plan.md")), readFileSync(inPod("report.md"), "utf8")]).toEqual([false, "edited"]);
  expect(await syncLaptop()).toEqual({ ...nothing, downloaded: 1 });

  // The network disk isn't mounted: the agent makes an empty folder in its place, which says nothing about the owner's files.
  c.docker.images["helm-cloud-pod:latest"] = "sha256:three";
  renameSync(join(c.root, "efs"), join(c.root, "efs-away"));
  await c.agent.reconcile();
  expect(existsSync(c.workspace)).toBe(true);
  await expect(c.syncPod()).rejects.toThrow("missing, or another folder is in its place");
  expect(c.podStatus().decision).toEqual({ kind: "folder", count: 0 });
  expect(readdirSync(c.workspace)).toEqual([]);
  expect(await syncLaptop()).toEqual(nothing);
  rmSync(join(c.root, "efs"), { recursive: true });
  renameSync(join(c.root, "efs-away"), join(c.root, "efs"));
  expect(await c.syncPod()).toEqual(nothing);
}, 30_000);

test("long lists of chats come through the Hub packed as the pod sent them, and plain for who can't unpack", async () => {
  const c = await cloud();
  await c.asOwner("POST", "/api/cloud/pod/ensure", {});
  const json = async (res: Response) => (await res.json()) as { ok: boolean; result: unknown };
  const rpc = (method: string, params: unknown, acceptEncoding: string, decompress = true) => fetch(`${c.hubUrl}/pods/me/api/rpc`, {
    method: "POST", body: JSON.stringify({ id: "list", method, params }), decompress,
    // The Hub's own reverse proxy says who asks. To a real container nobody is on its machine, with or without this.
    headers: { authorization: `Bearer ${c.userKey}`, "content-type": "application/json", "accept-encoding": acceptEncoding, "x-forwarded-for": "203.0.113.7" },
  });
  const titles = Array.from({ length: 20 }, (_, i) => `Chat ${i}`);
  for (const title of titles) expect((await rpc("threads.create", { title }, "identity")).status).toBe(200);

  const packed = await rpc("threads.list", {}, "gzip", false);
  expect(packed.headers.get("content-encoding")).toBe("gzip");
  const { result } = JSON.parse(gunzipSync(await packed.arrayBuffer()).toString());
  expect(result.items.map((thread: { title: string }) => thread.title)).toEqual(expect.arrayContaining(titles));
  // As the apps read it: unpacked by their own fetch.
  expect((await json(await rpc("threads.list", {}, "gzip, deflate, br, zstd"))).result).toEqual(result);
  expect((await json(await rpc("threads.changes", {}, "gzip, deflate, br, zstd"))).ok).toBe(true);
  const plain = await rpc("threads.list", {}, "identity", false);
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect((await json(plain)).result).toEqual(result);
}, 30_000);
