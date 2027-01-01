import { writeFileSync } from "node:fs";
import { sha256Hex } from "../auth";

/** Runs `docker <args>`. */
export type DockerCommand = (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export const runDocker: DockerCommand = async (args) => {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
};

export interface ContainerSpec {
  name: string;
  image: string;
  /** `docker run` options, besides the name and the environment. */
  options: string[];
  env: Record<string, string>;
  /** Where the environment is written for Docker to read, so that no secret is in an argument. */
  envFile: string;
  /** Runs right before a new container does, when no old one is using its folders any more. */
  prepare?: () => Promise<void>;
}

/** On every container: what it was made from. A container whose label differs from its spec is replaced. */
const LABEL = "helm.spec";

/** Containers kept as their specs say: a new image, option or environment makes a new container. */
export class Containers {
  constructor(private readonly docker: DockerCommand, private readonly log: (msg: string) => void) {}

  private async must(args: string[]): Promise<string> {
    const res = await this.docker(args);
    if (!res.ok) throw new Error(`docker ${args[0]} failed: ${res.stderr || res.stdout}`);
    return res.stdout;
  }

  /** The image counts by its id, so that a rebuilt `:latest` is another one. Undefined when the image isn't here. */
  private async fingerprint(spec: ContainerSpec): Promise<string | undefined> {
    const image = await this.docker(["image", "inspect", "-f", "{{.Id}}", spec.image]);
    return image.ok ? sha256Hex(JSON.stringify([image.stdout, spec.options, spec.env])) : undefined;
  }

  private async state(name: string): Promise<{ running: boolean; fingerprint: string } | undefined> {
    const res = await this.docker(["inspect", "-f", `{{.State.Running}} {{index .Config.Labels "${LABEL}"}}`, name]);
    if (!res.ok) return undefined;
    const [running, fingerprint = ""] = res.stdout.split(" ");
    return { running: running === "true", fingerprint };
  }

  async status(name: string): Promise<"running" | "stopped" | "missing"> {
    const state = await this.state(name);
    return !state ? "missing" : state.running ? "running" : "stopped";
  }

  /** Has the container run as `spec` says. One that runs as an older spec is replaced only if `mayReplace` agrees. True when it was started. */
  async ensure(spec: ContainerSpec, mayReplace: () => Promise<boolean>): Promise<boolean> {
    const fingerprint = await this.fingerprint(spec);
    const state = await this.state(spec.name);
    // One whose image is gone still works, and there is nothing to replace it with.
    if (state && (!fingerprint || state.fingerprint === fingerprint)) {
      if (state.running) return false;
      if ((await this.docker(["start", spec.name])).ok) return true;
    }
    if (!fingerprint) throw new Error(`the image ${spec.image} is not on this host`);
    if (state?.running && !(await mayReplace())) return false;
    if (state) await this.retire(spec.name, state.fingerprint);
    await spec.prepare?.();
    writeFileSync(spec.envFile, Object.entries(spec.env).map(([name, value]) => `${name}=${value.replace(/[\r\n]+/g, " ")}\n`).join(""), { mode: 0o600 });
    await this.must([
      "run", "-d", "--pull", "never", "--name", spec.name, "--label", `${LABEL}=${fingerprint}`, ...spec.options, "--env-file", spec.envFile,
      spec.image,
    ]);
    return true;
  }

  /**
   * Stops a container and removes it. One without our label is from before the pod's files were all kept outside it, so
   * it has some that are nowhere else: it stays, stopped, under another name.
   */
  private async retire(name: string, fingerprint: string): Promise<void> {
    await this.must(["stop", name]);
    if (fingerprint) return void (await this.must(["rm", name]));
    await this.must(["rename", name, `${name}-old`]);
    this.log(`kept the old container of ${name} as ${name}-old, because it may have files that are nowhere else (see deploy/cloud-pods/README.md)`);
  }

  /** Downloads the image unless it is here. */
  async pull(image: string): Promise<void> {
    if (!(await this.docker(["image", "inspect", image])).ok) await this.must(["pull", "-q", image]);
  }

  /**
   * Removes the images of pods and agents (Dockerfile.pod, Dockerfile.agent) whose name a newer build has taken: each is about 2 GB, and
   * only Docker's newer image store drops them itself. Docker refuses it for one that a container still uses, also a stopped one, so that is for
   * another time.
   */
  async removeOldImages(): Promise<void> {
    const old = await this.must(["image", "ls", "--quiet", "--no-trunc", "--filter", "dangling=true", "--filter", "label=helm.image"]);
    for (const id of new Set(old.split("\n").filter(Boolean))) {
      if ((await this.docker(["image", "rm", id])).ok) this.log(`removed the old image ${id}`);
    }
  }

  async restart(name: string): Promise<void> {
    await this.must(["restart", name]);
  }

  async stop(name: string): Promise<void> {
    if ((await this.status(name)) === "running") await this.must(["stop", name]);
  }

  async remove(name: string): Promise<void> {
    const state = await this.state(name);
    if (state) await this.retire(name, state.fingerprint);
  }

  /** Removes a container and the old one kept beside it, with the files in them. */
  async discard(name: string): Promise<void> {
    for (const each of [name, `${name}-old`]) if (await this.state(each)) await this.must(["rm", "-f", each]);
  }

  /** Without IPv6, because the machine's rules for pods (setup-host.sh) are about IPv4 addresses. */
  async ensureNetwork(name: string, subnet: string): Promise<void> {
    if (!(await this.docker(["network", "inspect", name])).ok) await this.must(["network", "create", "--driver", "bridge", "--ipv6=false", "--subnet", subnet, name]);
  }

  async removeNetwork(name: string): Promise<void> {
    if ((await this.docker(["network", "inspect", name])).ok) await this.must(["network", "rm", name]);
  }
}
