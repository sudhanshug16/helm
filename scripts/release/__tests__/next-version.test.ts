import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "next-version.sh");
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Helm CI",
  GIT_AUTHOR_EMAIL: "ci@example.invalid",
  GIT_COMMITTER_NAME: "Helm CI",
  GIT_COMMITTER_EMAIL: "ci@example.invalid",
};

const repos: string[] = [];
afterEach(() => {
  for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "helm-next-version-"));
  repos.push(dir);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitEnv });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  git("init", "-q", "-b", "master");
  const commit = (message: string) => {
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const next = (sha: string) => {
    const result = Bun.spawnSync(["bash", script, sha], { cwd: dir, env: gitEnv });
    const out = Object.fromEntries(
      result.stdout
        .toString()
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    ) as Record<string, string>;
    return { code: result.exitCode, stderr: result.stderr.toString(), ...out };
  };
  return { git, commit, next };
}

describe("scripts/release/next-version.sh", () => {
  test("first release is v0.1.0 when no tags exist", () => {
    const { commit, next } = repo();
    commit("chore: init");
    const head = commit("feat: first feature");
    expect(next(head)).toMatchObject({ code: 0, should_release: "true", version: "0.1.0", tag: "v0.1.0" });
  });

  test("feat/fix/chore commits bump the patch version", () => {
    const { git, commit, next } = repo();
    git("tag", "v0.1.0", commit("chore: init"));
    commit("fix: a bug");
    const head = commit("feat(acp): new thing\n\nbody without breaking markers");
    expect(next(head)).toMatchObject({ should_release: "true", version: "0.1.1", tag: "v0.1.1" });
  });

  test("breaking changes bump minor while 0.x and major from 1.0.0", () => {
    const { git, commit, next } = repo();
    git("tag", "v0.1.0", commit("chore: init"));
    git("tag", "v0.1.1", commit("fix: patch"));
    commit("fix: patch again");
    const bang = commit("feat(api)!: drop legacy RPC");
    expect(next(bang)).toMatchObject({ should_release: "true", version: "0.2.0", tag: "v0.2.0" });

    git("tag", "v1.0.0", bang);
    const footer = commit("refactor: rework config\n\nBREAKING CHANGE: HELM_PORT is now required");
    expect(next(footer)).toMatchObject({ should_release: "true", version: "2.0.0", tag: "v2.0.0" });
  });

  test("uses the highest stable tag by version order and ignores prereleases", () => {
    const { git, commit, next } = repo();
    git("tag", "v0.9.0", commit("chore: a"));
    git("tag", "v0.10.0", commit("chore: b"));
    git("tag", "v0.11.0-beta.1", commit("chore: c"));
    const head = commit("fix: d");
    expect(next(head)).toMatchObject({ should_release: "true", version: "0.10.1" });
  });

  test("skips a commit that already carries a v* tag (idempotent re-runs, manual tag pushes)", () => {
    const { git, commit, next } = repo();
    git("tag", "v0.1.0", commit("chore: init"));
    const head = commit("feat: x");
    git("tag", "v0.1.1", head);
    const result = next(head);
    expect(result).toMatchObject({ code: 0, should_release: "false" });
    expect(result.version).toBeUndefined();
    expect(result.reason).toContain("v0.1.1");
  });

  test("skips a commit already contained in the latest release", () => {
    const { git, commit, next } = repo();
    const old = commit("chore: init");
    git("tag", "v0.1.0", commit("feat: x"));
    expect(next(old)).toMatchObject({ code: 0, should_release: "false" });
  });

  test("fails on an unknown commit", () => {
    const { commit, next } = repo();
    commit("chore: init");
    expect(next("0000000000000000000000000000000000000000").code).not.toBe(0);
  });
});
