/** The small Mac app beside the other files of a release: its name, its compiler, and that nothing waits for it. */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopAsset, type Release } from "../../../packages/daemon/src/updates/release-client";

const root = join(import.meta.dir, "../../..");
const text = (path: string) => readFileSync(join(root, path), "utf8");
const dir = mkdtempSync(join(tmpdir(), "helm-small-app-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("its file has one name everywhere, which is never the Electron app's", () => {
  const name = (version: string) => `Helm-Small_${version}_aarch64.dmg`;
  const release = { version: "1.2.3", assets: new Map([[name("1.2.3"), { name: name("1.2.3"), url: "" }]]) } as unknown as Release;
  expect(desktopAsset(release, "darwin-arm64", "small")?.name).toBe(name("1.2.3"));
  expect(desktopAsset(release, "darwin-arm64", "app")).toBeUndefined();
  const shell = name("${version}"), workflow = name("${VERSION}");
  expect(text("apps/mac/scripts/build.sh")).toContain(`image=$out/${shell}`);
  expect(text("apps/mac/src/install.blood")).toContain(`pub fn asset(version: str) -> str { "${shell}" }`);
  expect(text("apps/mac/release-notes.md")).toContain(name("VERSION"));
  const yaml = text(".github/workflows/release.yml"), job = yaml.slice(yaml.indexOf("  small-mac-app:"), yaml.indexOf("  release-android:"));
  expect(job).toContain(workflow);
  expect(job).not.toMatch(/Helm_\$\{/);
  // By this mark every updater tells the two apps apart.
  expect(text("apps/mac/Info.plist")).toContain("<key>HelmSmallApp</key><true/>");
  expect(text("apps/desktop/electron-builder.yml")).not.toContain("HelmSmallApp");
});

test("a release has it only after its own tests passed", () => {
  const yaml = text(".github/workflows/release.yml"), job = yaml.slice(yaml.indexOf("  small-mac-app:"), yaml.indexOf("  release-android:"));
  expect(job).toContain("blood test\n");
  expect(job.indexOf("blood test\n")).toBeLessThan(job.indexOf("apps/mac/scripts/build.sh"));
});

test("the compiler is the version that the app names, with a checksum for it", () => {
  const version = /toolchain: "([\d.]+)"/.exec(text("apps/mac/package.blood"))![1]!;
  const sums = text("apps/mac/blood.sha256");
  const ver = version.replaceAll(".", "\\.");
  for (const target of ["macos-arm64", "linux-x86_64", "linux-arm64"]) {
    expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  blood-${ver}-${target}\\.tar\\.gz$`, "m"));
  }
});

/** GitHub says these about the job, one after the other, and the last one from then on. */
async function wait(states: string[], seconds = 30) {
  const at = mkdtempSync(join(dir, "gh-"));
  writeFileSync(join(at, "states"), `${states.join("\n")}\n`);
  writeFileSync(join(at, "gh"), `#!/bin/bash\ncd "${at}"\nn=$(cat n 2>/dev/null || echo 1); echo $((n + 1)) > n\nline=$(sed -n "\${n}p" states); [ -n "$line" ] || line=$(tail -n 1 states)\n[ "$line" != error ] || exit 1\necho "$line"\n`, { mode: 0o755 });
  const run = Bun.spawn(["bash", join(root, "scripts/release/wait-for-small-app.sh")], {
    env: { PATH: `${at}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "1", POLL_SECONDS: "0", WAIT_SECONDS: String(seconds) }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { out, err, code };
}

test("the others wait for it only while it is under way, and never long", async () => {
  expect(await wait(["in_progress null true false", "error", "completed success true false"])).toEqual({ out: "there=true\n", err: "", code: 0 });
  for (const [states, seconds, why] of [
    [["in_progress null true false", "completed failure true false"], 30, "its job failed"], [["completed cancelled true false"], 30, "its job failed"], [["queued null false false"], 30, "no Apple silicon runner"],
    [["in_progress null true false"], 0, "took too long"], [["error"], 0, "took too long"], [["null null false false"], 0, "took too long"],
  ] as const) {
    const { out, err, code } = await wait([...states], seconds);
    expect([out, code]).toEqual(["there=false\n", 0]);
    expect(err).toContain("::warning::This release has no small Mac app: ");
    expect(err).toContain(why);
  }
});

test("nothing is published when helmd didn't start on a Mac", async () => {
  const { out, err, code } = await wait(["in_progress null true false", "completed failure true true"]);
  expect([out, code]).toEqual(["", 3]);
  expect(err).toContain("::error::helmd doesn't start on macOS");
  const yaml = text(".github/workflows/release.yml"), job = yaml.slice(yaml.indexOf("  small-mac-app:"), yaml.indexOf("  release-android:"));
  expect(job).toContain("- name: Start helmd\n");
  expect(text("scripts/release/wait-for-small-app.sh")).toContain('.name == "Start helmd"');
  // The workflow's own line around the script.
  const line = /run: (scripts\/release\/wait-for-small-app\.sh .*)/.exec(yaml)![1]!;
  for (const [exit, want, written] of [[3, 3, ""], [1, 0, "there=false\n"]] as const) {
    const at = mkdtempSync(join(dir, "step-"));
    writeFileSync(join(at, "out"), "");
    const run = Bun.spawnSync(["bash", "-e", "-c", line.replace("scripts/release/wait-for-small-app.sh", `(exit ${exit})`)], { env: { ...process.env, GITHUB_OUTPUT: join(at, "out") } });
    expect([run.exitCode, readFileSync(join(at, "out"), "utf8")]).toEqual([want, written]);
  }
});
