import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** What of deploy/cloud-pods' scripts can be tried without AWS and without a machine to change. smoke.ts runs setup-host.sh for real. */
const SCRIPTS = resolve(import.meta.dir, "../../../../deploy/cloud-pods");
const BASH = Bun.which("bash")!;

setDefaultTimeout(60_000); // Many small programs run, which takes a busy Mac seconds.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-machine-scripts-"));
  dirs.push(dir);
  return dir;
};

/** Programs that stand in for the real ones. Each notes that it ran. */
function programs(scripts: Record<string, string>) {
  const dir = tempDir(), notes = join(dir, "notes.txt");
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), `#!${BASH}\nprintf '%s\\n' "${name} $*" >> '${notes}'\n${script}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return { dir, ran: () => (existsSync(notes) ? readFileSync(notes, "utf8") : "") };
}

async function run(command: string[], path: string): Promise<{ stdout: string; exitCode: number }> {
  const proc = Bun.spawn(command, { env: { HOME: tempDir(), PATH: path }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout: stdout + stderr, exitCode };
}

/** An AWS account with nothing in it but a key and a network. */
async function provision(...options: string[]) {
  const aws = programs({
    curl: "echo 192.0.2.7",
    sleep: "",
    aws: `case "$*" in
      *describe-instance-types*) case "$*" in *" m7g."*|*" g5g."*) echo arm64 ;; *) printf 'i386\\tx86_64\\n' ;; esac ;;
      *associate-address*) touch "$0.eip" ;;
      *PublicIpAddress*) [ -e "$0.eip" ] && echo 198.51.100.9 || echo 203.0.113.5 ;;
      *BlockDeviceMappings*) echo vol-0abc ;;
      *run-instances*) echo i-0new ;;
      *create-file-system*) echo fs-0abc ;;
      *State*) echo available ;;
      *describe-instances*|*describe-file-systems*|*describe-mount-targets*) echo None ;;
      *) echo some-id ;;
    esac`,
  });
  const { stdout, exitCode } = await run([BASH, join(SCRIPTS, "provision-aws.sh"), "--region", "us-east-1", ...options], `${aws.dir}:${process.env.PATH}`);
  expect({ stdout, exitCode }).toMatchObject({ exitCode: 0 });
  return { said: stdout, ran: aws.ran() };
}

test("a machine on AWS gets the system for its processor, whichever family it is of", async () => {
  const images = await Promise.all(["m7g.4xlarge", "g5g.xlarge", "m7a.4xlarge", "r7i.2xlarge"].map(async (type) =>
    (await provision("--instance-type", type)).ran.match(/24\.04\/stable\/current\/(\w+)\//)![1]));
  expect(images).toEqual(["arm64", "arm64", "amd64", "amd64"]);
});

test("a machine on AWS can have an elastic address, and is reached there", async () => {
  const { said, ran } = await provision("--eip", "eipalloc-0abc");
  expect(ran).toContain("associate-address --region us-east-1 --allocation-id eipalloc-0abc --instance-id i-0new");
  expect(said).toContain("ssh ubuntu@198.51.100.9 ");
  const without = await provision();
  expect(without.ran).not.toContain("associate-address");
  expect(without.said).toContain("ssh ubuntu@203.0.113.5 ");
});

test("the command that sets the machine up stops when its first start went wrong, and only then", async () => {
  const command = (await provision()).said.match(/git archive HEAD \| ssh .*/)![0];
  const startEnded = async (status: number, output = "") => {
    // Nothing but these is there to be run, or it would be this computer that is set up.
    const fakes = programs({ git: "", "cloud-init": `${output ? `printf '%s\\n' ${JSON.stringify(output)}\n` : ""}exit ${status}`, rm: "", tar: "", sudo: "", ssh: `shift; exec ${BASH} -c "$*"` });
    const { exitCode } = await run([BASH, "-c", command], fakes.dir);
    return { exitCode, ran: fakes.ran() };
  };
  const failed = await startEnded(1, "status: error");
  expect(failed.exitCode).toBe(1);
  expect(failed.ran).not.toMatch(/^(rm|tar|sudo) /m);
  // Exit 2 with scripts-user means our own user-data (e.g. mounting EFS) failed, so setup must stop.
  const userDataFailed = await startEnded(2, "status: degraded done\nrecoverable_errors:\nERROR:\n  - ('scripts-user', ProcessExecutionError())");
  expect(userDataFailed.exitCode).toBe(1);
  expect(userDataFailed.ran).not.toMatch(/^(rm|tar|sudo) /m);
  // 0, or 2 from an unrelated warning, proceeds.
  for (const [status, out] of [[0, "status: done"], [2, "status: degraded done\nrecoverable_errors:\n  - ('cc_landscape', warning)"]] as const) {
    const { exitCode, ran } = await startEnded(status, out);
    expect(exitCode).toBe(0);
    expect(ran).toMatch(/^sudo \/opt\/helm\/deploy\/cloud-pods\/setup-host\.sh .* --disk \/dev\/disk\/by-id\/nvme-Amazon_Elastic_Block_Store_vol0abc --workspaces \/mnt\/helm-efs$/m);
  }
});

function extractBashFn(script: string, name: string): string {
  const match = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m").exec(script);
  if (!match) throw new Error(`missing function ${name}`);
  return match[0];
}

test("setup-host.sh reads and saves settings as systemd does, including quotes, spaces and hand-written unquoted lines", async () => {
  const script = readFileSync(join(SCRIPTS, "setup-host.sh"), "utf8");
  const savedFn = extractBashFn(script, "saved");
  const saveFn = extractBashFn(script, "save");
  const dir = tempDir(), settings = join(dir, "helm-cloud.env");
  writeFileSync(settings, [
    `HELM_CLOUD_REGION=office`, `HELM_CLOUD_HUB="100.1.2.3:443"`, `HELM_CLOUD_HUB='100.1.2.4:443'`, `#HELM_CLOUD_HUB=1.1.1.1:1`, `;HELM_CLOUD_HUB=2.2.2.2:2`,
    `HELM_CLOUD_POD_DNS=10.0.0.1 10.0.0.2  `, `HELM_CLOUD_WORKSPACES_ROOT=""`, `  HELM_CLOUD_VERSION = 1.2.3\r`,
    `WITH_SINGLE="a'b"`, `WITH_DOUBLE='a"b'`, `WITH_ESCAPED="a\\"b\\\\c"`, `WITH_TRAILING_SPACE="10.0.0.1 "`, `MISMATCH="bar'`,
    `UNQUOTED_QUOTE=a'b`, `HAND_NO_NEWLINE=8g`,
  ].join("\n")); // Intentionally no trailing newline.
  const read = async (name: string) => (await run([BASH, "-c", `SETTINGS='${settings}'\n${savedFn}\nsaved ${name}`], process.env.PATH!)).stdout;
  expect(await Promise.all([
    "HELM_CLOUD_REGION", "HELM_CLOUD_HUB", "HELM_CLOUD_POD_DNS", "HELM_CLOUD_WORKSPACES_ROOT", "HELM_CLOUD_VERSION", "HELM_CLOUD_POD_DISK",
    "WITH_SINGLE", "WITH_DOUBLE", "WITH_ESCAPED", "WITH_TRAILING_SPACE", "MISMATCH", "UNQUOTED_QUOTE", "HAND_NO_NEWLINE",
  ].map(read))).toEqual([
    "office\n", "100.1.2.4:443\n", "10.0.0.1 10.0.0.2\n", "\n", "1.2.3\n", "",
    "a'b\n", 'a"b\n', 'a"b\\c\n', "10.0.0.1 \n", "\"bar'\n", "a'b\n", "8g\n",
  ]);

  // Saving updates only the target key, preserves hand-written unquoted lines (even without a trailing newline), and round-trips quotes/backslashes.
  const res = await run([BASH, "-c", `SETTINGS='${settings}'\n${savedFn}\n${saveFn}\nsave HELM_CLOUD_REGION eu-west-1\nsave WITH_ESCAPED 'x"y\\z'\n`], process.env.PATH!);
  expect(res.exitCode).toBe(0);
  expect(await read("HELM_CLOUD_REGION")).toBe("eu-west-1\n");
  expect(await read("WITH_ESCAPED")).toBe('x"y\\z\n');
  expect(await read("HAND_NO_NEWLINE")).toBe("8g\n");
  expect(readFileSync(settings, "utf8")).toContain("\nHAND_NO_NEWLINE=8g\n");
});

test("setup-host.sh refuses --workspaces on the system disk, unmounted fstab mounts, path traversals, and trailing-slash collisions", async () => {
  const script = readFileSync(join(SCRIPTS, "setup-host.sh"), "utf8");
  const checkFn = extractBashFn(script, "check_workspaces");
  const validateLine = script.match(/^WORKSPACES=.*\n\[\[ \$WORKSPACES =~ .*$/m)![0];
  const tryWorkspace = async (ws: string, opts: { fstab?: string[]; mounted?: string[]; target?: Record<string, string> } = {}) => {
    const fstab = (opts.fstab ?? []).join(" ");
    const mounted = (opts.mounted ?? []).join(" ");
    const targetCases = Object.entries(opts.target ?? {}).map(([k, v]) => `    ${JSON.stringify(k)}) echo ${JSON.stringify(v)} ;;`).join("\n");
    const fakes = programs({
      findmnt: `if [[ $1 == --fstab ]]; then
  for p in ${fstab}; do [[ $p == "$2" ]] && exit 0; done; exit 1
fi
case "$4" in
${targetCases}
  *) echo / ;;
esac`,
      mountpoint: `for p in ${mounted}; do [[ $p == "$2" ]] && exit 0; done; exit 1`,
    });
    const probe = `set -euo pipefail
ROOT=/srv/helm
WORKSPACES=${JSON.stringify(ws)}
fail() { echo "ERROR: $*" >&2; exit 1; }
${validateLine}
${checkFn}
check_workspaces
echo OK:$WORKSPACES`;
    return run([BASH, "-c", probe], `${fakes.dir}:${process.env.PATH}`);
  };

  // Path traversal bypassing $ROOT/* check, and trailing slashes colliding with $ROOT or $ROOT/pods.
  expect((await tryWorkspace("/srv/helm/../mnt/helm-efs")).exitCode).toBe(1);
  expect((await tryWorkspace("/srv/helm/")).exitCode).toBe(1);
  expect((await tryWorkspace("/srv/helm/pods/")).exitCode).toBe(1);
  // Unmounted EFS (not in fstab, on /).
  expect(await tryWorkspace("/mnt/helm-efs")).toMatchObject({ exitCode: 1, stdout: expect.stringContaining("on the system's disk") });
  // Subdirectory of an unmounted fstab mount, even if /mnt is its own partition.
  expect(await tryWorkspace("/mnt/helm-efs/sub", { fstab: ["/mnt/helm-efs"], target: { "/mnt": "/mnt" } }))
    .toMatchObject({ exitCode: 1, stdout: expect.stringContaining("/mnt/helm-efs is not mounted") });
  // Mounted EFS succeeds (including trailing slash normalized).
  const dir = tempDir();
  expect(await tryWorkspace(`${dir}/`, { fstab: [dir], mounted: [dir], target: { [dir]: dir } }))
    .toMatchObject({ exitCode: 0, stdout: `OK:${dir}\n` });
  // Default /srv/helm/workspaces succeeds even if /srv/helm is in fstab and not mounted yet (setup-host.sh mounts $ROOT itself).
  expect(await tryWorkspace("/srv/helm/workspaces", { fstab: ["/srv/helm"] }))
    .toMatchObject({ exitCode: 0, stdout: "OK:/srv/helm/workspaces\n" });
});
