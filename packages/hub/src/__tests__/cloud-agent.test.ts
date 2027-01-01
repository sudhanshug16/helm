import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_IMAGE, createCloudAgentServer, podsThatFit, type CloudAgentOptions } from "../cloud-agent/server";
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
  const state: { activeRuns: number; activeJobs?: number; health?: () => Promise<void> } = { activeRuns: 0 };
  const make = () => {
    const agent = createCloudAgentServer({
      region: "test", agentToken: TOKEN, stateDir: join(root, "state"), podsRootDir: join(root, "pods"), docker: docker.run, log: () => {}, startTimeoutMs: 50,
      maxPods: 5, diskSpace: () => ({ free: 900e9, total: 1000e9 }),
      fetch: async (req) => {
        if (![...docker.containers].some(([name, { running }]) => running && !name.endsWith("-browser"))) throw new Error("connection refused");
        if (req.url.endsWith("/health")) await state.health?.();
        return Response.json({ path: new URL(req.url).pathname, activeRuns: state.activeRuns, activeJobs: state.activeJobs, body: await req.text() });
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
  expect(options).toMatch(/helm\.seccomp=[0-9a-f]{64}/); // So that a change in the file makes a new container.
  expect(options).toContain("--security-opt no-new-privileges");
  expect(options).toContain(`-v ${join(root, "pods/u1/data")}:/data -v ${join(root, "pods/u1/workspace")}:/workspace`);
  expect(options).toContain("-p 127.0.0.1:45000:4242");
  expect(Number(options.match(/--pids-limit (\d+)/)![1])).toBeGreaterThan(2_000); // Chromium with 45 small pages had 786.
  expect(options).not.toContain("hk_pod_key");

  const { env } = docker.containers.get(POD)!;
  expect(env).toContain("HELM_HUB_URL=https://hub.example.com\n");
  expect(env).toContain("HELM_HUB_TOOLS=claude=team-claude,codex=team-codex\n");
  // Keys in these names would be used by helmd itself, against the vendors.
  expect(env).not.toMatch(/ANTHROPIC|OPENAI|GEMINI/);
  expect(statSync(join(root, "pods/u1/pod.env")).mode & 0o777).toBe(0o600);
});

test("each person's pod runs as a user number of its own, also after another's was deleted or the agent restarted", async () => {
  const { root, docker, call, make } = setup();
  const userOf = (id: string) => Number(optionsOf(docker, `helm-pod-${id}`).match(/--user (\d+):\1 /)![1]);
  const ensure = (id: string, { call: on } = { call }) => on("POST", "/agent/pods/ensure", { ...ENSURE, userId: id, containerName: `helm-pod-${id}` });
  await ensure("u1");
  await ensure("u2");
  const [first, second] = [userOf("u1"), userOf("u2")];
  expect([first, second]).toEqual([70_000, 70_001]); // Below 60000 are logins, from 100000 on what Ubuntu reserves for theirs.
  expect(optionsOf(docker, "helm-pod-u2")).toContain(`-v ${join(root, "pods/u2/passwd")}:/etc/passwd:ro`);
  expect(readFileSync(join(root, "pods/u2/passwd"), "utf8")).toContain("\nhelm:x:70001:70001::/data/home:/bin/bash\n");

  await call("DELETE", "/agent/pods/u1");
  const later = make();
  await ensure("u2", later);
  await ensure("u3", later);
  expect([userOf("u2"), userOf("u3")]).toEqual([second, 70_002]);
  expect(docker.did("run").filter((name) => name === "helm-pod-u2")).toHaveLength(1);
});

test("a pod from when all had user number 1000 gets its own with its next container, which takes its folders and browser token along", async () => {
  const { root, docker, call, make } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const file = join(root, "state/pods.json");
  const { uid, ...old } = JSON.parse(readFileSync(file, "utf8"))[0];
  writeFileSync(file, JSON.stringify([old]));
  docker.containers.get(POD)!.label = "made with other options";
  const { agent } = make();
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]); // The browser's stays: its token is the same.
  expect(optionsOf(docker, POD)).toContain("--user 70000:70000");
  expect(JSON.parse(readFileSync(file, "utf8"))[0]).toEqual({ ...old, uid });
});

test("pods have no swap, ask public DNS servers, and find a Hub that has only a private address", async () => {
  const { docker, call } = setup({ dns: ["1.1.1.1", "9.9.9.9"], hubIp: "100.101.102.103" });
  await call("POST", "/agent/pods/ensure", ENSURE);
  for (const name of [POD, BROWSER]) {
    const options = optionsOf(docker, name);
    expect(options).toMatch(/--memory (\S+) --memory-swap \1 /);
    expect(options).toContain("--dns 1.1.1.1 --dns 9.9.9.9");
  }
  expect(optionsOf(docker, POD)).toContain("--add-host hub.example.com:100.101.102.103");
  expect(docker.calls.find(([a, b]) => a === "network" && b === "create")).toContain("--ipv6=false");
  await call("POST", "/agent/pods/ensure", { ...ENSURE, hubUrl: "http://100.101.102.103:4343" });
  expect(optionsOf(docker, POD)).not.toContain("--add-host");
});

test("a machine takes as many pods as its memory has room for", async () => {
  const gib = 1024 ** 3;
  expect([2, 16, 31, 64].map((n) => podsThatFit(n * gib, "4g"))).toEqual([1, 3, 6, 12]);
  expect(podsThatFit(16 * gib, "2048m")).toBe(5);
  expect(() => podsThatFit(gib, "lots")).toThrow("not an amount of memory");
  const { call } = setup({ maxPods: 1 });
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect(await call("POST", "/agent/pods/ensure", { ...ENSURE, userId: "u2" })).toMatchObject({ status: 507, body: { error: expect.stringContaining("all 1 places") } });
});

test("a machine whose disk is almost full says so and takes no new pods, while the others work on", async () => {
  const disk = { free: 900e9, total: 1000e9 };
  const said: string[] = [];
  const { call, agent } = setup({ diskSpace: () => disk, log: (line) => said.push(line) });
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect((await call("GET", "/agent/health")).body.problem).toBeUndefined();
  disk.free = 20e9;
  expect(await call("POST", "/agent/pods/ensure", { ...ENSURE, userId: "u2" })).toMatchObject({ status: 507, body: { error: expect.stringContaining("has only 18.6 of 931 GB left") } });
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect((await call("GET", "/agent/health")).body.problem).toContain("takes no new pods");
  await agent.reconcile();
  expect(said.join()).toContain("takes no new pods");
});

test("the public browser is pinned, unprivileged, limited and has no folders, port or secrets but its own token", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const options = optionsOf(docker, BROWSER);
  expect(BROWSER_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
  expect(options).toEndWith(BROWSER_IMAGE); // As its image starts it: with an option that it refuses, like --page-memory-mb, it never comes up.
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

test("the agent itself moves running pods to a new image, but not while there is work in them, and leaves stopped ones", async () => {
  const { docker, state, call, make } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  state.activeRuns = 1;
  const { agent } = make(); // Restarted: it knows its pods from its own file.
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD]);
  Object.assign(state, { activeRuns: 0, activeJobs: 1 }); // An App Builder edit or an automation.
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD]);
  state.activeJobs = 0;
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);

  docker.images["helm-cloud-pod:latest"] = "sha256:three";
  docker.containers.get(POD)!.running = false;
  await agent.reconcile();
  expect(docker.containers.get(POD)!.running).toBe(false);
});

test("a pod is not replaced while a file is on its way to it or back, unless nothing moves any more", async () => {
  const { docker, agent, call } = setup({
    hungRequestMs: 300,
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/up") return Response.json({ received: (await req.text()).length });
      if (pathname === "/down") return new Response(file.readable);
      if (pathname === "/events") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
      if (pathname === "/short") await Bun.sleep(100);
      return Response.json({ activeRuns: 0 });
    },
  });
  await call("POST", "/agent/pods/ensure", ENSURE);
  const made = () => docker.did("run").filter((name) => name === POD).length;
  const newImage = () => { docker.images["helm-cloud-pod:latest"] = `sha256:${made() + 1}`; };
  const send = (method: string, path: string, body?: ReadableStream) =>
    agent.fetch(new Request(`http://agent/agent/proxy/u1${path}`, { method, headers: { [CLOUD_AGENT_TOKEN_HEADER]: TOKEN }, ...(body && { body, duplex: "half" }) } as RequestInit));
  let file = new TransformStream<Uint8Array, Uint8Array>();
  let writer = file.writable.getWriter();
  const keepWriting = async (until: Promise<unknown>) => {
    let over = false;
    void until.then(() => { over = true; });
    for (; !over; await Bun.sleep(50)) await writer.write(new Uint8Array(10));
  };

  const upload = send("PUT", "/up", file.readable);
  newImage();
  await keepWriting(agent.reconcile());
  expect(made()).toBe(1);
  await writer.close();
  expect((await (await upload).json() as { received: number }).received).toBeGreaterThan(50);

  file = new TransformStream();
  writer = file.writable.getWriter();
  const download = (await send("GET", "/down")).body!.pipeTo(new WritableStream());
  await keepWriting(agent.reconcile());
  expect(made()).toBe(1);
  await writer.close();
  await download;
  // Somebody who only listens does not hold it up, and a short request is waited for.
  await send("GET", "/events");
  const short = send("GET", "/short");
  await agent.reconcile();
  expect((await short).status).toBe(200);
  expect(made()).toBe(2);

  file = new TransformStream();
  writer = file.writable.getWriter();
  const hung = Promise.resolve(send("PUT", "/up", file.readable));
  await writer.write(new Uint8Array(10));
  newImage();
  await agent.reconcile();
  expect(made()).toBe(3);
  await writer.close();
  await hung;
});

test("the images that pods have moved away from are removed, once no container uses them", async () => {
  const { docker, state, agent, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  docker.oldImages = { "sha256:one": [POD], "sha256:zero": [] };
  // As Docker does when the pod is made anew.
  docker.before = ([command, name]) => { if (command === "rm" && name === POD) docker.oldImages["sha256:one"] = []; };
  state.activeRuns = 1;
  await agent.reconcile();
  expect(Object.keys(docker.oldImages)).toEqual(["sha256:one"]);
  state.activeRuns = 0;
  await agent.reconcile();
  expect(docker.oldImages).toEqual({});
  expect(docker.calls.flat()).not.toContain("--force");
});

test("a container from before the pod's files were all kept outside it is not removed, only stopped and renamed", async () => {
  const { docker, call } = setup();
  const old = () => docker.containers.set(POD, { running: true, label: "", args: [], env: "old" });
  old();
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect(docker.containers.get(`${POD}-old`)).toMatchObject({ running: false, env: "old" });
  expect(docker.containers.get(POD)!.env).toContain("HELM_TOKEN=");
  expect(docker.did("rm")).toEqual([]);

  // Only that one is kept: the next has all its files outside.
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect([...docker.containers.keys()].sort()).toEqual([POD, BROWSER, `${POD}-old`].sort());

  // Not removed with the pod either, nor lost to a second one.
  old();
  expect((await call("DELETE", "/agent/pods/u1")).status).toBe(500);
  docker.containers.delete(`${POD}-old`);
  expect((await call("DELETE", "/agent/pods/u1")).status).toBe(200);
  expect([...docker.containers.keys()]).toEqual([`${POD}-old`]);
});

test("a new container can open the Chromium profile that a killed one left locked", async () => {
  const { root, docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const profile = join(root, "pods/u1/data/browser-profile");
  mkdirSync(profile);
  writeFileSync(join(profile, "Cookies"), "");
  symlinkSync("0123456789ab-42", join(profile, "SingletonLock")); // The old container's hostname and Chromium's pid in it.
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);
  expect(lstatSync(join(profile, "SingletonLock"), { throwIfNoEntry: false })).toBeUndefined();
  expect(existsSync(join(profile, "Cookies"))).toBe(true);
});

test("a pod works on without its image, but none is made without one", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images = {};
  expect((await call("POST", "/agent/pods/ensure", { ...ENSURE, providers: [] })).status).toBe(200);
  await call("POST", "/agent/pods/u1/stop", {});
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200);
  expect(docker.did("run")).toEqual([BROWSER, POD]);
  docker.containers.clear();
  expect(await call("POST", "/agent/pods/ensure", ENSURE)).toMatchObject({ status: 500, body: { error: expect.stringContaining("helm-cloud-pod:latest is not on this host") } });
});

test("the public browser is downloaded apart from starting pods, which work without it until then", async () => {
  const { docker, call, agent } = setup();
  delete docker.images[BROWSER_IMAGE];
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect([...docker.containers.keys()]).toEqual([POD]);
  await agent.reconcile();
  expect(docker.did("pull")).toEqual([BROWSER_IMAGE]);
  expect([...docker.containers.keys()]).toEqual([POD, BROWSER]);
});

test("a pod that is slow to answer may be at work and is not replaced, one that can't be reached is", async () => {
  const { docker, state, call, agent } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  state.health = async () => { throw new DOMException("The operation timed out.", "TimeoutError"); };
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD]);
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200); // Requests still go to it.
  state.health = async () => { if (docker.did("run").length === 2) throw new Error("connection reset"); };
  await agent.reconcile();
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);
});

test("restart helps a pod that hangs", async () => {
  const { docker, state, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  state.health = async () => { if (!docker.did("restart").length) throw new DOMException("The operation timed out.", "TimeoutError"); };
  expect((await call("POST", "/agent/pods/u1/restart", {})).status).toBe(200);
  expect(docker.did("restart")).toEqual([POD]);
});

test("a container that Docker can't start again is made anew", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/u1/stop", {});
  docker.stuck = POD;
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200);
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);
});

/** Holds the first `docker <command>` on the pod. Resolves when it is reached, with what lets it go on. */
const holdAt = (docker: FakeDocker, command: string) => new Promise<() => void>((reached) => {
  docker.before = (args) => {
    if (args[0] !== command || args.at(-1) !== POD) return;
    docker.before = undefined;
    return new Promise<void>((go) => reached(go));
  };
});

test("what is sent to a pod while it is being replaced waits for the new container", async () => {
  const { docker, call, agent } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  docker.images["helm-cloud-pod:latest"] = "sha256:two";
  const held = holdAt(docker, "rm");
  const update = agent.reconcile();
  const go = await held; // The old container is stopped.
  const sent = call("POST", "/agent/proxy/u1/api/chat", { text: "hi" });
  await Bun.sleep(5);
  go();
  expect(await sent).toMatchObject({ status: 200, body: { path: "/api/chat", body: '{"text":"hi"}' } });
  await update;
});

test("a request during the deletion of a pod doesn't bring it back, and one to set it up again does", async () => {
  const { docker, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  let held = holdAt(docker, "rm");
  let deleted = call("DELETE", "/agent/pods/u1");
  let go = await held;
  const used = call("GET", "/agent/proxy/u1/api/a");
  await Bun.sleep(5);
  go();
  expect((await deleted).status).toBe(200);
  expect((await used).status).toBe(502);
  expect(docker.containers.size + docker.networks.size).toBe(0);

  await call("POST", "/agent/pods/ensure", ENSURE);
  held = holdAt(docker, "rm");
  deleted = call("DELETE", "/agent/pods/u1");
  go = await held;
  const again = call("POST", "/agent/pods/ensure", ENSURE);
  await Bun.sleep(5);
  go();
  expect([(await deleted).status, (await again).status]).toEqual([200, 200]);
  expect([...docker.containers.keys()]).toEqual([BROWSER, POD]);
  expect((await call("GET", "/agent/pods")).body).toMatchObject({ pods: [{ userId: "u1", status: "running" }] });
});

test("an update that waited for new settings uses them, not the ones it began with", async () => {
  const { docker, call, agent } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const held = holdAt(docker, "inspect");
  const update = agent.reconcile();
  const go = await held;
  const changed = call("POST", "/agent/pods/ensure", { ...ENSURE, hubApiKey: "hk_new_key" });
  const second = agent.reconcile();
  await Bun.sleep(5);
  go();
  await Promise.all([update, changed, second]);
  expect(docker.containers.get(POD)!.env).toContain("HELM_HUB_API_KEY=hk_new_key\n");
  expect(docker.did("run")).toEqual([BROWSER, POD, POD]);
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

test("a file over Bun's own limit of 128 MB gets through to the pod", async () => {
  let received = 0;
  const { agent, call } = setup({
    fetch: async (req) => {
      for await (const chunk of req.body ?? []) received += chunk.byteLength;
      return Response.json({});
    },
  });
  await call("POST", "/agent/pods/ensure", ENSURE);
  const { port } = agent.listen(0);
  const size = 129 * 1024 * 1024;
  const res = await fetch(`http://127.0.0.1:${port}/agent/proxy/u1/api/files/content?path=video.mp4`, {
    method: "PUT", headers: { [CLOUD_AGENT_TOKEN_HEADER]: TOKEN }, body: new Uint8Array(size),
  });
  expect([res.status, received]).toEqual([200, size]);
});
