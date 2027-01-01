import { readFileSync } from "node:fs";
import { BROWSER_IMAGE } from "../cloud-agent/server";
import type { PodmanCommand } from "../cloud-agent/containers";

/** Keeps containers and networks the way Podman would, and what each was run with. */
export class FakePodman {
  readonly calls: string[][] = [];
  readonly networks = new Set<string>();
  readonly containers = new Map<string, { running: boolean; label: string; args: string[]; env: string }>();
  images: Record<string, string> = { "helm-cloud-pod:latest": "sha256:one", [BROWSER_IMAGE]: "sha256:blood" };
  /** Images that lost their name to a newer one, and the containers that were made from them. */
  oldImages: Record<string, string[]> = {};
  /** Containers that can't be run. */
  broken = "";
  /** Containers that can't be started again. */
  stuck = "";
  /** Containers that Podman ends, and then can't clear up after. */
  untidy = "";
  private readonly leftOvers = new Set<string>();
  /** Containers whose start was cut off in the middle: Podman says that they run, and they have no address. */
  readonly cutOff = new Set<string>();
  /** Called before each command, which waits for it. */
  before?: (args: string[]) => Promise<void> | void;

  readonly run: PodmanCommand = async (args) => {
    this.calls.push(args);
    await this.before?.(args);
    const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
    const no = (stderr: string) => ({ ok: false, stdout: "", stderr });
    const name = args.at(-1)!;
    const container = this.containers.get(name);
    switch (args[0]) {
      case "image":
        if (args[1] === "ls") return ok(args.includes("dangling=true") ? Object.keys(this.oldImages).join("\n") : "every image");
        if (args[1] === "rm") {
          if (!this.oldImages[name] || this.oldImages[name].some((container) => this.containers.has(container))) return no("it is being used");
          delete this.oldImages[name];
          return ok();
        }
        return this.images[name] ? ok(this.images[name]) : no("No such image");
      case "pull":
        this.images[name] = "sha256:pulled";
        return ok();
      case "network":
        if (args[1] === "inspect") return this.networks.has(name) ? ok() : no("not found");
        if (args[1] === "create") this.networks.add(name);
        else this.networks.delete(name);
        return ok();
      case "inspect":
        return container ? ok(`${container.running} ${container.label} ${this.cutOff.has(name) ? "" : "10.231.0.2"}`) : no("No such object");
      case "run": {
        const value = (flag: string) => args[args.indexOf(flag) + 1]!;
        if (value("--pull") !== "never") return no("would download");
        if (this.broken && value("--name").endsWith(this.broken)) return no("run failed");
        // `--replace` would end it without letting its work finish.
        if (this.containers.has(value("--name"))) return no("the name is in use");
        if (this.leftOvers.delete(value("--name")) && !args.includes("--replace")) return no("the name is in use by an external entity");
        this.containers.set(value("--name"), { running: true, label: value("--label").split("=")[1]!, args, env: readFileSync(value("--env-file"), "utf8") });
        return ok();
      }
      case "start":
      case "stop":
        if (!container || (args[0] === "start" && this.stuck === name)) return no("cannot start it");
        container.running = args[0] !== "stop";
        return args[0] === "stop" && this.untidy === name ? no("unmounting container: no space left on device") : ok();
      case "rm":
        this.cutOff.delete(name);
        if (this.untidy === name) this.leftOvers.add(name);
        return !this.containers.delete(name) ? no("No such container") : this.untidy === name ? no("removing container: no space left on device") : ok();
    }
    return no(`unexpected: podman ${args.join(" ")}`);
  };

  did(command: string): string[] {
    return this.calls.filter(([first]) => first === command).map((args) => (command === "run" ? args[args.indexOf("--name") + 1]! : args.at(-1)!));
  }
}
