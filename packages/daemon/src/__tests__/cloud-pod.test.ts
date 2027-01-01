import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HUB_SETTING_KEY } from "@helm/protocol";
import { podEnv } from "../../../hub/src/cloud-agent/server";
import { resolveConfig } from "../config";
import { setupToolsFromEnv } from "../hub/tool-config";
import { cleanupDirs, OWNER_TOKEN, startDaemon, until } from "./helpers";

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

test("the images and the deploy command have every folder they are built from", () => {
  const archived = read("deploy/cloud-pods/provision-aws.sh").match(/git archive HEAD -- (.+?) \\/)![1]!.split(" ");
  for (const name of ["pod", "agent"]) {
    const copied = [...read(`deploy/cloud-pods/Dockerfile.${name}`).matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap(([, from]) => from!.split(" "));
    const allowed = read(`deploy/cloud-pods/Dockerfile.${name}.dockerignore`).split("\n").filter((line) => line.startsWith("!")).map((line) => line.slice(1));
    const inside = (folders: string[]) => (path: string) => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
    expect(copied.length).toBeGreaterThan(4);
    expect(copied.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
    expect(copied.filter((path) => !inside(archived)(path))).toEqual([]);
    expect(copied.filter((path) => !inside(allowed)(path))).toEqual([]);
    // CI builds the images when one of these changes. Of the packages themselves it only follows what is about pods.
    const followed = (path: string) => [...read(".github/workflows/cloud-pods.yml").matchAll(/^ {6}- "(.+)"$/gm)].some(([, glob]) => new Bun.Glob(glob!).match(path) || glob === `${path}/**`);
    expect(copied.filter((path) => !/^packages\/\w+$/.test(path) && !followed(path))).toEqual([]);
  }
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
