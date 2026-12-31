import { readFileSync } from "node:fs";
import type { DockerCommand } from "../cloud-agent/containers";

/** Keeps containers and networks the way Docker would, and what each was run with. */
export class FakeDocker {
  readonly calls: string[][] = [];
  readonly networks = new Set<string>();
  readonly containers = new Map<string, { running: boolean; label: string; args: string[]; env: string }>();
  images: Record<string, string> = { "helm-cloud-pod:latest": "sha256:one" };
  /** Containers that can't be run, such as when their image can't be pulled. */
  broken = "";

  readonly run: DockerCommand = async (args) => {
    this.calls.push(args);
    const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
    const no = (stderr: string) => ({ ok: false, stdout: "", stderr });
    const name = args.at(-1)!;
    const container = this.containers.get(name);
    switch (args[0]) {
      case "image":
        return this.images[name] ? ok(this.images[name]) : no("No such image");
      case "network":
        if (args[1] === "inspect") return this.networks.has(name) ? ok() : no("not found");
        if (args[1] === "create") this.networks.add(name);
        else this.networks.delete(name);
        return ok();
      case "inspect":
        return container ? ok(`${container.running} ${container.label}`) : no("No such object");
      case "run": {
        const value = (flag: string) => args[args.indexOf(flag) + 1]!;
        if (this.broken && value("--name").endsWith(this.broken)) return no("pull failed");
        this.containers.set(value("--name"), { running: true, label: value("--label").split("=")[1]!, args, env: readFileSync(value("--env-file"), "utf8") });
        return ok();
      }
      case "start":
      case "restart":
      case "stop":
        if (!container) return no("No such container");
        container.running = args[0] !== "stop";
        return ok();
      case "rm":
        return this.containers.delete(name) ? ok() : no("No such container");
    }
    return no(`unexpected: docker ${args.join(" ")}`);
  };

  did(command: string): string[] {
    return this.calls.filter(([first]) => first === command).map((args) => (command === "run" ? args[args.indexOf("--name") + 1]! : args.at(-1)!));
  }
}
