import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BROWSER_IMAGE, createCloudAgentServer, memoryForPods, PODS_SLICE, podsThatFit, type CloudAgentOptions } from "../cloud-agent/server";
import { CLOUD_AGENT_TOKEN_HEADER } from "../routes/cloud";
import { FakePodman } from "./fake-podman";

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
};

/** An agent on a fake Podman. The pod answers only while its container runs, like the real one. */
function setup(over: Partial<CloudAgentOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "helm-cloud-agent-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const podman = new FakePodman();
  const state: { activeRuns: number; activeJobs?: number; health?: () => Promise<void> } = { activeRuns: 0 };
  const make = () => {
    const agent = createCloudAgentServer({
      region: "test", agentToken: TOKEN, stateDir: join(root, "state"), podsRootDir: join(root, "pods"), podman: podman.run, log: () => {}, startTimeoutMs: 50,
      maxPods: 5, diskSpace: () => ({ free: 900e9, total: 1000e9 }),
      fetch: async (req) => {
        if (![...podman.containers].some(([name, { running }]) => running && !name.endsWith("-browser"))) throw new Error("connection refused");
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
  return { root, podman, state, make, ...make() };
}

const optionsOf = (podman: FakePodman, name: string) => podman.containers.get(name)!.args.join(" ");

test("root in a pod has only what installing needs, as numbers that are nobody on the machine, and the pod is told only what is its person's", async () => {
  const { root, podman, call } = setup();
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  const options = optionsOf(podman, POD);
  const seccomp = options.match(/seccomp=(\S+)/)![1]!;
  expect(JSON.parse(readFileSync(seccomp, "utf8")).syscalls[0]).toMatchObject({ names: ["clone", "setns", "unshare"], action: "SCMP_ACT_ALLOW" });
  expect(options).toMatch(/helm\.seccomp=[0-9a-f]{64}/); // So that a change in the file makes a new container.
  expect(options).toContain("--cap-drop ALL");
  expect([...options.matchAll(/--cap-add (\S+)/g)].map(([, name]) => name).sort()).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID", "SYS_CHROOT"]);
  // Services from Debian want ports below 1024, which would take another right.
  expect(options).toContain("--sysctl net.ipv4.ip_unprivileged_port_start=0 --sysctl net.ipv4.ping_group_range=0 65535");
  expect(options).not.toMatch(/--privileged|--user |--device|--userns|podman\.sock|no-new-privileges/);
  expect(options).toContain(`-v ${join(root, "pods/u1/data")}:/data -v ${join(root, "pods/u1/workspace")}:/workspace`);
  expect(options).toContain("-p 127.0.0.1:45000:4242");
  expect(options).toMatch(/--storage-opt size=\d+g --storage-opt inodes=\d+/);
  expect(Number(options.match(/--pids-limit (\d+)/)![1])).toBeGreaterThan(2_000); // Chromium with 45 small pages had 786.
  expect(options).not.toContain("hk_pod_key");

  const { env } = podman.containers.get(POD)!;
  expect(env).toContain("HELM_HUB_URL=https://hub.example.com\n");
  // Keys in these names would be used by helmd itself, against the vendors.
  expect(env).not.toMatch(/ANTHROPIC|OPENAI|GEMINI/);
  expect(statSync(join(root, "pods/u1/pod.env")).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, "pods/u1/workspace")).mode & 0o777).toBe(0o755);
  expect(statSync(join(root, "pods/u1")).mode & 0o777).toBe(0o700);
});

test("no two containers ever share a user number, port or network, also after one was deleted or the agent lost its file", async () => {
  const { root, podman, call, make } = setup();
  const seen = new Map<string, string>();
  const look = () => {
    for (const [name, { args }] of podman.containers) {
      const options = args.join(" ");
      const [, first, size] = options.match(/--uidmap 0:(\d+):(\d+) /)!.map(Number);
      expect(options).toContain(`--gidmap 0:${first}:${size} `);
      expect([first! % 65_536, size]).toEqual([0, 65_536]);
      // Above everything that Linux and systemd give out, and below what systemd keeps for images and what is no longer a signed number.
      expect(first).toBeGreaterThan(0x6fff_ffff);
      expect(first! + size!).toBeLessThanOrEqual(0x7ffe_0000);
      const own = [`users ${first}`, `address ${options.match(/--ip (\S+)/)![1]}`, ...(options.match(/127\.0\.0\.1:\d+/) ?? [])];
      for (const what of own) {
        expect([what, seen.get(what) ?? name]).toEqual([what, name]);
        seen.set(what, name);
      }
    }
  };
  const ensure = async (id: string, { call: on } = { call }) => {
    expect((await on("POST", "/agent/pods/ensure", { ...ENSURE, userId: id, containerName: `helm-pod-${id}` })).status).toBe(200);
    look();
  };
  await ensure("u1");
  await ensure("u2");
  expect(seen.size).toBe(10);
  await call("DELETE", "/agent/pods/u2?data=1");
  const later = make();
  await ensure("u3", later);
  await later.call("DELETE", "/agent/pods/u3");
  await ensure("u4", later);
  expect(seen.size).toBe(20);
  // From the owner of the folders that are left. Here they all belong to whoever runs this.
  if (process.getuid?.() === 0) {
    rmSync(join(root, "state/pods.json"));
    podman.containers.clear();
    await ensure("u5", make());
    expect(seen.size).toBe(25);
  }
});

test("a machine that started again has the pods that ran, and not those that were stopped", async () => {
  const { podman, call, make } = setup();
  for (const id of ["u1", "u2"]) await call("POST", "/agent/pods/ensure", { ...ENSURE, userId: id, containerName: `helm-pod-${id}` });
  await call("POST", "/agent/pods/u2/stop", {});
  for (const container of podman.containers.values()) container.running = false;
  const { agent, call: again } = make();
  await agent.reconcile();
  const running = () => [...podman.containers].filter(([, { running }]) => running).map(([name]) => name).sort();
  expect(running()).toEqual([POD, BROWSER]);
  expect((await again("GET", "/agent/proxy/u2/api/a")).status).toBe(200);
  expect(running()).toEqual([POD, BROWSER, "helm-pod-u2", "helm-pod-u2-browser"]);
});

test("pods have no swap and no IPv6, ask public DNS servers, and find a Hub that has only a private address", async () => {
  const { podman, call } = setup({ dns: ["1.1.1.1", "9.9.9.9"], hubIp: "100.101.102.103" });
  await call("POST", "/agent/pods/ensure", ENSURE);
  for (const name of [POD, BROWSER]) {
    const options = optionsOf(podman, name);
    expect(options).toMatch(/--memory (\S+) --memory-swap \1 /);
    expect(options).toContain("--dns 1.1.1.1 --dns 9.9.9.9");
    expect(options).toContain("--sysctl net.ipv6.conf.all.disable_ipv6=1 --sysctl net.ipv6.conf.default.disable_ipv6=1");
    expect(options).toContain(`--cgroup-parent ${PODS_SLICE}`);
  }
  expect(optionsOf(podman, POD)).toContain("--add-host hub.example.com:100.101.102.103");
  expect(podman.calls.find(([a, b]) => a === "network" && b === "create")!.join(" ")).toContain("--opt isolate=true --disable-dns --subnet 10.231.0.0/29");
  await call("POST", "/agent/pods/ensure", { ...ENSURE, hubUrl: "http://100.101.102.103:4343" });
  expect(optionsOf(podman, POD)).not.toContain("--add-host 100");
});

test("a machine takes as many pods as it has room for, which is more than could all use their limit at once", async () => {
  const gib = 1024 ** 3;
  // What an 8, 16, 32 and 64 GB machine says it has.
  expect([7.6, 15.3, 30.8, 61.8].map((n) => podsThatFit(n * gib, "2560m"))).toEqual([2, 5, 10, 23]);
  expect([4, 16, 64, 128].map((n) => n - memoryForPods(n * gib) / gib)).toEqual([1, 2, 4, 4]);
  const [, ...told] = readFileSync(join(import.meta.dir, "../../../../deploy/cloud-pods/README.md"), "utf8").match(/: (\d+) on 16 GB, (\d+) on 32 GB, (\d+) on 64 GB/)!;
  expect(told.map(Number)).toEqual([5, 10, 23]);
  expect(podsThatFit(16 * gib, "1.5g")).toBe(9);
  expect(() => podsThatFit(gib, "lots")).toThrow("not a size");
  const { call } = setup({ maxPods: 1 });
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect(await call("POST", "/agent/pods/ensure", { ...ENSURE, userId: "u2" })).toMatchObject({ status: 507, body: { error: expect.stringContaining("all 1 places") } });
});

test("people who ask for a pod at the same moment don't get more places than there are", async () => {
  const { podman, call } = setup({ maxPods: 3 });
  const ensure = (id: string) => call("POST", "/agent/pods/ensure", { ...ENSURE, userId: id, containerName: `helm-pod-${id}` });
  await ensure("u1");
  const asked = await Promise.all(["u2", "u3", "u4", "u5", "u6"].map(ensure));
  expect(asked.map(({ status }) => status).sort()).toEqual([200, 200, 507, 507, 507]);
  expect((await call("GET", "/agent/health")).body.podCount).toBe(3);
  expect(podman.did("run").filter((name) => !name.endsWith("-browser"))).toHaveLength(3);
});

test("who had a pod before the agent was updated keeps the place, also on a full machine", async () => {
  const disk = { free: 900e9, total: 1000e9 };
  const { root, call, make } = setup({ maxPods: 2, diskSpace: () => disk });
  const ensure = (id: string, on = call) => on("POST", "/agent/pods/ensure", { ...ENSURE, userId: id, containerName: `helm-pod-${id}` });
  await ensure("u1");
  await ensure("u2");
  const file = join(root, "state/pods.json");
  // As if the new agent needed something that the old one did not write.
  const state = JSON.parse(readFileSync(file, "utf8"));
  for (const pod of state.pods) delete pod.browserToken;
  writeFileSync(file, JSON.stringify(state));
  disk.free = 20e9;
  expect((await ensure("u1", make().call)).status).toBe(200);
  // Another start, after the agent has written its file.
  const { call: later } = make();
  expect(await ensure("u3", later)).toMatchObject({ status: 507, body: { error: expect.stringContaining("all 2 places") } });
  expect((await ensure("u2", later)).status).toBe(200);
});

test("a machine whose disk is almost full says so and takes no new pods, while the others work on", async () => {
  const disk = { free: 900e9, total: 1000e9 };
  const said: string[] = [];
  const { root, call, agent } = setup({ diskSpace: () => disk, log: (line) => said.push(line) });
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect((await call("GET", "/agent/health")).body.problem).toBeUndefined();
  disk.free = 20e9;
  expect(await call("POST", "/agent/pods/ensure", { ...ENSURE, userId: "u2" })).toMatchObject({ status: 507, body: { error: expect.stringContaining("has only 18.6 of 931 GB left") } });
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  const problem = String((await call("GET", "/agent/health")).body.problem);
  expect(problem).toContain("takes no new pods");
  // xfs_quota wants the folder where the disk is mounted, and takes none below it.
  const [, mount] = /sudo xfs_quota -xc 'report -ph' (\S+)$/.exec(problem)!;
  expect(root).toStartWith(mount!);
  expect(mount === "/" || statSync(mount!).dev !== statSync(dirname(mount!)).dev).toBe(true);
  await agent.reconcile();
  expect(said.join()).toContain("takes no new pods");
});

test("the public browser is pinned, unprivileged, limited and has no folders, port or secrets but its own token", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const options = optionsOf(podman, BROWSER);
  expect(BROWSER_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
  expect(options).toEndWith(BROWSER_IMAGE); // As its image starts it: with an option that it refuses, like --page-memory-mb, it never comes up.
  for (const option of ["--user 65534:65534", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--memory 1g", "--pids-limit 256"]) expect(options).toContain(option);
  expect(options).not.toMatch(/ -v | -p |--publish|--volume|--cap-add|--allow-private-networks/);
  const { env } = podman.containers.get(BROWSER)!;
  const token = env.match(/^BLOOD_BROWSER_TOKEN=([0-9a-f]{64})\n$/)![1]!;
  expect(options).not.toContain(token);
  expect(podman.containers.get(POD)!.env).toContain(`HELM_PUBLIC_BROWSER_URL=ws://public-browser:9222\nHELM_PUBLIC_BROWSER_TOKEN=${token}\n`);
  expect(optionsOf(podman, POD)).toContain(`--add-host public-browser:${options.match(/--ip (\S+)/)![1]} `);
  // Nobody else's pod is on their network.
  expect([...podman.networks]).toEqual([`${POD}-net0`]);
  for (const name of [POD, BROWSER]) expect(optionsOf(podman, name)).toContain(`--network ${POD}-net0`);
});

test("a pod still works when its public browser can't be started", async () => {
  const { podman, call } = setup();
  podman.broken = "-browser";
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect([...podman.containers.keys()]).toEqual([POD]);
});

test("asking again changes nothing; a new image or other settings make a new container on the same folders", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect(podman.did("run")).toEqual([BROWSER, POD]);

  podman.images["helm-cloud-pod:latest"] = "sha256:two";
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect(podman.did("run")).toEqual([BROWSER, POD, POD]);

  await call("POST", "/agent/pods/ensure", { ...ENSURE, userName: "Grace" });
  expect(podman.did("run")).toEqual([BROWSER, POD, POD, POD]);
  expect(podman.containers.get(POD)!.env).toContain("HELM_OWNER_NAME=Grace\n");
});

test("the agent itself moves running pods to a new image, but not while there is work in them, and leaves stopped ones", async () => {
  const { podman, state, call, make } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  podman.images["helm-cloud-pod:latest"] = "sha256:two";
  state.activeRuns = 1;
  const { agent } = make(); // Restarted: it knows its pods from its own file.
  await agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD]);
  Object.assign(state, { activeRuns: 0, activeJobs: 1 }); // An App Builder edit or an automation.
  await agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD]);
  state.activeJobs = 0;
  await agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD, POD]);

  podman.images["helm-cloud-pod:latest"] = "sha256:three";
  await call("POST", "/agent/pods/u1/stop", {});
  await make().agent.reconcile();
  expect(podman.containers.get(POD)!.running).toBe(false);
});

test("a pod is not replaced while a file is on its way to it or back, unless nothing moves any more", async () => {
  const { podman, agent, call } = setup({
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
  const made = () => podman.did("run").filter((name) => name === POD).length;
  const newImage = () => { podman.images["helm-cloud-pod:latest"] = `sha256:${made() + 1}`; };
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
  const { podman, state, agent, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  podman.images["helm-cloud-pod:latest"] = "sha256:two";
  podman.oldImages = { "sha256:one": [POD], "sha256:zero": [] };
  // As Podman does when the pod is made anew.
  podman.before = ([command, name]) => { if (command === "rm" && name === POD) podman.oldImages["sha256:one"] = []; };
  state.activeRuns = 1;
  await agent.reconcile();
  expect(Object.keys(podman.oldImages)).toEqual(["sha256:one"]);
  state.activeRuns = 0;
  await agent.reconcile();
  expect(podman.oldImages).toEqual({});
  expect(podman.calls.flat()).not.toContain("--force");
});

test("a new container can open the Chromium profile that a killed one left locked", async () => {
  const { root, podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const profile = join(root, "pods/u1/data/browser-profile");
  mkdirSync(profile);
  writeFileSync(join(profile, "Cookies"), "");
  symlinkSync("0123456789ab-42", join(profile, "SingletonLock")); // The old container's hostname and Chromium's pid in it.
  podman.images["helm-cloud-pod:latest"] = "sha256:two";
  await call("POST", "/agent/pods/ensure", ENSURE);
  expect(podman.did("run")).toEqual([BROWSER, POD, POD]);
  expect(lstatSync(join(profile, "SingletonLock"), { throwIfNoEntry: false })).toBeUndefined();
  expect(existsSync(join(profile, "Cookies"))).toBe(true);
});

test("a pod works on without its image, but none is made without one", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  podman.images = {};
  expect((await call("POST", "/agent/pods/ensure", { ...ENSURE, userName: "Grace" })).status).toBe(200);
  await call("POST", "/agent/pods/u1/stop", {});
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200);
  expect(podman.did("run")).toEqual([BROWSER, POD]);
  podman.containers.clear();
  expect(await call("POST", "/agent/pods/ensure", ENSURE)).toMatchObject({ status: 500, body: { error: expect.stringContaining("helm-cloud-pod:latest is not on this host") } });
});

test("the public browser is downloaded apart from starting pods, which work without it until then", async () => {
  const { podman, call, agent } = setup();
  delete podman.images[BROWSER_IMAGE];
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect([...podman.containers.keys()]).toEqual([POD]);
  await agent.reconcile();
  expect(podman.did("pull")).toEqual([BROWSER_IMAGE]);
  expect([...podman.containers.keys()]).toEqual([POD, BROWSER]);
});

test("a pod that is slow to answer may be at work and is not replaced, one that can't be reached is", async () => {
  const { podman, state, call, agent } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  podman.images["helm-cloud-pod:latest"] = "sha256:two";
  state.health = async () => { throw new DOMException("The operation timed out.", "TimeoutError"); };
  await agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD]);
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200); // Requests still go to it.
  state.health = async () => { if (podman.did("run").length === 2) throw new Error("connection reset"); };
  await agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD, POD]);
});

test("restart helps a pod that hangs", async () => {
  const { podman, state, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  state.health = async () => { if (!podman.did("start").length) throw new DOMException("The operation timed out.", "TimeoutError"); };
  expect((await call("POST", "/agent/pods/u1/restart", {})).status).toBe(200);
  expect([podman.did("stop"), podman.did("start")]).toEqual([[POD], [POD]]);
});

test("an agent that is stopped while it starts a pod lets Podman finish, and the next one goes on from there", async () => {
  const { podman, agent, call, make } = setup();
  const reached = Promise.withResolvers<() => void>();
  podman.before = (args) => {
    if (args[0] !== "run" || !args.includes(POD)) return;
    podman.before = undefined;
    return new Promise<void>((go) => reached.resolve(go));
  };
  const ensured = call("POST", "/agent/pods/ensure", ENSURE);
  const go = await reached.promise;
  let closed = false;
  const closing = agent.close().then(() => { closed = true; });
  await Bun.sleep(20);
  expect(closed).toBe(false);
  go();
  await closing;
  expect(podman.containers.get(POD)?.running).toBe(true);
  await ensured;
  const calls = podman.calls.length;
  // It begins nothing new, and doesn't take what it can't ask any more for a pod that is gone.
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(500);
  expect(podman.calls.length).toBe(calls);
  await make().agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD]);
});

test("a container whose start was cut off runs, but nobody reaches it: the agent makes it anew", async () => {
  const { podman, state, call, make } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  for (const name of [POD, BROWSER]) podman.cutOff.add(name);
  // The machine holds its port, and nothing answers there.
  state.health = async () => { if (podman.cutOff.has(POD)) throw new DOMException("The operation timed out.", "TimeoutError"); };
  await make().agent.reconcile();
  expect(podman.did("run")).toEqual([BROWSER, POD, BROWSER, POD]);
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200);
});

test("a pod that Podman could not clear up after is stopped all the same, and is made again in place of what is left", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  podman.untidy = POD;
  expect((await call("POST", "/agent/pods/u1/stop", {})).status).toBe(200);
  expect((await call("DELETE", "/agent/pods/u1")).status).toBe(500);
  podman.untidy = "";
  expect((await call("POST", "/agent/pods/ensure", ENSURE)).status).toBe(200);
  expect(podman.containers.get(POD)!.running).toBe(true);
});

test("Podman has room in a container whose person has filled it, whatever it does with it", async () => {
  // What the container has written, in KB and in files, as xfs_quota counts it.
  const kb = { used: 20 * 1024 ** 2, limit: 20 * 1024 ** 2 }, files = { used: 2_000_000, limit: 2_000_000 };
  const { podman, call, make } = setup({
    machine: async (...command) => {
      for (const each of command) {
        kb.limit = Number(/^limit .*bhard=(\d+)k 1340002$/.exec(each)?.[1] ?? kb.limit);
        files.limit = Number(/^limit .*ihard=(\d+) 1340002$/.exec(each)?.[1] ?? files.limit);
      }
      const report = command.find((each) => each.startsWith("report"));
      const count = report?.includes("-i") ? files : kb;
      return report ? `#1340002   ${count.used}   0   ${count.limit}     00 [--------]` : "";
    },
  });
  const had: [string, number, number][] = [];
  podman.before = ([command]) => {
    if (!["run", "start", "stop", "rm"].includes(command!)) return;
    had.push([command!, kb.limit - kb.used, files.limit - files.used]);
    for (const count of [kb, files]) count.used = count.limit; // The person, or Podman, takes that too.
  };
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/u1/restart", {});
  // The machine starts again: Podman's containers don't run, and there is only the agent.
  for (const container of podman.containers.values()) container.running = false;
  had.length = 0;
  await make().agent.reconcile();
  expect(had).toEqual([["start", 4096, 100], ["start", 4096, 100]]);
  await call("DELETE", "/agent/pods/u1");
  expect(new Set(had.map(([command]) => command))).toEqual(new Set(["start", "stop", "rm"]));
  expect(had.filter(([, kb, files]) => kb < 4096 || files < 100)).toEqual([]);
});

test("a container that Podman can't start again is made anew", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/u1/stop", {});
  podman.stuck = POD;
  expect((await call("GET", "/agent/proxy/u1/api/a")).status).toBe(200);
  expect(podman.did("run")).toEqual([BROWSER, POD, POD]);
});

/** Holds the first `podman <command>` on the pod. Resolves when it is reached, with what lets it go on. */
const holdAt = (podman: FakePodman, command: string) => new Promise<() => void>((reached) => {
  podman.before = (args) => {
    if (args[0] !== command || args.at(-1) !== POD) return;
    podman.before = undefined;
    return new Promise<void>((go) => reached(go));
  };
});

test("what is sent to a pod while it is being replaced waits for the new container", async () => {
  const { podman, call, agent } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  podman.images["helm-cloud-pod:latest"] = "sha256:two";
  const held = holdAt(podman, "rm");
  const update = agent.reconcile();
  const go = await held; // The old container is stopped.
  const sent = call("POST", "/agent/proxy/u1/api/chat", { text: "hi" });
  await Bun.sleep(5);
  go();
  expect(await sent).toMatchObject({ status: 200, body: { path: "/api/chat", body: '{"text":"hi"}' } });
  await update;
});

test("a request during the deletion of a pod doesn't bring it back, and one to set it up again does", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  let held = holdAt(podman, "rm");
  let deleted = call("DELETE", "/agent/pods/u1");
  let go = await held;
  const used = call("GET", "/agent/proxy/u1/api/a");
  await Bun.sleep(5);
  go();
  expect((await deleted).status).toBe(200);
  expect((await used).status).toBe(502);
  expect(podman.containers.size + podman.networks.size).toBe(0);

  await call("POST", "/agent/pods/ensure", ENSURE);
  held = holdAt(podman, "rm");
  deleted = call("DELETE", "/agent/pods/u1");
  go = await held;
  const again = call("POST", "/agent/pods/ensure", ENSURE);
  await Bun.sleep(5);
  go();
  expect([(await deleted).status, (await again).status]).toEqual([200, 200]);
  expect([...podman.containers.keys()]).toEqual([BROWSER, POD]);
  expect((await call("GET", "/agent/pods")).body).toMatchObject({ pods: [{ userId: "u1", status: "running" }] });
});

test("an update that waited for new settings uses them, not the ones it began with", async () => {
  const { podman, call, agent } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  const held = holdAt(podman, "inspect");
  const update = agent.reconcile();
  const go = await held;
  const changed = call("POST", "/agent/pods/ensure", { ...ENSURE, hubApiKey: "hk_new_key" });
  const second = agent.reconcile();
  await Bun.sleep(5);
  go();
  await Promise.all([update, changed, second]);
  expect(podman.containers.get(POD)!.env).toContain("HELM_HUB_API_KEY=hk_new_key\n");
  expect(podman.did("run")).toEqual([BROWSER, POD, POD]);
});

test("a stopped pod starts when somebody uses it, once for all who do", async () => {
  const { podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  await call("POST", "/agent/pods/u1/stop", {});
  expect([...podman.containers.values()].map(({ running }) => running)).toEqual([false, false]);
  const used = await Promise.all([call("GET", "/agent/proxy/u1/api/a"), call("POST", "/agent/proxy/u1/api/b", { text: "hi" })]);
  expect(used).toMatchObject([{ status: 200, body: { path: "/api/a" } }, { status: 200, body: { path: "/api/b", body: '{"text":"hi"}' } }]);
  expect(podman.did("start")).toEqual([BROWSER, POD]);

  // Stopped or removed without the agent.
  podman.containers.get(POD)!.running = false;
  expect(await call("GET", "/agent/proxy/u1/api/c")).toMatchObject({ status: 200, body: { path: "/api/c" } });
  podman.containers.delete(POD);
  expect(await call("GET", "/agent/proxy/u1/api/d")).toMatchObject({ status: 200, body: { path: "/api/d" } });
});

test("restart restarts, and delete removes both containers and the network but no files", async () => {
  const { root, podman, call } = setup();
  await call("POST", "/agent/pods/ensure", ENSURE);
  writeFileSync(join(root, "pods/u1/data/kept"), "");
  expect((await call("POST", "/agent/pods/u1/restart", {})).status).toBe(200);
  expect([podman.did("stop"), podman.did("start")]).toEqual([[POD], [POD]]);
  expect((await call("DELETE", "/agent/pods/u1")).status).toBe(200);
  expect(podman.containers.size + podman.networks.size).toBe(0);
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
