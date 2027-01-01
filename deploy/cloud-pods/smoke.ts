#!/usr/bin/env bun
/**
 * Runs the real thing on a throwaway Linux machine with Docker, and fails unless it works: Hub and Cloud Pod Agent with
 * docker compose, and the pod and its public browser as the agent makes them. CI does this
 * (.github/workflows/cloud-pods.yml). It makes and removes containers, images and folders under /srv/helm-pods,
 * /mnt/helm-efs and /var/lib/helm-cloud-agent, and sets the host's firewall, so it refuses to run anywhere else.
 */
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { $ } from "bun";
import { CdpBrowserPod, MAX_TABS } from "../../packages/daemon/src/browser/cdp-browser";
import { BROWSER_IMAGE } from "../../packages/hub/src/cloud-agent/server";

if (process.platform !== "linux" || !process.env.CI) throw new Error("smoke.ts runs on a CI machine only");

$.cwd(resolve(import.meta.dir, "../.."));
const IMAGE = "helm-cloud-pod:latest";
const VERSION = "0.0.0-smoke";
const key = (prefix: string) => `${prefix}${randomBytes(24).toString("hex")}`;
const adminKey = key("hka_");
const agentToken = key("hca_");
const browserToken = key("");
const gateway = (await $`docker network inspect bridge -f ${"{{(index .IPAM.Config 0).Gateway}}"}`.text()).trim();
const hub = `http://${gateway}:4343`;
const compose = ["compose", "-f", "deploy/cloud-pods/docker-compose.yml", "-f", "deploy/cloud-pods/docker-compose.smoke.yml"];
const composeEnv = { ...process.env, HELM_CLOUD_AGENT_TOKEN: agentToken, SMOKE_HUB_URL: hub, SMOKE_VERSION: VERSION, SMOKE_ADMIN_KEY: adminKey } as Record<string, string>;

function check(what: string, ok: unknown, got?: unknown): void {
  if (!ok) throw new Error(`${what}${got === undefined ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)}`}`);
  console.log(`ok  ${what}`);
}

async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 60_000; !(await ready().catch(() => false)); await Bun.sleep(500)) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
  }
}

async function api(token: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${hub}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

/** The pod's image as built, with telemetry off and something to tell two versions apart. */
const tagPodImage = (version: number) => $`docker build -q -t ${IMAGE} - < ${new Response(`FROM helm-cloud-pod:built\nENV HELM_TELEMETRY=0 DO_NOT_TRACK=1\nLABEL smoke=${version}\n`)}`.quiet();

async function main(): Promise<void> {
  await $`docker build -t helm-cloud-pod:built --build-arg HELM_BUILD_VERSION=${VERSION} -f deploy/cloud-pods/Dockerfile.pod .`;
  await tagPodImage(1);
  console.log(`pod image: ${Math.round(Number(await $`docker image inspect -f ${"{{.Size}}"} ${IMAGE}`.text()) / 1e6)} MB`);
  await $`docker pull -q ${BROWSER_IMAGE}`; // The agent does this by itself, but a pod made before it is done has no public browser yet.
  await $`sudo sh deploy/cloud-pods/firewall.sh`;
  await $`docker ${compose} up -d --build`.env(composeEnv);
  await until("the Hub answers", async () => (await fetch(`${hub}/healthz`)).ok);
  const hubVersion = (await (await fetch(`${hub}/healthz`)).json()).version;
  check("the Hub knows its version", hubVersion === VERSION, hubVersion);
  const agentAnswers = () => until("the agent answers", async () => (await fetch("http://127.0.0.1:4444/agent/health")).status === 401);
  await agentAnswers();

  await api(adminKey, "POST", "/api/admin/cloud/hosts", { region: "us-east-1", label: "Smoke", endpointUrl: "http://127.0.0.1:4444", agentToken });
  for (const type of ["claude", "codex"]) await api(adminKey, "POST", "/api/admin/providers", { slug: `smoke-${type}`, type });
  const { invite } = await api(adminKey, "POST", "/api/admin/users", { email: "smoke@example.com", name: "Smoke" });
  const { apiKey: { key: userKey } } = await api("", "POST", "/api/invites/accept", { token: invite.url.split("#")[1], deviceName: "Smoke" });
  const { userId } = await api(userKey, "GET", "/api/me");
  const { pod: { containerName: pod } } = await api(userKey, "POST", "/api/cloud/pod/ensure", {});
  const browser = `${pod}-browser`;

  const inPod = async (script: string) => {
    const { exitCode, stdout, stderr } = await $`docker exec ${pod} sh -c ${script}`.nothrow().quiet();
    if (exitCode) throw new Error(`in the pod: ${script}\nexited ${exitCode}\n${stdout}${stderr}`.slice(0, 4000));
    return stdout.toString().trim();
  };
  const inspect = async (name: string) => JSON.parse(await $`docker inspect ${name}`.text())[0];
  const health = () => api(userKey, "GET", "/pods/me/health");
  const tool = async (name: string, args: Record<string, unknown>) => {
    const reply = await api(userKey, "POST", "/pods/me/api/rpc", { id: "smoke", method: "tools.call", params: { name, arguments: args } });
    if (reply.result?.status !== "ok") throw new Error(`${name}: ${JSON.stringify(reply).slice(0, 2000)}`);
    return reply.result.output;
  };

  const { podId, version } = await health();
  check("helmd is healthy, through the Hub", podId);
  check("helmd knows its version", version === VERSION, version);
  const list = await fetch(`${hub}/pods/me/api/rpc`, {
    method: "POST", headers: { authorization: `Bearer ${userKey}`, "content-type": "application/json" }, body: JSON.stringify({ id: "smoke", method: "agents.list", params: {} }),
  });
  check("a long list comes packed, and can be read", list.headers.get("content-encoding") === "gzip" && (await list.json()).ok, list.headers.get("content-encoding") ?? "not packed");
  const process = await inPod(`for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = helmd ] && echo $p && break; done`);
  check("helmd does not run as root", (await inPod(`stat -c %u ${process}`)) === "1000", process);
  check("agents start in the synced folder", (await inPod(`readlink ${process}/cwd`)) === "/workspace");
  check("there is no way in without a token", (await inPod(`curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"id":"1","method":"browser.status"}' http://127.0.0.1:4242/api/rpc`)) === "401");
  await checkFirewall(inPod);
  check("claude runs", /\d+\.\d+/.test(await inPod("claude --version")));
  check("codex runs", /\d+\.\d+/.test(await inPod("codex --version")));
  check("claude and codex are pointed at the Hub",
    (await inPod("cat ~/.claude/settings.json")).includes(`${hub}/p/smoke-claude`) && (await inPod("cat ~/.codex/config.toml")).includes(`${hub}/p/smoke-codex/v1`));
  const dom = await inPod(`chromium --headless=new --disable-dev-shm-usage --dump-dom 'data:text/html,<p id=a></p><script>a.textContent="six times seven is "+6*7</script>' 2>&1`);
  check("Chromium opens a data: page, with its sandbox on", dom.includes("six times seven is 42"), dom.slice(-3000));

  // What packages/daemon/src/agents/cloud-pod.ts promises the agents, in the login shell Codex uses.
  const asAgent = (script: string) => inPod(`bash -lc ${$.escape(script)}`);
  check("the tools agents are told of are there",
    (await asAgent("for tool in git gh python3 pip uv uvx npm pnpm make sqlite3 jq rg fd convert pdftotext pdftoppm file less ps zip xz wget rsync tree; do command -v $tool >/dev/null || echo $tool; done; python3 -c 'import openpyxl, venv'")) === "");
  check("pnpm runs", /^\d+\.\d+/.test(await asAgent("cd /tmp && pnpm --version")));
  check("programs count the pod's own processors", (await inPod(`tr '\\0' '\\n' < ${process}/environ | grep OMP_NUM_THREADS`)) === "OMP_NUM_THREADS=2");
  const commit = "cd $(mktemp -d) && git init -q && touch a && git add a && git commit -qm a && git log -1 --format='%an <%ae>'";
  check("git knows whose pod it is", (await asAgent(commit)) === "Smoke <smoke@example.com>");
  // Each script's whole everyday range in one font: some fonts have a few letters of a script they don't support.
  const fonts = (await inPod("for range in 1f600-1f64f 905-939 bae-bb9 995-9a8 627-64a 4e00-9fa5 3041-3093 30a1-30f6 ac00-d7a3; do fc-list :charset=$range family | head -1 | grep -q . || echo $range; done"));
  check("there are letters for emoji, Hindi, Tamil, Bengali, Arabic, Chinese, Japanese and Korean", fonts === "", fonts);
  await asAgent("npm install -g --no-fund --no-audit cowsay@1.6.0 && uv tool install -q pycowsay==0.0.0.2");
  const installed = async (after: string) => check(`what an agent installed runs after ${after}`, (await asAgent("cowsay npm | grep -c npm && pycowsay uv | grep -c uv")) === "1\n1");
  await installed("installing it");
  // Node is in the folder helmd starts Claude from, /usr/local/bin, which has a pnpm too.
  await asAgent("npm install -g --no-fund --no-audit pnpm@9.15.0");
  const fromHelmd = await tool("cli_run", { cli: "node", args: ["-p", "process.execPath + ' ' + child_process.execSync('pnpm --version', { cwd: '/tmp' })"] });
  check("an agent's own version comes before the image's, in what helmd starts", fromHelmd.stdout.trim() === "/usr/local/bin/node 9.15.0", fromHelmd);
  check("and in a login shell", (await asAgent("cd /tmp && pnpm --version")) === "9.15.0");
  await asAgent("mkdir -p ~/page && cd ~/page && npm init -y >/dev/null && npm install --no-fund --no-audit playwright-core@1.57.0");
  const page390 = await asAgent(`cd ~/page && node -e '(async () => {
    const browser = await require("playwright-core").chromium.launch({ channel: "chrome" });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.on("console", (message) => console.log(message.text()));
    await page.setContent("<script>console.log(innerWidth)</script>");
    await browser.close();
  })()'`);
  check("Playwright finds the installed Chromium, sandbox on", page390 === "390", page390);

  const { HostConfig, Config, Mounts, NetworkSettings } = await inspect(browser);
  check("the public browser is unprivileged and alone",
    HostConfig.ReadonlyRootfs && Config.User === "65534:65534" && !Mounts.length && !Object.keys(HostConfig.PortBindings ?? {}).length && HostConfig.Memory === 1024 ** 3
      && Object.keys(NetworkSettings.Networks).join() === `${pod}-net`, { HostConfig, Mounts });

  // The page is helmd's own, which the public browser must not reach. So this also is Chromium opened by helmd.
  const opened = await tool("helm_browser_open", { mode: "public", url: "http://127.0.0.1:4242/health" });
  check("the public browser refuses private addresses, and the page opens in Chromium", opened.engine === "chromium" && !/answer|connection|have it/.test(opened.note), opened);
  const shot = await tool("helm_browser_action", { tabId: opened.tab.tabId, action: { kind: "screenshot" } });
  check("helmd takes a screenshot in Chromium", shot.engine === "chromium" && shot.screenshot?.base64.length > 1000, shot.error);

  // Each tab is about 14 processes. That was too many for the pod long before this.
  const openPage = async () => (await tool("helm_browser_open", { mode: "managed-pod", url: "http://127.0.0.1:4242/health" })).tabs.length as number;
  let tabs = 0;
  for (let i = 0; i < MAX_TABS + 10; i++) tabs = await openPage();
  check(`${MAX_TABS + 10} pages open, and the oldest close`, tabs === MAX_TABS, tabs);
  const chromium = () => inPod(`for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q -- '--remote-debugging-port' && ! grep -q -- --type= $p/cmdline && basename $p; done; true`);
  const hung = await chromium();
  await inPod(`kill -STOP ${hung.split("\n").join(" ")}`);
  check("a Chromium that hangs is started again", (await openPage()) === 1 && (await chromium()) !== hung, hung);

  const page = await tool("helm_browser_open", { mode: "public", url: "https://example.com/" });
  check("a public page opens in the pod's own Blood Browser", page.engine === "blood" && page.tab.title === "Example Domain", page);

  await checkBloodBrowser();

  // The synced Cloud folder: what another device put there, and what an agent makes.
  const cloudFile = (path: string) => `${hub}/api/sync/files/content?namespace=workspace&path=${path}`;
  const asUser = { authorization: `Bearer ${userKey}` };
  const script = "#!/bin/sh\necho from a laptop\n";
  const put = await fetch(`${cloudFile("laptop.sh")}&expectedVersion=0&executable=1&sha256=${createHash("sha256").update(script).digest("hex")}`, { method: "PUT", headers: asUser, body: script });
  check("the Hub takes a file for the Cloud folder", put.ok, put.ok || (await put.text()));
  const syncPod = async () => {
    const reply = await api(userKey, "POST", "/pods/me/api/rpc", { id: "smoke", method: "hub.files.syncNow", params: {} });
    if (!reply.ok || reply.result.status.problems.length) throw new Error(`syncing the Cloud folder: ${JSON.stringify(reply).slice(0, 2000)}`);
    return reply.result.files;
  };
  await inPod("echo from an agent > /workspace/agent.txt");
  await syncPod();
  check("a file from another device is in the pod, and a program still runs", (await inPod("/workspace/laptop.sh")) === "from a laptop");
  check("an agent's file is on the Hub", (await (await fetch(cloudFile("agent.txt"), { headers: asUser })).text()) === "from an agent\n");

  await inPod("echo kept > ~/smoke && echo kept > /workspace/smoke");
  const kept = async (after: string) =>
    check(`everything is still there after ${after}`, (await health()).podId === podId && (await inPod("cat ~/smoke /workspace/smoke")) === "kept\nkept");
  // An agent's project, in the folder helmd starts in.
  await inPod(`echo 'preload = ["./gone.ts"]' > /workspace/bunfig.toml`);
  await api(userKey, "POST", "/api/cloud/pod/restart", {});
  await kept("a restart, and a project in the synced folder doesn't keep helmd from starting");
  await inPod("rm /workspace/bunfig.toml");
  await api(adminKey, "POST", `/api/admin/cloud/pods/${userId}/stop`, {});
  check("a pod can be stopped", !(await inspect(pod)).State.Running);
  await kept("a stop, and using it starts it");
  const { Id: before, Image: oldImage } = await inspect(pod);
  // As a Chromium leaves it that was killed in a container of another name.
  await inPod("ln -sfn another-container-42 /data/browser-profile/SingletonLock");
  await tagPodImage(2);
  // Again and again, because a pod whose agents are at work is left alone.
  await until("a new image makes a new container", async () => {
    await api(userKey, "POST", "/api/cloud/pod/ensure", {});
    return (await inspect(pod)).Id !== before;
  });
  check("the new container has the new image", (await inspect(pod)).Config.Labels.smoke === "2");
  await kept("a new image");
  await installed("a new image");
  // The agent does this after it has looked at every pod: every five minutes, and when it starts.
  await $`docker ${compose} restart cloud-agent`.env(composeEnv).quiet();
  await agentAnswers();
  await until("the old image is removed", async () => (await $`docker image inspect ${oldImage}`.nothrow().quiet()).exitCode !== 0);
  check("the old image is removed, and no other", (await $`docker image inspect ${IMAGE} helm-cloud-pod:built ${BROWSER_IMAGE}`.nothrow().quiet()).exitCode === 0);
  const synced = await syncPod();
  check("syncing goes on in the new container, and nothing is deleted or doubled", !synced.deleted && !synced.conflicts && (await inPod("ls /workspace")) === "agent.txt\nlaptop.sh\nsmoke", synced);
  const reopened = await tool("helm_browser_open", { mode: "public", url: "http://127.0.0.1:4242/health" });
  check("Chromium opens the profile that a killed one left locked", reopened.engine === "chromium", reopened);
}

/** A machine in the host's private network, as EFS is one, that answers on a name server's port and on EFS's. */
async function checkFirewall(inPod: (script: string) => Promise<string>): Promise<void> {
  const address = "192.168.231.2";
  await $`sudo ip netns add helm-smoke`;
  await $`sudo ip link add helm-smoke type veth peer name eth0 netns helm-smoke`;
  await $`sudo ip addr add 192.168.231.1/30 dev helm-smoke`;
  await $`sudo ip link set helm-smoke up`;
  await $`sudo ip -n helm-smoke addr add ${address}/30 dev eth0`;
  await $`sudo ip -n helm-smoke link set eth0 up`;
  const serve = 'for (const port of [53, 2049]) Bun.serve({ hostname: "0.0.0.0", port, fetch: () => new Response("private") })';
  const machine = Bun.spawn(["sudo", "ip", "netns", "exec", "helm-smoke", process.execPath, "-e", serve], { stdout: "inherit", stderr: "inherit" });
  try {
    await until("the host reaches a machine in its private network", async () => (await fetch(`http://${address}:2049`)).ok);
    check("a pod reaches name servers there", (await inPod(`curl -s -m 5 http://${address}:53`)) === "private");
    check("and nothing else, such as EFS", (await inPod(`curl -s -m 5 http://${address}:2049 || echo no`)) === "no");
  } finally {
    machine.kill();
    await $`sudo ip netns del helm-smoke`.nothrow();
  }
}

/** The pinned Blood Browser with Helm's own client. One that may open private addresses, because the page is on this machine. */
async function checkBloodBrowser(): Promise<void> {
  const site = Bun.serve({
    hostname: "0.0.0.0", port: 0,
    fetch: (req) => req.url.endsWith("/refused") ? new Response("<h1>Forbidden</h1>", { status: 403, headers: { "content-type": "text/html" } }) : new Response("<!doctype html><title>Smoke page</title><h1>Hello</h1><a href='/next'>Next page</a><input type=password aria-label=Password>", { headers: { "content-type": "text/html" } }),
  });
  await $`docker run -d --name helm-smoke-blood -p 127.0.0.1:9333:9222 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges -e BLOOD_BROWSER_TOKEN=${browserToken} ${BROWSER_IMAGE} cdp --allow-private-networks`.quiet();
  const connect = (token: string) => new CdpBrowserPod({ profileDir: "/unused", headless: true, webApps: { listApps: () => [] }, blood: { url: "ws://127.0.0.1:9333", token } });
  const blood = connect(browserToken);
  try {
    await until("Blood Browser answers", async () => (await fetch("http://127.0.0.1:9333/json/version")).status === 401);
    check("Blood Browser wants its token", await connect("wrong").openTab().then(() => false, () => true));
    const { tab: { tabId } } = await blood.openTab({ url: `http://${gateway}:${site.port}/` });
    const why = await blood.checkPublicPage(tabId);
    check("Blood Browser opens a local page", !why, why);
    const act = (action: Parameters<typeof blood.action>[0]["action"]) => blood.action({ requestId: "smoke", tabId, action });
    const seen = await act({ kind: "snapshot_aria", interestingOnly: true });
    check("Blood Browser reads the page", seen.title === "Smoke page" && seen.ariaSnapshot?.includes("Next page"), seen);
    const shot = await act({ kind: "screenshot", fullPage: false });
    const bytes = Buffer.from(shot.screenshot?.base64 ?? "", "base64");
    check("Blood Browser returns a screenshot", shot.ok && bytes.length > 1000 && bytes.subarray(0, 2).toString("hex") === "ffd8", { error: shot.error, bytes: bytes.length });
    const ref = seen.ariaSnapshot?.match(/Password" \[ref=(\w+)\]/)?.[1];
    check("Helm types no password there", ref && (await act({ kind: "type", ref, text: "x", submit: false })).error?.includes("password field"), seen.ariaSnapshot);
    const refused = await blood.openTab({ url: `http://${gateway}:${site.port}/refused` });
    const reason = await blood.checkPublicPage(refused.tab.tabId);
    check("a page that refuses Blood Browser is noticed", reason?.includes("HTTP 403"), reason ?? "nothing noticed");
  } finally {
    await blood.stop();
    site.stop(true);
  }
}

try {
  await main();
  console.log("Cloud Pod smoke test passed");
} catch (error) {
  console.error(`::error::${error instanceof Error ? error.message : error}`);
  for (const name of (await $`docker ps -a --format ${"{{.Names}}"}`.text()).trim().split("\n")) {
    console.log(`::group::${name}`);
    await $`docker inspect -f ${"{{json .State}}"} ${name}`.nothrow();
    await $`docker logs --tail 80 ${name}`.nothrow();
    console.log("::endgroup::");
  }
  process.exitCode = 1;
}
