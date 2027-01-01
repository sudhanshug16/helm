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
  const startEnded = async (status: number) => {
    // Nothing but these is there to be run, or it would be this computer that is set up.
    const fakes = programs({ git: "", "cloud-init": `exit ${status}`, rm: "", tar: "", sudo: "", ssh: `shift; exec ${BASH} -c "$*"` });
    const { exitCode } = await run([BASH, "-c", command], fakes.dir);
    return { exitCode, ran: fakes.ran() };
  };
  const failed = await startEnded(1);
  expect(failed.exitCode).toBe(1);
  expect(failed.ran).not.toMatch(/^(rm|tar|sudo) /m);
  // 2 is for something that cloud-init could do without.
  for (const status of [0, 2]) {
    const { exitCode, ran } = await startEnded(status);
    expect(exitCode).toBe(0);
    expect(ran).toMatch(/^sudo \/opt\/helm\/deploy\/cloud-pods\/setup-host\.sh .* --disk \/dev\/disk\/by-id\/nvme-Amazon_Elastic_Block_Store_vol0abc --workspaces \/mnt\/helm-efs$/m);
  }
});

test("setup-host.sh reads its settings as systemd does, also those that somebody wrote without quotes", async () => {
  const dir = tempDir(), settings = join(dir, "helm-cloud.env");
  writeFileSync(settings, [
    `HELM_CLOUD_REGION=office`, `HELM_CLOUD_HUB="100.1.2.3:443"`, `HELM_CLOUD_HUB='100.1.2.4:443'`, `#HELM_CLOUD_HUB=1.1.1.1:1`,
    `HELM_CLOUD_POD_DNS=10.0.0.1 10.0.0.2  `, `HELM_CLOUD_WORKSPACES_ROOT=""`, `  HELM_CLOUD_VERSION=1.2.3`,
    "",
  ].join("\n"));
  const saved = readFileSync(join(SCRIPTS, "setup-host.sh"), "utf8").match(/^saved\(\) .*$/m)![0];
  const read = async (name: string) => (await run([BASH, "-c", `SETTINGS='${settings}'\n${saved}\nsaved ${name}`], process.env.PATH!)).stdout;
  expect(await Promise.all(["REGION", "HUB", "POD_DNS", "WORKSPACES_ROOT", "VERSION", "POD_DISK"].map((name) => read(`HELM_CLOUD_${name}`))))
    .toEqual(["office\n", "100.1.2.4:443\n", "10.0.0.1 10.0.0.2\n", "\n", "1.2.3\n", ""]);
});
