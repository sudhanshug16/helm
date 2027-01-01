import { writeFileSync } from "node:fs";
import { sha256Hex } from "../auth";

/** Runs `podman <args>`. */
export type PodmanCommand = (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export const runPodman: PodmanCommand = async (args) => {
  // With INVOCATION_ID, which systemd gives the agent, Podman leaves what watches a container in the agent's own service, to end with it.
  const { INVOCATION_ID: _, ...env } = process.env;
  const proc = Bun.spawn(["podman", ...args], { stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
};

export interface ContainerSpec {
  name: string;
  image: string;
  /** `podman run` options, besides the name and the environment. */
  options: string[];
  env: Record<string, string>;
  /** Where the environment is written for Podman to read, so that no secret is in an argument. */
  envFile: string;
  /** Runs right before the container starts, when no old one is using its folders any more. */
  prepare?: () => Promise<void>;
}

/** On every container: what it was made from. A container whose label differs from its spec is replaced. */
const LABEL = "helm.spec";

/** Containers kept as their specs say: a new image, option or environment makes a new container. */
export class Containers {
  constructor(private readonly podman: PodmanCommand, private readonly log: (msg: string) => void) {}

  private async must(args: string[]): Promise<string> {
    const res = await this.podman(args);
    if (!res.ok) throw new Error(`podman ${args[0]} failed: ${res.stderr || res.stdout}`);
    return res.stdout;
  }

  /** The image counts by its id, so that a rebuilt `:latest` is another one. Undefined when the image isn't here. */
  private async fingerprint(spec: ContainerSpec): Promise<string | undefined> {
    const image = await this.podman(["image", "inspect", "-f", "{{.Id}}", spec.image]);
    return image.ok ? sha256Hex(JSON.stringify([image.stdout, spec.options, spec.env])) : undefined;
  }

  /**
   * `cutOff`: it runs, and has no address. So it is when Podman was killed while it started it, for example with the agent. Podman goes on
   * saying that it is up, but nobody reaches it, and starting it again changes nothing.
   */
  private async state(name: string): Promise<{ running: boolean; cutOff: boolean; fingerprint: string } | undefined> {
    const res = await this.podman(["inspect", "-f", `{{.State.Running}} {{index .Config.Labels "${LABEL}"}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}`, name]);
    if (!res.ok) return undefined;
    const [state, fingerprint = "", address] = res.stdout.split(" ");
    return { running: state === "true", cutOff: state === "true" && !address, fingerprint };
  }

  async status(name: string): Promise<"running" | "stopped" | "missing"> {
    const state = await this.state(name);
    return !state ? "missing" : state.running ? "running" : "stopped";
  }

  /** Has the container run as `spec` says. One that runs as an older spec is replaced only if `mayReplace` agrees. */
  async ensure(spec: ContainerSpec, mayReplace: () => Promise<boolean>): Promise<void> {
    const fingerprint = await this.fingerprint(spec);
    const state = await this.state(spec.name);
    // One whose image is gone still works, and there is nothing to replace it with.
    if (state && !state.cutOff && (!fingerprint || state.fingerprint === fingerprint)) {
      if (state.running) return;
      await spec.prepare?.();
      if ((await this.podman(["start", spec.name])).ok) return;
    }
    if (!fingerprint) throw new Error(`the image ${spec.image} is not on this host`);
    if (state?.running && !state.cutOff && !(await mayReplace())) return;
    if (state) await this.remove(spec.name);
    await spec.prepare?.();
    writeFileSync(spec.envFile, Object.entries(spec.env).map(([name, value]) => `${name}=${value.replace(/[\r\n]+/g, " ")}\n`).join(""), { mode: 0o600 });
    await this.must([
      // `--replace` is for what is left of a container that Podman could not remove to the end. It shows that to nobody, and its name is taken.
      "run", "-d", "--replace", "--pull", "never", "--name", spec.name, "--label", `${LABEL}=${fingerprint}`, ...spec.options, "--env-file", spec.envFile,
      spec.image,
    ]);
  }

  /** Downloads the image unless it is here. */
  async pull(image: string): Promise<void> {
    if (!(await this.podman(["image", "inspect", image])).ok) await this.must(["pull", "-q", image]);
  }

  /**
   * Removes the images whose name a newer one has taken, of pods and of what they are built from: a pod's is about 2 GB. Podman's store on
   * the pods' disk has no others (setup-host.sh). It refuses it for one that a container still uses, also a stopped one, so that is for
   * another time.
   */
  async removeOldImages(): Promise<void> {
    const old = await this.must(["image", "ls", "--quiet", "--no-trunc", "--filter", "dangling=true"]);
    for (const id of new Set(old.split("\n").filter(Boolean))) {
      if ((await this.podman(["image", "rm", id])).ok) this.log(`removed the old image ${id}`);
    }
  }

  async stop(name: string): Promise<void> {
    if ((await this.status(name)) !== "running") return;
    const res = await this.podman(["stop", name]);
    // Podman also fails when it can't clear up after a container that it has ended.
    if (!res.ok && (await this.status(name)) === "running") throw new Error(`podman stop failed: ${res.stderr || res.stdout}`);
  }

  /** Stopped first, so that what runs in it can finish what it is writing. */
  async remove(name: string): Promise<void> {
    await this.stop(name);
    if (await this.state(name)) await this.must(["rm", name]);
  }

  /** Closed to the other pods' networks. Podman's own name server is on the machine, which pods don't reach. */
  async ensureNetwork(name: string, subnet: string): Promise<void> {
    if (!(await this.podman(["network", "inspect", name])).ok) await this.must(["network", "create", "--opt", "isolate=true", "--disable-dns", "--subnet", subnet, name]);
  }

  async removeNetwork(name: string): Promise<void> {
    if ((await this.podman(["network", "inspect", name])).ok) await this.must(["network", "rm", name]);
  }
}
