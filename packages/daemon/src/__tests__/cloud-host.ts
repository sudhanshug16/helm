import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakePodman } from "../../../hub/src/__tests__/fake-podman";
import { createCloudAgentServer } from "../../../hub/src/cloud-agent/server";
import { startDaemon, type TestDaemon } from "./helpers";

/** The pod's image, as its Dockerfile makes it, and the environment in it. */
export const podImage = readFileSync(resolve(import.meta.dir, "../../../../deploy/cloud-pods/Dockerfile.pod"), "utf8").replace(/^#.*$/gm, "").replace(/\\\n/g, " ").split(/^FROM /m);
export const podImageEnv = Object.fromEntries([...podImage.at(-1)!.match(/^ENV (.+)$/m)![1]!.matchAll(/(\w+)=(\S+)/g)].map(([, name, value]) => [name!, value!]));

/**
 * A Cloud Pod Agent for one person. Only Podman is not real: the pod's container is a helmd here, with the image's and the agent's
 * environment, on the folders the agent mounts.
 */
export function startCloudHost(root: string, cleanups: (() => Promise<void>)[]) {
  const podman = new FakePodman();
  let pod: TestDaemon | undefined;
  cleanups.push(async () => pod?.stop());
  const start = async (args: string[], envFile: string) => {
    const mounts = args.flatMap((arg, i) => (args[i - 1] === "-v" ? [arg.split(":") as [string, string]] : []));
    const onHost = (value: string) => mounts.reduce((path, [host, inside]) => (path === inside || path.startsWith(`${inside}/`) ? host + path.slice(inside.length) : path), value);
    const given = envFile.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]);
    const env: Record<string, string> = Object.fromEntries([...Object.entries(podImageEnv), ...given].map(([name, value]) => [name, onHost(value!)]));
    const dataDir = env.HELM_DATA_DIR!;
    const port = Number(/^127\.0\.0\.1:(\d+):4242$/.exec(args[args.indexOf("-p") + 1]!)![1]);
    pod = await startDaemon({ env, config: { port, dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: env.HELM_TOKEN, meshToken: env.HELM_MESH_TOKEN, podName: env.HELM_POD_NAME } });
  };
  // The pod listens where the agent looks for it. Pick outside OS ephemeral ranges (32768-65535)
  // so parallel test workers binding port 0 do not collide with the 9-port block.
  let basePort = 0;
  for (let attempt = 0; attempt < 64 && !basePort; attempt++) {
    const candidate = 18_000 + Math.floor(Math.random() * 12_900);
    try {
      const probe = Bun.serve({ port: candidate, hostname: "127.0.0.1", fetch: () => new Response() });
      basePort = probe.port!;
      probe.stop(true);
    } catch {
      // Try another port.
    }
  }
  if (!basePort) {
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    basePort = free.port!;
    void free.stop(true);
  }
  const agentToken = "hca_test_secret_token_123456";
  const agent = createCloudAgentServer({
    region: "us-east-1", agentToken, stateDir: join(root, "state"), podsRootDir: join(root, "ebs"), workspacesRootDir: join(root, "efs"), log: () => {}, basePort, maxPods: 9,
    diskSpace: () => ({ free: 900e9, total: 1000e9 }),
    podman: async (args) => {
      const isPod = /^helm-pod-(?!.*-(browser|net\d+)$)/.test(args[0] === "run" ? args[args.indexOf("--name") + 1]! : args.at(-1)!);
      if (isPod && args[0] === "stop") {
        await pod?.stop();
        pod = undefined;
      }
      const result = await podman.run(args);
      if (isPod && result.ok && ["run", "start"].includes(args[0]!)) {
        const { args: options, env } = [...podman.containers].find(([name]) => !name.endsWith("-browser"))![1];
        await start(options, env);
      }
      return result;
    },
  });
  const endpointUrl = `http://127.0.0.1:${agent.listen(0).port}`;
  cleanups.push(() => agent.close());
  /** What an admin enters in the dashboard. */
  const host = { region: "us-east-1", label: "East", endpointUrl, agentToken };
  return { podman, agent, host, pod: () => pod };
}
