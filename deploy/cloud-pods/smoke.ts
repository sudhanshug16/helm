#!/usr/bin/env bun
/**
 * Runs the real thing on a throwaway Ubuntu LTS machine, and fails unless it works: setup-host.sh with what it starts, a Hub,
 * and two people's pods and public browsers as the Cloud Pod Agent makes them. CI does this (.github/workflows/cloud-pods.yml).
 * It changes the machine's firewall, services and /srv, so it refuses to run anywhere else.
 */
import { createHash, randomBytes } from "node:crypto";
import { totalmem } from "node:os";
import { resolve } from "node:path";
import { $ } from "bun";
import { CdpBrowserPod, MAX_TABS } from "../../packages/daemon/src/browser/cdp-browser";
import { BROWSER_IMAGE } from "../../packages/hub/src/cloud-agent/server";
import { checkApart, type Pod } from "./smoke-apart";

if (process.platform !== "linux" || !process.env.CI) throw new Error("smoke.ts runs on a CI machine only");

$.cwd(resolve(import.meta.dir, "../.."));
const IMAGE = "helm-cloud-pod:latest";
const VERSION = "0.0.0-smoke";
const key = (prefix: string) => `${prefix}${randomBytes(24).toString("hex")}`;
const adminKey = key("hka_");
const browserToken = key("");
/** This machine, as pods would reach it. */
const own = (await $`hostname -I`.text()).trim().split(" ").filter((ip) => ip.includes(".") && !ip.startsWith("10.231."));
const hub = `http://${own[0]}:4343`;
/** What one person may fill, small enough to try. */
const DISK = 2, SYSTEM_DISK = 3;

function check(what: string, ok: unknown, got?: unknown): void {
  if (!ok) throw new Error(`${what}${got === undefined ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)}`}`);
  console.log(`ok  ${what}`);
}

async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 60_000; !(await ready().catch(() => false)); await Bun.sleep(500)) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
  }
}

const agentAnswers = () => until("the agent answers", async () => (await fetch("http://127.0.0.1:4444/agent/health")).status === 401);

async function api(token: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${hub}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

/** The pod's image as built, with telemetry off and something to tell two versions apart. */
const tagPodImage = (version: number) => $`sudo podman build -q -t ${IMAGE} - < ${new Response(`FROM helm-cloud-pod:built\nENV HELM_TELEMETRY=0 DO_NOT_TRACK=1\nLABEL smoke=${version}\n`)}`.quiet();

/** Somebody with a device on the Hub, and their pod. */
type Member = Pod & { key: string };

const inspect = async (name: string) => JSON.parse(await $`sudo podman inspect ${name}`.text())[0];
const settingsFile = "/etc/helm-cloud.env";

async function main(): Promise<void> {
  // Written by hand, so without quotes: setup-host.sh has to find its own in there too.
  await $`echo ${`HELM_CLOUD_REGION=smoke\nHELM_CLOUD_POD_DISK=${DISK}g\nHELM_CLOUD_POD_SYSTEM_DISK=${SYSTEM_DISK}g`} | sudo tee -a ${settingsFile}`.quiet();
  // Directly under `/`, so it is on the system's disk even on CI runners where `/mnt` is a separate disk.
  const unmounted = await $`sudo ./deploy/cloud-pods/setup-host.sh --workspaces /helm-smoke-unmounted --version ${VERSION}`.nothrow().quiet();
  check("a network disk that is not mounted is noticed before anything else", unmounted.exitCode === 1 && unmounted.stderr.includes("/helm-smoke-unmounted is on the system's disk"), unmounted.stderr.toString());
  await $`sudo ./deploy/cloud-pods/setup-host.sh --hub ${own[0]}:4343 --version ${VERSION}`;
  check("the machine remembers its version", (await $`grep HELM_CLOUD_VERSION ${settingsFile}`.text()).trim() === `HELM_CLOUD_VERSION="${VERSION}"`);
  await $`sudo podman tag ${IMAGE} helm-cloud-pod:built`;
  await tagPodImage(1);
  console.log(`pod image: ${Math.round(Number(await $`sudo podman image inspect -f ${"{{.Size}}"} ${IMAGE}`.text()) / 1e6)} MB`);
  await $`sudo podman pull -q ${BROWSER_IMAGE}`; // The agent does this by itself, but a pod made before it is done has no public browser yet.
  // A throwaway Hub on the same machine.
  await $`sudo podman build --layers=false -q -t helm-hub:smoke --build-arg HELM_BUILD_VERSION=${VERSION} --ignorefile packages/hub/Dockerfile.dockerignore -f packages/hub/Dockerfile .`.quiet();
  await $`sudo podman run -d --name helm-smoke-hub --init --network host -e HELM_HUB_PUBLIC_URL=${hub} -e HELM_HUB_ADMIN_KEY=${adminKey} -e HELM_TELEMETRY=0 helm-hub:smoke`.quiet();
  const agentToken = (await $`sudo cat /var/lib/helm-cloud-agent/agent-token.txt`.text()).trim();
  await until("the Hub answers", async () => (await fetch(`${hub}/healthz`)).ok);
  const hubVersion = (await (await fetch(`${hub}/healthz`)).json()).version;
  check("the Hub knows its version", hubVersion === VERSION, hubVersion);
  await agentAnswers();

  await api(adminKey, "POST", "/api/admin/cloud/hosts", { region: "smoke", label: "Smoke", endpointUrl: "http://127.0.0.1:4444", agentToken });
  for (const type of ["claude", "codex"]) await api(adminKey, "POST", "/api/admin/providers", { slug: `smoke-${type}`, type });
  const join = async (email: string, name: string): Promise<Member> => {
    const { invite } = await api(adminKey, "POST", "/api/admin/users", { email, name });
    const { apiKey: { key } } = await api("", "POST", "/api/invites/accept", { token: invite.url.split("#")[1], deviceName: "Smoke" });
    const { userId } = await api(key, "GET", "/api/me");
    const { pod: { containerName } } = await api(key, "POST", "/api/cloud/pod/ensure", {});
    return {
      key, userId, name: containerName,
      run: async (script) => {
        // As Dockerfile.pod starts helmd.
        const { exitCode, stdout, stderr } = await $`sudo podman exec ${containerName} setpriv --inh-caps=-all --ambient-caps=-all sh -c ${script}`.nothrow().quiet();
        if (exitCode) throw new Error(`in the pod: ${script}\nexited ${exitCode}\n${stdout}${stderr}`.slice(0, 4000));
        return stdout.toString().trim();
      },
    };
  };
  const me = await join("smoke@example.com", "Smoke"), colleague = await join("second@example.com", "Second");
  const { key: userKey, userId, name: pod, run: inPod } = me;
  const browser = `${pod}-browser`;
  const health = () => api(userKey, "GET", "/pods/me/health");
  const tool = async (name: string, args: Record<string, unknown>) => {
    const reply = await api(userKey, "POST", "/pods/me/api/rpc", { id: "smoke", method: "tools.call", params: { name, arguments: args } });
    if (reply.result?.status !== "ok") throw new Error(`${name}: ${JSON.stringify(reply).slice(0, 2000)}`);
    return reply.result.output;
  };

  await checkApart(me, colleague, { hub, own, check });
  await checkLimits(me, colleague, health);
  await checkFull(me, colleague, health);
  await checkInstalling(me);

  const { podId, version } = await health();
  check("helmd is healthy, through the Hub", podId);
  check("helmd knows its version", version === VERSION, version);
  const list = await fetch(`${hub}/pods/me/api/rpc`, {
    method: "POST", headers: { authorization: `Bearer ${userKey}`, "content-type": "application/json" }, body: JSON.stringify({ id: "smoke", method: "agents.list", params: {} }),
  });
  check("a long list comes packed, and can be read", list.headers.get("content-encoding") === "gzip" && (await list.json()).ok, list.headers.get("content-encoding") ?? "not packed");
  const process = await inPod(`for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = helmd ] && echo $p && break; done`);
  check("helmd is not root, and has nothing of what root may do", (await inPod(`stat -c %u ${process}; grep CapEff ${process}/status`)) === "1000\nCapEff:\t0000000000000000", process);
  check("that user has a name and a home folder", (await inPod("id -un && node -p 'os.userInfo().homedir'")) === "helm\n/data/home");
  check("agents start in the synced folder", (await inPod(`readlink ${process}/cwd`)) === "/workspace");
  check("there is no way in without a token", (await inPod(`curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"id":"1","method":"browser.status"}' http://127.0.0.1:4242/api/rpc`)) === "401");
  check("claude runs", /\d+\.\d+/.test(await inPod("claude --version")));
  check("codex runs", /\d+\.\d+/.test(await inPod("codex --version")));
  check("agy runs", /\d+\.\d+/.test(await inPod("agy --version")));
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
  // For an old project. Codex, npm and pnpm don't run with it.
  const old = await asAgent("npm install -g --no-fund --no-audit node@12.22.12 >/dev/null && node --version");
  const codex = await tool("cli_run", { cli: "codex", args: ["--version"] });
  check("an old Node at home comes first, and the image's own CLIs run with the image's", old === "v12.22.12" && codex.exitCode === 0 && (await asAgent("npm uninstall -g node >/dev/null && node --version")).startsWith("v24"), { old, codex });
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
    HostConfig.ReadonlyRootfs && Config.User === "65534:65534" && !Mounts.filter(({ Type }: { Type: string }) => Type !== "tmpfs").length && !Object.keys(HostConfig.PortBindings ?? {}).length && HostConfig.Memory === 1024 ** 3
      && Object.keys(NetworkSettings.Networks).join() === Object.keys((await inspect(pod)).NetworkSettings.Networks).join(), { HostConfig, Mounts });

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
  // For when the other person's pod is deleted and made again: among their files are some that XFS counts for nobody.
  await colleague.run("echo kept > /data/kept && ln -s /nowhere /data/link && ln -s /nowhere /workspace/link && mkfifo /workspace/pipe && sudo chown root /workspace");
  const userOf = async () => (await $`sudo cat /proc/${(await inspect(colleague.name)).State.Pid}/uid_map`.text()).trim();
  const colleagueWas = await userOf();
  // As when the machine starts again: nothing runs, and there is only the agent to begin with.
  await api(adminKey, "POST", `/api/admin/cloud/pods/${colleague.userId}/stop`, {});
  await $`sudo systemctl stop helm-cloud-agent`;
  check("pods go on without the agent", (await inspect(pod)).State.Running);
  await fillSystem(me);
  const { Id: full } = await inspect(pod);
  // Newer Podmans end it, and then have no room to clear up after it.
  await $`sudo podman stop -t 20 ${pod} ${browser}`.nothrow().quiet();
  check("the pods don't run", !(await inspect(pod)).State.Running && !(await inspect(browser)).State.Running);
  await $`sudo systemctl start helm-cloud-agent`;
  await until("the pods that ran are started again", async () => (await inspect(pod)).State.Running && (await inspect(browser)).State.Running);
  check("and not the one that was stopped", !(await inspect(colleague.name)).State.Running);
  // With no room for it, newer Podmans start a container in which everything is read-only, and older ones don't start it.
  check("also one that its person has filled, which can be emptied then",
    (await inPod("sudo rm -r /opt/full && echo x > /tmp/smoke && rm /tmp/smoke && echo ok")) === "ok" && (await inspect(pod)).Id === full);
  await kept("a start of the machine");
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
  check("something in /etc doesn't stay", (await inPod("ls /etc/smoke 2>/dev/null || echo gone")) === "gone");
  await until("what was installed with apt is back", async () => !!(await inPod("redis-server --version")));
  const restored = () => until("packages are put back", async () => (await inPod("[ -e /var/lib/helm-packages-restored ] && echo yes")) === "yes");
  await restored();
  console.log(`putting packages back:\n${await inPod("tail -5 /data/apt/restore.log")}`);
  check("and it is known to be there by choice", (await inPod("cat /data/apt/packages")).split("\n").includes("redis-server"));
  // As a restart leaves it that came while packages were put back.
  await inPod("sudo rm /var/lib/helm-packages-restored; sudo dpkg --unpack /data/apt/archives/redis-server_*.deb >/dev/null; sudo helm-packages start");
  await restored();
  check("a restart in the middle of that breaks nothing", (await inPod("sudo dpkg --audit; cat /data/apt/missing; grep -x redis-server /data/apt/packages; redis-server --version | cut -c 1-5")) === "redis-server\nRedis");
  // The other pod is still made from the old image.
  await api(adminKey, "DELETE", `/api/admin/cloud/pods/${colleague.userId}`);
  // The agent does this after it has looked at every pod: every five minutes, and when it starts.
  await $`sudo systemctl restart helm-cloud-agent`;
  await agentAnswers();
  await until("the old image is removed", async () => (await $`sudo podman image inspect ${oldImage}`.nothrow().quiet()).exitCode !== 0);
  check("the old image is removed, and no other", (await $`sudo podman image inspect ${IMAGE} helm-cloud-pod:built ${BROWSER_IMAGE}`.nothrow().quiet()).exitCode === 0);
  // And for files from a backup, which keeps their owners, and not for whom XFS counts them.
  const files = `/srv/helm/pods/${colleague.userId}`;
  await $`sudo sh -ec ${`cd ${files}; tar --numeric-owner -cf ../backup.tar data; rm -r data; tar --numeric-owner -xpf ../backup.tar; rm ../backup.tar`}`;
  check("files from a backup count for nobody", (await $`sudo lsattr -pd ${files}/data`.text()).trim().startsWith("0 "));
  await api(colleague.key, "POST", "/api/cloud/pod/ensure", {});
  check("until the pod starts, and then for their person again", (await colleague.run(`fallocate -l ${DISK}G /data/big 2>&1; rm -f /data/big`)).includes("No space left"));
  check("a pod that was deleted is made again for the same files, as the same user",
    (await colleague.run("cat /data/kept; stat -c %U /data/kept /workspace /workspace/link")) === "kept\nhelm\nhelm\nhelm" && (await userOf()) === colleagueWas);
  for (let i = 0; i < 6; i++) {
    await api(adminKey, "DELETE", `/api/admin/cloud/pods/${colleague.userId}`);
    const asked = api(colleague.key, "POST", "/api/cloud/pod/ensure", {}).catch(() => undefined);
    // Podman takes a fifth of a second for it. The pattern doesn't match itself, in the command that looks.
    await $`timeout 60 sh -c ${`until pgrep -f 'podman run .*--name [${colleague.name[0]}]${colleague.name.slice(1)} '; do sleep 0.005; done`}`.quiet();
    await Bun.sleep(i * 30);
    await $`sudo systemctl reset-failed helm-cloud-agent`.nothrow().quiet();
    await $`sudo systemctl restart helm-cloud-agent`;
    await asked;
    await agentAnswers();
    await api(colleague.key, "POST", "/api/cloud/pod/ensure", {});
  }
  check("a pod can be used whenever the agent was restarted while it was made", (await api(colleague.key, "GET", "/pods/me/health")).podId);
  const synced = await syncPod();
  check("syncing goes on in the new container, and nothing is deleted or doubled", !synced.deleted && !synced.conflicts && (await inPod("ls /workspace")) === "agent.txt\nlaptop.sh\nsmoke", synced);
  const reopened = await tool("helm_browser_open", { mode: "public", url: "http://127.0.0.1:4242/health" });
  check("Chromium opens the profile that a killed one left locked", reopened.engine === "chromium", reopened);
}

/** One person's work can use up what is theirs, and nothing of anybody else's. */
async function checkLimits(me: Pod, colleague: Pod, health: () => Promise<{ podId: string }>): Promise<void> {
  const memory = Number(await me.run("cat /sys/fs/cgroup/memory.max"));
  check("a pod has a limit for memory without swap, and one for processes", memory === (await inspect(me.name)).HostConfig.Memory && (await me.run("cat /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/pids.max")) === "0\n4096", memory);
  const all = Number(await $`cat /sys/fs/cgroup/helmpods.slice/memory.max`.text()), machine = totalmem();
  check("all pods together leave some to the machine", all < machine && machine - all >= 1024 ** 3 - 4096, { all, machine });
  const ids = async () => [(await health()).podId, await colleague.run("cut -d' ' -f22 /proc/1/stat"), await me.run("cut -d' ' -f22 /proc/1/stat")].join();
  const before = await ids();
  const eat = `node -e 'const all = []; for (let i = 0; i < ${Math.ceil(memory / 2 ** 27) + 8}; i++) all.push(Buffer.alloc(2 ** 27, 1)); console.log("had it all")'`;
  const fate = await me.run(`${eat}; echo $?`);
  check("what wants more memory than a pod has is killed", fate.endsWith("137"), fate);
  check("and nothing else, in this pod or the other", (await ids()) === before, before);

  const free = async () => Number((await $`df -B1M --output=avail /srv/helm`.text()).split("\n")[1]);
  const room = await free();
  const fill = (path: string, gib: number) => me.run(`sudo fallocate -l ${gib}G ${path}/big 2>&1; sudo rm -f ${path}/big`);
  for (const path of ["/data", "/workspace", "/opt"]) check(`nobody can take more of the disk than is theirs in ${path}, also not as root`, (await fill(path, path === "/opt" ? SYSTEM_DISK : DISK)).includes("No space left"));
  check("what is theirs they can take", (await fill("/data", DISK / 2)) === "" && (await fill("/opt", SYSTEM_DISK / 2)) === "");
  // The files on the pods' disk count for the folder they are in, unless somebody could change that.
  check("and not leave the count either", /not permitted|Invalid argument/.test(await me.run(`echo x > /data/mine; sudo perl -e ${"'"}open my $f, "<", "/data/mine" or die; my $b = "\\0" x 28; ioctl($f, 0x801c581f, $b) // die $!; substr($b, 12, 4) = pack "L", 9; ioctl($f, 0x401c5820, $b) // print $!${"'"}; rm /data/mine`)));
  check("the other pods still have the same room", Math.abs((await free()) - room) < 1024, room);
}

/** Takes all that a pod may write outside of its person's files, to the last folder. */
const fillSystem = ({ run }: Pod) => run("sudo sh -c 'mkdir /opt/full; cat /dev/zero > /opt/full/a; cat /dev/zero > /opt/full/b; for i in $(seq 200); do mkdir /opt/full/$i; done' 2>/dev/null; true");

/** What is full can be emptied again, by whoever it belongs to. */
async function checkFull(me: Member, colleague: Member, health: () => Promise<{ podId: string }>): Promise<void> {
  const restart = () => api(me.key, "POST", "/api/cloud/pod/restart", {});
  const { podId } = await health();
  await me.run("cat /dev/zero > /data/big 2>/dev/null; cat /dev/zero > /data/big2 2>/dev/null; true");
  await restart();
  check("somebody who has used up their own disk can start their pod, and make room", (await health()).podId === podId && (await me.run("rm /data/big /data/big2; echo ok")) === "ok");
  await fillSystem(me);
  await restart();
  check("so can somebody who has filled the pod outside of their files", (await health()).podId === podId && (await me.run("sudo rm -r /opt/full; echo ok")) === "ok");

  await $`sudo sh -c ${"cd /srv/helm && fallocate -l $(($(df -B1 --output=avail . | tail -1) - 100000000)) filler; cat /dev/zero > filler2; true"}`.quiet();
  const free = async () => Number((await $`df -B1 --output=avail /srv/helm`.text()).split("\n")[1]);
  check("the disk of all pods is full", (await free()) < 2 ** 20, await free());
  await restart();
  await api(adminKey, "POST", `/api/admin/cloud/pods/${colleague.userId}/stop`, {});
  check("pods still stop and start when it is", (await health()).podId === podId && !(await inspect(colleague.name)).State.Running);
  const room = await free();
  check("with room that nobody in a pod can take", room > 2 ** 28 && (await me.run("sudo fallocate -l 200M /data/big 2>&1; sudo fallocate -l 200M /opt/big 2>&1; rm -f /data/big; sudo rm -f /opt/big")).split("No space left").length === 3, room);
  await $`sudo rm /srv/helm/filler /srv/helm/filler2`;
  await $`sudo systemctl restart helm-cloud-agent`;
  await until("everybody has their own limit again", async () => (await me.run(`fallocate -l ${DISK / 2}G /data/big && rm /data/big && echo ok`)) === "ok");
  check("and the room is kept again", (await $`sudo test -e /srv/helm/pods/.reserve`.nothrow().quiet()).exitCode === 0);
  await api(colleague.key, "POST", "/api/cloud/pod/ensure", {});
}

/** Root for the asking: what people and agents install from Debian works, as in any Debian. */
async function checkInstalling({ run }: Pod): Promise<void> {
  check("sudo asks for no password", (await run("sudo -n id -u")) === "0");
  await run("sudo apt-get update -q && sudo apt-get install -qy --no-install-recommends cron redis-server");
  check("a service that was installed starts, as a user of its own", (await run("sudo service redis-server start >/dev/null; sleep 1; redis-cli ping; ps -o user= -C redis-server 2>/dev/null || stat -c %U /proc/$(pidof redis-server)")).replace(/\s+/g, " ") === "PONG redis");
  check("and root can end it", (await run("sudo kill $(pidof redis-server); sleep 1; pidof redis-server || echo ended")) === "ended");
  check("its user can't open what is in the home folder, as agents are told", (await run("sudo -u redis ls /data/home 2>&1 || true")).includes("Permission denied"));
  check("a service can have a port below 1024", (await run("sudo -u redis setsid -f redis-server --port 80 --save '' >/dev/null 2>&1 </dev/null; sleep 1; redis-cli -p 80 ping; redis-cli -p 80 shutdown nosave")) === "PONG");
  check("a program that runs as another group does", (await run("echo '0 0 1 1 * true' | crontab - && crontab -l && crontab -r")) === "0 0 1 1 * true");
  await run("sudo touch /etc/smoke");
}

/** The pinned Blood Browser with Helm's own client. One that may open private addresses, because the page is on this machine. */
async function checkBloodBrowser(): Promise<void> {
  const site = Bun.serve({
    hostname: "0.0.0.0", port: 0,
    fetch: (req) => req.url.endsWith("/refused") ? new Response("<h1>Forbidden</h1>", { status: 403, headers: { "content-type": "text/html" } }) : new Response("<!doctype html><title>Smoke page</title><h1>Hello</h1><a href='/next'>Next page</a><input type=password aria-label=Password>", { headers: { "content-type": "text/html" } }),
  });
  await $`sudo podman run -d --name helm-smoke-blood -p 127.0.0.1:9333:9222 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges -e BLOOD_BROWSER_TOKEN=${browserToken} ${BROWSER_IMAGE} cdp --allow-private-networks`.quiet();
  const connect = (token: string) => new CdpBrowserPod({ profileDir: "/unused", headless: true, webApps: { listApps: () => [] }, blood: { url: "ws://127.0.0.1:9333", token } });
  const blood = connect(browserToken);
  try {
    await until("Blood Browser answers", async () => (await fetch("http://127.0.0.1:9333/json/version")).status === 401);
    check("Blood Browser wants its token", await connect("wrong").openTab().then(() => false, () => true));
    const { tab: { tabId } } = await blood.openTab({ url: `http://${own[0]}:${site.port}/` });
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
    const refused = await blood.openTab({ url: `http://${own[0]}:${site.port}/refused` });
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
  console.error(`::error::${error instanceof Error ? error.message : error}${error instanceof $.ShellError ? ` ${error.stderr}` : ""}`);
  for (const name of (await $`sudo podman ps -a --format ${"{{.Names}}"}`.text()).trim().split("\n").filter(Boolean)) {
    console.log(`::group::${name}`);
    await $`sudo podman inspect -f ${"{{json .State}}"} ${name}`.nothrow();
    await $`sudo podman logs --tail 80 ${name}`.nothrow();
    console.log("::endgroup::");
  }
  await $`sudo journalctl -u helm-cloud-agent --no-pager -n 80`.nothrow();
  process.exitCode = 1;
}
