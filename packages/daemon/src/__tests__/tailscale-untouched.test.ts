import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../config";
import { askTailscale, tailscaleCliIpv4 } from "../mesh/tailscale";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A `tailscale` that writes down how it was called and answers like the real one. */
function madeUpTailscale() {
  const dir = mkdtempSync(join(tmpdir(), "helm-made-up-tailscale-"));
  dirs.push(dir);
  const calls = join(dir, "calls");
  const program = join(dir, "tailscale");
  writeFileSync(program, `#!/bin/sh\necho "$TAILSCALE_BE_CLI $*" >> '${calls}'\n[ "$1" = ip ] && echo 100.99.1.1 || echo '{}'\n`);
  chmodSync(program, 0o755);
  return { dir, program, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) };
}

/** Both places that ask the program, in a process of its own: Bun looks for programs in the PATH it was started with. */
function askEverywhere(fake: ReturnType<typeof madeUpTailscale>, nodeEnv: string) {
  const script = `
    const { detectTailscaleIpv4 } = await import(${JSON.stringify(join(import.meta.dir, "../mesh/tailscale.ts"))});
    const { SyncManager } = await import(${JSON.stringify(join(import.meta.dir, "../mesh/sync-manager.ts"))});
    const ip = await detectTailscaleIpv4({ interfaces: () => ({}) });
    const peers = await SyncManager.prototype.discoverTailscale.call({ peers: new Map(), opts: { port: 1 } });
    console.log(JSON.stringify({ found: Bun.which("tailscale"), ip, peers }));
  `;
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    env: { PATH: `${fake.dir}:/usr/bin:/bin`, HOME: fake.dir, TMPDIR: fake.dir, NODE_ENV: nodeEnv },
  });
  expect(child.stderr.toString()).toBe("");
  return JSON.parse(child.stdout.toString()) as { found: string; ip?: string; peers: string[] };
}

test.skipIf(process.platform === "win32")("no test reaches the Tailscale of this computer", () => {
  const fake = madeUpTailscale();
  expect(askEverywhere(fake, "test")).toEqual({ found: fake.program, peers: [] });
  expect(fake.calls()).toEqual([]);
  // The same questions outside a test do reach it.
  expect(askEverywhere(fake, "production")).toEqual({ found: fake.program, ip: "100.99.1.1", peers: [] });
  expect(fake.calls()).toEqual(["1 ip -4", "1 status --json"]);
});

test("a test that says nothing about Tailscale has it off", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-no-tailscale-"));
  dirs.push(dataDir);
  expect(resolveConfig({ dataDir }, {}).tailscale).toBe(false);
  expect(resolveConfig({ dataDir }, { HELM_TAILSCALE: "1" }).tailscale).toBe(true);
});

test.skipIf(process.platform === "win32")("the program is told to answer as a command, so macOS never opens the app instead", async () => {
  const fake = madeUpTailscale();
  expect(await tailscaleCliIpv4(fake.program)).toBe("100.99.1.1");
  expect(await askTailscale(["status", "--json"], 5000, fake.program)).toBe("{}\n");
  expect(fake.calls()).toEqual(["1 ip -4", "1 status --json"]);
});
