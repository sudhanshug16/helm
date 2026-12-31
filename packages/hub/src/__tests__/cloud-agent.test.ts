import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_IMAGE, createCloudAgentServer, type CloudAgentOptions } from "../cloud-agent/server";
import { CLOUD_AGENT_TOKEN_HEADER } from "../routes/cloud";
import { FakeDocker } from "./fake-docker";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const POD = "helm-pod-u1";
const BROWSER = `${POD}-browser`;
const TOKEN = "hca_test_secret_token_123456";
const ENSURE = {
  userId: "u1", userEmail: "ada@example.com", userName: "Ada", containerName: POD, ownerToken: "hcp_owner_token", syncKey: "sync_key_1234",
  hubUrl: "https://hub.example.com/", hubApiKey: "hk_pod_key",
  providers: [{ slug: "team-claude", type: "claude" }, { slug: "team-codex", type: "codex" }, { slug: "router", type: "openai_compatible" }],
};

/** An agent on a fake Docker. The pod answers only while its container runs, like the real one. */
function setup(over: Partial<CloudAgentOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "helm-cloud-agent-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const docker = new FakeDocker();
  const state = { activeRuns: 0 };
  const make = () => {
    const agent = createCloudAgentServer({
      region: "test", agentToken: TOKEN, stateDir: join(root, "state"), podsRootDir: join(root, "pods"), docker: docker.run, log: () => {}, startTimeoutMs: 50,
      fetch: async (req) => {
        if (!docker.containers.get(POD)?.running) throw new Error("connection refused");
        return Response.json({ path: new URL(req.url).pathname, activeRuns: state.activeRuns, body: await req.text() });
      },
      ...over,
    });
    cleanups.push(() => agent.close());
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await agent.fetch(new Request(`http://agent${path}`, {
        method, headers: { [CLOUD_AGENT_TOKEN_HEADER]: TOKEN }, ...(body !== undefined && { body: JSON.stringify(body) }),
      }));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { agent, call };
  };
  return { root, docker, state, make, ...make() };
}

const optionsOf = (docker: FakeDocker, name: string) => docker.containers.get(name)!.args.join(" ");

test("a pod runs without new privileges, with Chromium's sandbox allowed, and is told only what is its person's", async () => {
  const { root, docker, call } = setup();
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  const options = optionsOf(docker, POD);
  const seccomp = options.match(/seccomp=(\S+)/)![1]!;
  expect(JSON.parse(readFileSync(seccomp, "utf8")).syscalls[0]).toMatchObject({ names: ["clone", "setns", "unshare"], action: "SCMP_ACT_ALLOW" });
  expect(options).toContain("--security-opt no-new-privileges");
  expect(options).toContain(`-v ${join(root, "pods/u1/data")}:/data -v ${join(root, "pods/u1/workspace")}:/workspace`);
  expect(options).toContain("-p 127.0.0.1:45000:4242");
  expect(options).not.toContain("hk_pod_key");

  const { env } = docker.containers.get(POD)!;
  expect(env).toContain("HELM_HUB_URL=https://hub.example.com\n");
  expect(env).toContain("HELM_HUB_TOOLS=claude=team-claude,codex=team-codex\n");
  // Keys in these names would be used by helmd itself, against the vendors.
  expect(env).not.toMatch(/ANTHROPIC|OPENAI|GEMINI/);
  expect(statSync(join(root, "pods/u1/pod.env")).mode & 0o777).toBe(0o600);
});

test("the public browser is pinned, unprivileged, limited and has no folders, port or secrets but its own token", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const options = optionsOf(docker, BROWSER);
  expect(BROWSER_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
  expect(options).toContain(BROWSER_IMAGE);
  for (const option of ["--user 65534:65534", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--memory 1g", "--pids-limit 256"]) expect(options).toContain(option);
  expect(options).not.toMatch(/ -v | -p |--publish|--volume|--allow-private-networks/);
  const { env } = docker.containers.get(BROWSER)!;
  const token = env.match(/^BLOOD_BROWSER_TOKEN=([0-9a-f]{64})\n$/)![1]!;
  expect(options).not.toContain(token);
  expect(docker.containers.get(POD)!.env).toContain(`HELM_PUBLIC_BROWSER_URL=ws://public-browser:9222\nHELM_PUBLIC_BROWSER_TOKEN=${token}\n`);
  // Nobody else's pod is on their network.
  expect([...docker.networks]).toEqual([`${POD}-net`]);
  for (const name of [POD, BROWSER]) expect(optionsOf(docker, name)).toContain(`--network ${POD}-net`);
});

test("a pod still works when its public browser can't be started", async () => {
  const { docker, call } = setup();
  docker.broken = "-browser";
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect([...docker.containers.keys()]).toEqual([POD]);
});

test("asking again changes nothing; a new image or other settings make a new container on the same folders", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect(docker.did("run")).toEqual([BROWSER, POD]);

  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);

  await call("POST", "/agent/pods/ensure", { ...ENSURE, providers: [] });
  expect(docker.did("run")).toEqual([BROWSER, POD, POD, POD]);
  expect(docker.containers.get(POD)!.env).toContain("HELM_HUB_TOOLS=\n");
});

test("the agent itself moves running pods to a new image, but not while agents work in them, and leaves stopped ones", async () => {
  const { docker, state, call, make } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  state.activeRuns = 1;
  const { agent } = make(); // Restarted: it knows its pods from its own file.
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD]);
  state.activeRuns = 0;
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);

  docker.images["helm-cloud-pod:latest"] = "sha256:three";
  docker.containers.get(POD)!.running = false;
  await agent.reconcile();
  expect(docker.containers.get(POD)!.running).toBe(false);
});

test("an image that is gone doesn't take the pod with it", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images = {};
  expect(await call("POST", "/agent/pods/ensure", ENSURE)).toMatchObject({ status: 500, body: { error: expect.stringContaining("No such image") } });
  expect(docker.containers.get(POD)!.running).toBe(true);
});

test("a stopped pod starts when somebody uses it, once for all who do", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/u1/stop", {});
  expect([...docker.containers.values()].map(({ running }) => running)).toEqual([false, false]);
  const used = await Promise.all([call("GET", "/agent/proxy/u1/api/a"), call("POST", "/agent/proxy/u1/api/b", { text: "hi" })]);
  expect(used).toMatchObject([{ status: 200, body: { path: "/api/a" } }, { status: 200, body: { path: "/api/b", body: '{"text":"hi"}' } }]);
  expect(docker.did("start")).toEqual([BROWSER, POD]);

  // Stopped or removed without the agent.
  docker.containers.get(POD)!.running = false;
  expect(await call("GET", "/agent/proxy/u1/api/c")).toMatchObject({ status: 200, body: { path: "/api/c" } });
  docker.containers.delete(POD);
  expect(await call("GET", "/agent/proxy/u1/api/d")).toMatchObject({ status: 200, body: { path: "/api/d" } });
});

test("restart restarts, and delete removes both containers and the network but no files", async () => {
  const { root, docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  writeFileSync(join(root, "pods/u1/data/kept"), "");
  expect((await call("POST", "/agent/pods/u1/restart", {})).status).toBe(200);
  expect(docker.did("restart")).toEqual([POD]);
  expect((await call("DELETE", "/agent/pods/u1")).status).toBe(200);
  expect(docker.containers.size + docker.networks.size).toBe(0);
  expect(existsSync(join(root, "pods/u1/data/kept"))).toBe(true);
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(404);
});

test("the list of pods has no tokens or keys", async () => {
  const { call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const { body } = await call("GET", "/agent/pods");
  expect(body).toMatchObject({ pods: [{ userId: "u1", status: "running" }] });
  expect(JSON.stringify(body)).not.toMatch(/hcp_|hk_|sync_key|browserToken/);
});
