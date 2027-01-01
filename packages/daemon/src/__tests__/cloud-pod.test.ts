import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { HUB_SETTING_KEY } from "@helm/protocol";
import { asRoot } from "../../../../deploy/cloud-pods/smoke-apart";
import { podEnv } from "../../../hub/src/cloud-agent/server";
import { createHubServer } from "../../../hub/src/server";
import { resolveConfig } from "../config";
import { setupToolsFromEnv } from "../hub/tool-config";
import { childEnv } from "../util/child-path";
import { podImage as stages, podImageEnv as imageEnv, startCloudHost } from "./cloud-host";
import { cleanupDirs, OWNER_TOKEN, startDaemon, until } from "./helpers";
import { makeMember } from "./hub-helper";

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

const image = stages.at(-1)!;
const env = {
  ...imageEnv,
  ...podEnv({
    userEmail: "ada@example.com", userName: "Ada", ownerToken: "hcp_owner_token", syncKey: "sync_key_1234", hubUrl: "http://127.0.0.1:9", hubApiKey: "hk_pod_key",
    providers: [{ type: "claude", slug: "team-claude" }, { type: "codex", slug: "team-codex" }], browserToken: "t".repeat(64),
  }),
};

test("helmd knows every setting a pod is given, and there is no way in without a token", () => {
  const src = join(ROOT, "packages/daemon/src");
  const code = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.includes("__tests__")).map((file) => readFileSync(join(src, file), "utf8")).join("\n") + read("deploy/cloud-pods/start.sh");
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

test("what an agent installs at home comes before the image's own, in Claude's shell and in Codex's login shell", () => {
  const atHome = [".local/bin", ".bun/bin", ".cargo/bin", "go/bin"].map((dir) => `${imageEnv.HOME}/${dir}`);
  expect(childEnv(imageEnv, "/usr/local/bin/claude", "linux").PATH!.split(":").slice(0, 5)).toEqual([...atHome, "/usr/local/sbin"]);
  // What Debian's /etc/profile sets, before it reads ours.
  const profile = image.match(/echo '(.+)' >\/etc\/profile\.d\/helm\.sh/)![1]!;
  const { stdout } = Bun.spawnSync(["/bin/sh", "-c", `${profile}; echo "$PATH"`], { env: { HOME: imageEnv.HOME!, PATH: "/usr/local/bin:/usr/bin:/bin" } });
  expect(stdout.toString().trim().split(":")).toEqual([...atHome, "/usr/local/bin", "/usr/bin", "/bin"]);
});

test("an agent in a pod is told what it has there, and to install what is missing; on another computer it isn't", async () => {
  const pod = await startDaemon({ env: { HELM_CLOUD_POD: imageEnv.HELM_CLOUD_POD } }), laptop = await startDaemon({ env: {} });
  cleanups.push(() => pod.stop(), () => laptop.stop());
  const [inPod, elsewhere] = [pod, laptop].map(({ daemon: { core, runtime, cli } }) => {
    (cli as unknown as { missing: unknown }).missing = { at: Date.now(), names: ["kubectl"] };
    const role = core.roles.list()[0]!;
    return runtime.systemPrompt(role, core.createThread({ roleId: role.id, title: "x" })).volatile;
  });
  expect(inPod).toContain("## This computer: a Cloud Pod");
  expect(inPod).toContain("sudo apt-get install");
  expect(inPod).toContain("Docker and Podman can't run in here");
  expect(inPod).toMatch(/run a database as yourself, with its files in your home folder/);
  expect(inPod).toContain("the shell: kubectl. Where the job needs one and no MCP server does the same, install it.");
  expect(elsewhere).not.toContain("Cloud Pod\n");
  expect(elsewhere).toContain("the shell: kubectl. Do not try them");
  const run = (t: typeof pod) => t.daemon.cli.run({ cli: "definitely-not-a-cli" });
  await expect(run(pod)).rejects.toThrow("Install it if the job needs it");
  await expect(run(laptop)).rejects.toThrow("tell the owner what is missing");
});

test("agents have sudo in a pod, and helmd none of what root may do", () => {
  const start = read("deploy/cloud-pods/start.sh");
  expect(image).toContain("helm ALL=(ALL:ALL) NOPASSWD: ALL");
  expect(image).toMatch(/^CMD \["\/usr\/local\/bin\/helm-pod-start"\]$/m);
  expect(start).toMatch(/^\/usr\/bin\/sudo \/usr\/local\/bin\/helm-packages start$/m);
  expect(start).toMatch(/^exec \/usr\/bin\/setpriv --inh-caps=-all --ambient-caps=-all \/usr\/local\/bin\/helmd$/m);
});

test("what the smoke test tries as root at the same moment are the scripts it names, whatever quotes they have", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const root = asRoot(async (script) => {
    const proc = Bun.spawn(["sh", "-c", script], { env: { PATH: `${dir}:${process.env.PATH}` }, stdout: "pipe" });
    return (await new Response(proc.stdout).text()).trim();
  });
  const names = Array.from({ length: 12 }, (_, i) => `it's "${i}" $HOME`);
  expect(await Promise.all(names.map((name) => root(`sleep 0.1; printf '%s' '${name.replace("'", `'"'"'`)}'`)))).toEqual(names);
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
    ["setup-host.sh", /^build .*Dockerfile\.pod.*/gm, '--build-arg "HELM_BUILD_VERSION=$VERSION"'],
    ["Dockerfile.pod", /podman build .*Dockerfile\.pod/g, "--build-arg HELM_BUILD_VERSION="],
    ["provision-aws.sh", /git archive .*setup-host\.sh.*/g, "--version"],
    ["README.md", /git archive .*setup-host\.sh.*/g, "--version $(git describe --tags)"],
    ["smoke.ts", /sudo .*setup-host\.sh.*/g, "--version ${VERSION}"],
  ] as const) {
    const commands = read(`deploy/cloud-pods/${file}`).match(command) ?? [];
    expect([file, commands.length > 0, commands.filter((line) => !line.includes(version))]).toEqual([file, true, []]);
  }
});

test("a machine that is set up again without a version keeps the one it has", () => {
  const dir = tempDir(), settings = join(dir, "helm-cloud.env"), setup = read("deploy/cloud-pods/setup-host.sh");
  writeFileSync(settings, 'HELM_CLOUD_VERSION="v0.2.18"\n');
  const lines = [/^saved\(\).*$/m, /^VERSION="\$\{VERSION:-.*$/m].map((line) => setup.match(line)![0]);
  const versionOf = (given: string) => Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `SETTINGS=${settings}; VERSION="${given}"; ${lines.join("\n")}\necho "$VERSION"`], { cwd: dir }).stdout.toString().trim();
  expect([versionOf(""), versionOf("v0.3.0")]).toEqual(["v0.2.18", "v0.3.0"]);
  // Only what was built and started is in use.
  expect(setup.indexOf('save HELM_CLOUD_VERSION "$VERSION"')).toBeGreaterThan(setup.indexOf("systemctl restart helm-cloud-agent.service"));
});

/** helm-packages in a folder of its own, with an apt that only keeps a list. */
function packages() {
  const dir = tempDir(), bin = join(dir, "bin"), store = join(dir, "data"), system = join(dir, "system");
  for (const folder of [bin, store, system]) mkdirSync(folder);
  const script = join(bin, "helm-packages");
  writeFileSync(script, read("deploy/cloud-pods/helm-packages").replace("STORE=/data/apt", `STORE=${store}`)
    .replace("IMAGE=/usr/local/share/helm/packages", `IMAGE=${dir}/image`).replace("DONE=/var/lib/helm-packages-restored", `DONE=${system}/done`));
  const tools = {
    // `hold` keeps it waiting, like a large package does.
    "apt-get": `echo "apt-get $*" >> ${dir}/calls
[ "$1" = install ] || exit 0; shift
for package; do case "$package" in -*|Dpkg*) ;; *) while [ -e ${dir}/hold ]; do sleep 0.02; done; [ "$package" != gone ] || exit 100; echo "$package" >> ${system}/installed; esac; done
helm-packages save`,
    "apt-mark": `cat ${dir}/image; touch ${system}/installed; cat ${system}/installed`,
    dpkg: `echo "dpkg $*" >> ${dir}/calls`,
    tar: `while [ $# -gt 1 ] && [ "$1" != -cf ]; do shift; done; [ "$1" != -cf ] || touch "$2"`,
    // macOS has none.
    flock: `exec perl -MFcntl=:flock -e 'open(my $f, ">&=", $ARGV[0]) or die $!; flock($f, LOCK_EX) or die $!' "$1"`,
  };
  for (const [name, body] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  for (const name of readdirSync(bin)) chmodSync(join(bin, name), 0o755);
  writeFileSync(join(dir, "image"), "bash\ncurl\n");
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const run = async (...command: string[]) => {
    const proc = Bun.spawn(command, { env, stderr: "pipe" });
    expect([await new Response(proc.stderr).text(), await proc.exited]).toEqual(["", 0]);
  };
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  return {
    run, hold: join(dir, "hold"), calls: () => lines(join(dir, "calls")), kept: () => lines(join(store, "packages")), missing: () => lines(join(store, "missing")),
    installed: () => lines(join(system, "installed")).sort(), done: () => existsSync(join(system, "done")),
    newContainer: () => { rmSync(system, { recursive: true }); mkdirSync(system); },
  };
}

test("what was installed with apt is not forgotten, whatever happens while it is put back", async () => {
  const p = packages();
  const start = () => p.run("helm-packages", "start");
  await start();
  await until(p.done);
  await p.run("apt-get", "install", "jq", "tree", "gone-later");
  expect(p.kept()).toEqual(["gone-later", "jq", "tree"]);

  // Somebody installs another one meanwhile, and the container ends before the old ones are back.
  p.newContainer();
  writeFileSync(p.hold, "");
  await start();
  await until(() => p.calls().some((call) => call.includes("--no-download")));
  await Bun.write(join(p.hold, "../system/installed"), "bc\n");
  await p.run("helm-packages", "save");
  expect(p.kept()).toEqual(["bc", "gone-later", "jq", "tree"]);
  rmSync(p.hold);
  await until(p.done);
  await until(() => p.installed().length > 3);
  expect(p.kept()).toEqual(["bc", "gone-later", "jq", "tree"]);
  // A package that a restart cut off is finished first: until then apt installs nothing.
  const calls = p.calls();
  const last = calls.findLastIndex((call) => call.startsWith("dpkg"));
  expect(calls[last]).toContain("--configure -a");
  expect(calls[last + 1]).toContain("--no-download");

  // What is removed when all are back stays away.
  await Bun.write(join(p.hold, "../system/installed"), "bc\njq\n");
  await p.run("helm-packages", "save");
  expect(p.kept()).toEqual(["bc", "jq"]);
});

test("a host has the firewall before any pod, and it knows the pods' networks", async () => {
  const setup = read("deploy/cloud-pods/setup-host.sh");
  const [rules, start] = ["nft -f /etc/helm-pods.nft\n", "systemctl restart helm-cloud-agent.service"].map((command) => setup.indexOf(command));
  expect(rules).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(rules!);
  // After a start of the machine only the agent starts pods, and not without the rules or the disks.
  expect(setup).toMatch(/^systemctl disable .*podman-restart\.service/m);
  expect(setup).toMatch(/^Requires=helm-pods-firewall\.service$/m);
  expect(setup).toMatch(/^RequiresMountsFor=\$ROOT \$WORKSPACES$/m);
  const c = await cloud();
  await c.asOwner("POST", "/api/cloud/pod/ensure", {});
  const create = c.podman.calls.find(([what, how]) => what === "network" && how === "create")!;
  const [, prefix] = setup.match(/^PODS=(\d+\.\d+\.)0\.0\/16 /m)!;
  expect(create[create.indexOf("--subnet") + 1]).toStartWith(prefix!);
});

test("nothing but the pods' own table is needed to keep them from each other, and ufw lets them out", () => {
  const setup = read("deploy/cloud-pods/setup-host.sh");
  // Podman's rules against it are gone after `iptables -F`. smoke-apart.ts tries that.
  expect(setup.match(/^ *ip saddr \$PODS ip daddr \$PODS .*$/gm)?.map((rule) => rule.trim())).toEqual(["ip saddr $PODS ip daddr $PODS fib daddr . iif oif exists accept"]);
  const ufw = setup.indexOf("ufw route allow from");
  expect(ufw).toBeGreaterThan(0);
  expect(setup.indexOf("\nbuild deploy/")).toBeGreaterThan(ufw); // Building needs the internet too.
});

test("a machine on AWS from before is no machine for these pods, and one that was stopped starts again", async () => {
  const bin = tempDir(), home = tempDir(), log = join(home, "calls"), account = join(home, "account");
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh/id_ed25519.pub"), "ssh-ed25519 AAAA test");
  writeFileSync(join(bin, "curl"), "#!/bin/sh\necho 192.0.2.1\n");
  // `account` has a line for each machine: name, id, state and the volume at /dev/sdf.
  writeFileSync(join(bin, "aws"), `#!/bin/bash
echo "$*" >> ${log}
find() { while read -r name id state volume; do if [[ " $* " == *"$name"* || " $* " == *"$id"* ]]; then echo "\${!FIELD}"; return; fi; done < ${account}; echo None; }
case "$*" in
  *"describe-instances"*Values=pending*) [[ "$*" =~ tag:Name,Values=([^\ ]+) ]]; while read -r name id _; do [[ $name == "\${BASH_REMATCH[1]}" ]] && echo "$id" && exit; done < ${account}; echo None ;;
  *"describe-instances"*State.Name*) FIELD=state find "$@" ;;
  *"describe-instances"*VolumeId*) FIELD=volume find "$@" ;;
  *"describe-instances"*) echo an-answer ;;
  *"run-instances"*) echo "helm-pods-us-east-1 i-new running vol-0new" >> ${account}; echo i-new ;;
  *) echo an-answer ;;
esac
`);
  for (const tool of ["aws", "curl"]) chmodSync(join(bin, tool), 0o755);
  const provision = async (machines: string) => {
    writeFileSync(account, machines);
    writeFileSync(log, "");
    const script = Bun.spawn(["bash", join(ROOT, "deploy/cloud-pods/provision-aws.sh"), "--region", "us-east-1", "--no-efs"], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(script.stdout).text(), new Response(script.stderr).text(), script.exited]);
    return { out, err, code, calls: readFileSync(log, "utf8") };
  };
  const old = "helm-cloud-host-us-east-1 i-old stopped None\n";

  const first = await provision(old);
  expect([first.err, first.code]).toEqual(["", 0]);
  expect(first.calls).toContain("run-instances");
  expect(first.calls).not.toContain("i-old");
  expect(first.out).toContain("--disk /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0new");

  const again = await provision(`${old}helm-pods-us-east-1 i-ours stopped vol-0ours\n`);
  expect(again.calls).not.toContain("run-instances");
  expect(again.calls).toContain("start-instances --region us-east-1 --instance-ids i-ours");
  expect(again.out).toContain("nvme-Amazon_Elastic_Block_Store_vol0ours");

  const other = await provision("helm-pods-us-east-1 i-other running None\n");
  expect(other.code).toBe(1);
  expect(other.err).toContain("i-other is called helm-pods-us-east-1 and has no disk for the pods");
  expect(other.out).not.toContain("setup-host.sh");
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
  core.settings.set(HUB_SETTING_KEY, { url: "https://hub.example.com", enabled: false, syncIntervalSec: 45 });
  await hubClient.configure({ proxyDictation: true });
  expect(shared()).toMatchObject({ url: "https://hub.example.com", enabled: false, syncIntervalSec: 45, proxyDictation: true });
  expect(hubClient.getActiveConnection()).toEqual({ url: "http://127.0.0.1:9", apiKey: "hk_first" });
});

/** A Hub, a Cloud Pod Agent and a laptop. */
async function cloud() {
  const root = tempDir();
  const { podman, agent, host, pod } = startCloudHost(root, cleanups);
  const hub = createHubServer({ dataDir: join(root, "hub"), env: {}, log: () => {} });
  const hubUrl = `http://127.0.0.1:${hub.listen(0).port}`;
  cleanups.push(() => hub.close());

  const call = async (key: string, method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${hubUrl}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  await call(hub.adminKey, "POST", "/api/admin/cloud/hosts", host);
  const userKey = await makeMember(hub, { email: "ada@example.com", name: "Ada" });
  const userDir = hub.store.getUserByEmail("ada@example.com")!.id;
  const laptopFolder = join(root, "laptop");
  const home = tempDir();
  const laptop = await startDaemon({ env: { HOME: home, HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: userKey, HELM_CLOUD_WORKSPACE_DIR: laptopFolder } });
  cleanups.push(() => laptop.stop());
  return {
    root, podman, agent, laptop, laptopFolder, hubUrl, userKey,
    workspace: join(root, "efs", userDir, "workspace"),
    asOwner: (method: string, path: string, body?: unknown) => call(userKey, method, path, body),
    /** Through the Hub and the agent, as an app does it. */
    syncPod: async () => {
      const { ok, result, error } = await call(userKey, "POST", "/pods/me/api/rpc", { id: "sync", method: "hub.files.syncNow", params: {} });
      if (!ok) throw new Error(error.message);
      return result.files as { uploaded: number; downloaded: number; deleted: number; conflicts: number };
    },
    podStatus: () => pod()!.daemon.hubSync.getStatus(),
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
  c.podman.images["helm-cloud-pod:latest"] = "sha256:two";
  await c.agent.reconcile();
  expect(c.podman.did("run").filter((name) => !name.endsWith("-browser"))).toHaveLength(2);
  await syncLaptop();
  expect(await c.syncPod()).toEqual({ uploaded: 1, downloaded: 1, deleted: 1, conflicts: 0 });
  expect([existsSync(inPod("plan.md")), readFileSync(inPod("report.md"), "utf8")]).toEqual([false, "edited"]);
  expect(await syncLaptop()).toEqual({ ...nothing, downloaded: 1 });

  // The network disk isn't mounted: the agent makes an empty folder in its place, which says nothing about the owner's files.
  c.podman.images["helm-cloud-pod:latest"] = "sha256:three";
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
