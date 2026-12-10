import { HelmError } from "@helm/core";
import {
  MacroIdSchema,
  MacroManifestSchema,
  MacroSourceSchema,
  type HubConfig,
  type HubIdentity,
  type MacroManifest,
  type MacroScope,
  type MacroSource,
} from "@helm/protocol";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import type { z } from "zod";
import { childEnv } from "../util/child-path";
import type { Logger } from "../util/log";
import { lintMacroCode, loaderFor, type MacroLintWarning } from "./lint";

export type MacroSaveInput = z.input<typeof MacroSourceSchema>;

export interface MacroSaveResult {
  source: MacroSource;
  warnings: MacroLintWarning[];
  commitSha?: string;
}

export interface MacroSyncResult {
  ok: boolean;
  personal: { pulled: boolean; pushed: boolean; error?: string };
  shared: { pulled: boolean; pushed: boolean; error?: string };
}

/** Pushes/pulls one repo; the hub client passes this to `publishToShared` to push right away. */
export interface MacroHubSync {
  config: HubConfig;
  apiKey: string;
  identity: HubIdentity;
}

export interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `git` with args in `cwd` and extra env (credentials travel only through env, never argv). */
export type GitRunner = (args: string[], cwd: string, env?: Record<string, string>) => GitResult;

export const defaultGitRunner: GitRunner = (args, cwd, env = {}) => {
  try {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: childEnv({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", ...env }),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      ok: proc.exitCode === 0,
      code: proc.exitCode ?? -1,
      stdout: proc.stdout?.toString() ?? "",
      stderr: proc.stderr?.toString() ?? "",
    };
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: (e as Error).message };
  }
};

/** Flags applied to every git command so user hooks / signing / pagers never interfere. */
const GIT_BASE = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.pager=cat"];
const GIT_AUTHOR = ["-c", "user.name=Helm", "-c", "user.email=helm@localhost"];
const BRANCH = "main";
const MANIFEST_FILE = "macro.json";
const CONFIG_SNAPSHOT_FILE = "helm-config.json";

export interface MacroStoreOptions {
  dataDir: string;
  logger?: Logger;
  git?: GitRunner;
  clock?: () => Date;
  /** Non-secret Helm config exported to `config/` before each sync. */
  configSnapshot?: () => Record<string, unknown>;
}

/** Strip anything that looks like a credential from a git error before it is logged or returned. */
export function scrubGitOutput(text: string): string {
  return text
    .replace(/(authorization:\s*)(bearer|basic|token)\s+\S+/gi, "$1$2 [redacted]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/\b(hk|sk)_[A-Za-z0-9_-]{6,}/g, "[redacted]")
    .trim()
    .slice(0, 500);
}

/**
 * Git-backed macro workspace at `<dataDir>/workspace/`:
 *
 * - `macros/personal/<id>/` — `macro.json` + entry file (+ optional UI file); tracked by the
 *   workspace repo, which syncs with the user's personal repo on the hub.
 * - `macros/shared/` — a separate clone of the org's shared macros repo (ignored by the
 *   workspace repo); a plain directory while offline.
 * - `config/` — non-secret Helm config snapshot exported on each sync.
 *
 * Every save / delete is committed locally. Git is optional: when it is missing or fails, the
 * store keeps working on plain files and reports `gitAvailable: false`.
 */
export class MacroStore {
  readonly root: string;
  readonly personalDir: string;
  readonly sharedDir: string;
  readonly configDir: string;
  private readonly git: GitRunner;
  private gitOk?: boolean;

  constructor(private readonly opts: MacroStoreOptions) {
    this.root = join(opts.dataDir, "workspace");
    this.personalDir = join(this.root, "macros", "personal");
    this.sharedDir = join(this.root, "macros", "shared");
    this.configDir = join(this.root, "config");
    this.git = opts.git ?? defaultGitRunner;
    for (const dir of [this.personalDir, this.sharedDir, this.configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.ensureRepo(this.root, ["macros/shared/"]);
  }

  /** Whether git is installed and the workspace repo is usable. */
  get gitAvailable(): boolean {
    return this.gitOk === true;
  }

  private now(): string {
    return (this.opts.clock?.() ?? new Date()).toISOString();
  }

  private run(args: string[], cwd: string, env?: Record<string, string>): GitResult {
    return this.git([...GIT_BASE, ...args], cwd, env);
  }

  /** `git init` a directory (idempotent); returns false when git is unusable. */
  private ensureRepo(dir: string, ignore: string[] = []): boolean {
    if (this.gitOk === false) return false;
    if (!existsSync(join(dir, ".git"))) {
      const init = this.run(["init", "-q", "-b", BRANCH], dir);
      if (!init.ok) {
        const fallback = this.run(["init", "-q"], dir);
        if (!fallback.ok) {
          this.gitOk = false;
          this.opts.logger?.warn("macro workspace: git unavailable, continuing without version control", { error: scrubGitOutput(init.stderr) });
          return false;
        }
        this.run(["symbolic-ref", "HEAD", `refs/heads/${BRANCH}`], dir);
      }
    }
    if (ignore.length) {
      const file = join(dir, ".gitignore");
      const current = existsSync(file) ? readFileSync(file, "utf8") : "";
      const missing = ignore.filter((line) => !current.split("\n").includes(line));
      if (missing.length) writeFileSync(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
    }
    this.gitOk = true;
    return true;
  }

  /** Stage `paths` and commit; returns the new HEAD sha, or undefined when nothing changed / git is off. */
  private commit(repo: string, paths: string[], message: string): string | undefined {
    if (!this.ensureRepo(repo)) return undefined;
    const add = this.run(["add", "-A", "--", ...paths], repo);
    if (!add.ok) {
      this.opts.logger?.warn("macro workspace: git add failed", { error: scrubGitOutput(add.stderr) });
      return undefined;
    }
    const staged = this.run(["diff", "--cached", "--quiet"], repo);
    if (staged.ok) return this.head(repo);
    const res = this.run([...GIT_AUTHOR, "commit", "-q", "-m", message], repo);
    if (!res.ok) {
      this.opts.logger?.warn("macro workspace: git commit failed", { error: scrubGitOutput(res.stderr || res.stdout) });
      return undefined;
    }
    return this.head(repo);
  }

  private head(repo: string): string | undefined {
    const res = this.run(["rev-parse", "HEAD"], repo);
    return res.ok ? res.stdout.trim() : undefined;
  }

  private scopeDir(scope: MacroScope): string {
    return scope === "shared" ? this.sharedDir : this.personalDir;
  }

  private macroDir(scope: MacroScope, id: string): string {
    MacroIdSchema.parse(id);
    return join(this.scopeDir(scope), id);
  }

  /** Resolve a file inside a macro directory, refusing paths that escape it. */
  private fileIn(dir: string, file: string): string {
    const full = normalize(join(dir, file));
    const rel = relative(dir, full);
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`) || rel.startsWith(sep)) {
      throw new HelmError("bad_request", `macro file must stay inside the macro directory: ${file}`);
    }
    return full;
  }

  private readFrom(scope: MacroScope, id: string): MacroSource | undefined {
    const dir = join(this.scopeDir(scope), id);
    const manifestPath = join(dir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const manifest = MacroManifestSchema.parse({ ...raw, id, scope });
      const entry = this.fileIn(dir, manifest.entryFile);
      const code = existsSync(entry) ? readFileSync(entry, "utf8") : "";
      let uiCode: string | undefined;
      if (manifest.uiEntryFile) {
        const ui = this.fileIn(dir, manifest.uiEntryFile);
        if (existsSync(ui)) uiCode = readFileSync(ui, "utf8");
      }
      return { manifest, code, ...(uiCode !== undefined ? { uiCode } : {}), repoPath: relative(this.root, dir).split(sep).join("/") };
    } catch (e) {
      this.opts.logger?.warn("macro workspace: unreadable macro", { scope, id, error: (e as Error).message });
      return undefined;
    }
  }

  private idsIn(scope: MacroScope): string[] {
    const dir = this.scopeDir(scope);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => !name.startsWith(".") && MacroIdSchema.safeParse(name).success)
      .filter((name) => {
        try {
          return statSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, MANIFEST_FILE));
        } catch {
          return false;
        }
      })
      .sort();
  }

  /** Personal and shared macros; a personal macro hides a shared one with the same id. */
  list(filter: { scope?: MacroScope; kind?: MacroManifest["kind"] } = {}): MacroSource[] {
    const out: MacroSource[] = [];
    const seen = new Set<string>();
    for (const scope of ["personal", "shared"] as const) {
      if (filter.scope && filter.scope !== scope) continue;
      for (const id of this.idsIn(scope)) {
        if (seen.has(id)) continue;
        const source = this.readFrom(scope, id);
        if (!source) continue;
        if (filter.kind && source.manifest.kind !== filter.kind) continue;
        seen.add(id);
        out.push(source);
      }
    }
    return out;
  }

  get(id: string): MacroSource | undefined {
    if (!MacroIdSchema.safeParse(id).success) return undefined;
    return this.readFrom("personal", id) ?? this.readFrom("shared", id);
  }

  require(id: string): MacroSource {
    const source = this.get(id);
    if (!source) throw new HelmError("not_found", `macro not found: ${id}`);
    return source;
  }

  /** Validate, lint, write and commit a macro. Throws `bad_request` on syntax errors. */
  save(input: MacroSaveInput): MacroSaveResult {
    const parsed = MacroSourceSchema.parse(input);
    const existing = this.readFrom(parsed.manifest.scope, parsed.manifest.id);
    let manifest: MacroManifest = MacroManifestSchema.parse({
      ...parsed.manifest,
      createdAt: existing?.manifest.createdAt ?? parsed.manifest.createdAt ?? this.now(),
      updatedAt: this.now(),
    });
    if (parsed.uiCode !== undefined && !manifest.uiEntryFile) {
      const looksHtml = /^\s*(<!doctype|<html|<head|<body|<div|<!--|<main|<section)/i.test(parsed.uiCode);
      manifest = { ...manifest, uiEntryFile: looksHtml ? "ui.html" : "ui.tsx" };
    }
    if (manifest.kind === "ui" && manifest.uiMode === "sandbox" && parsed.uiCode === undefined && !/\brender\b/.test(parsed.code)) {
      throw new HelmError("bad_request", "sandbox UI macros need uiCode (ui.html / ui.tsx) or a render() that returns { html }");
    }

    const errors: string[] = [];
    const lint = lintMacroCode(parsed.code, manifest.entryFile);
    errors.push(...lint.errors);
    const warnings = [...lint.warnings];
    if (parsed.uiCode !== undefined && manifest.uiEntryFile && loaderFor(manifest.uiEntryFile)) {
      const uiLint = lintMacroCode(parsed.uiCode, manifest.uiEntryFile);
      errors.push(...uiLint.errors);
    }
    if (errors.length) throw new HelmError("bad_request", `macro ${manifest.id} has syntax errors: ${errors.join("; ")}`, { errors, warnings });

    const dir = this.macroDir(manifest.scope, manifest.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entryPath = this.fileIn(dir, manifest.entryFile);
    mkdirSync(dirname(entryPath), { recursive: true });
    writeFileSync(entryPath, parsed.code);
    if (parsed.uiCode !== undefined && manifest.uiEntryFile) {
      const uiPath = this.fileIn(dir, manifest.uiEntryFile);
      mkdirSync(dirname(uiPath), { recursive: true });
      writeFileSync(uiPath, parsed.uiCode);
    }
    // Remove files left behind by a renamed entry / UI file.
    if (existing) {
      for (const stale of [existing.manifest.entryFile, existing.manifest.uiEntryFile]) {
        if (stale && stale !== manifest.entryFile && stale !== manifest.uiEntryFile) rmSync(this.fileIn(dir, stale), { force: true });
      }
    }
    writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

    const repo = manifest.scope === "shared" ? this.sharedDir : this.root;
    if (manifest.scope === "shared") this.ensureRepo(this.sharedDir);
    const commitSha = this.commit(repo, [relative(repo, dir) || "."], `feat(macro): save ${manifest.id}`);
    const source = this.readFrom(manifest.scope, manifest.id) as MacroSource;
    return { source, warnings, ...(commitSha ? { commitSha } : {}) };
  }

  /** Delete a personal macro (shared macros are managed in the org repo). */
  delete(id: string): boolean {
    MacroIdSchema.parse(id);
    const dir = join(this.personalDir, id);
    if (!existsSync(join(dir, MANIFEST_FILE))) {
      if (this.readFrom("shared", id)) throw new HelmError("forbidden", `macro ${id} is shared; remove it from the org repo instead`);
      return false;
    }
    rmSync(dir, { recursive: true, force: true });
    this.commit(this.root, [relative(this.root, dir)], `feat(macro): delete ${id}`);
    return true;
  }

  toggle(id: string, enabled: boolean): MacroManifest {
    const source = this.require(id);
    if (source.manifest.enabled === enabled) return source.manifest;
    const manifest = MacroManifestSchema.parse({ ...source.manifest, enabled, updatedAt: this.now() });
    const dir = this.macroDir(manifest.scope, id);
    writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    const repo = manifest.scope === "shared" ? this.sharedDir : this.root;
    this.commit(repo, [relative(repo, dir)], `feat(macro): ${enabled ? "enable" : "disable"} ${id}`);
    return manifest;
  }

  /**
   * Move a personal macro into the shared org directory (scope `shared`) and commit it there.
   * With `hubSync`, the shared repo is pushed to the org remote right away.
   */
  publishToShared(id: string, hubSync?: MacroHubSync, message?: string): { manifest: MacroManifest; commitSha?: string; pushed: boolean; error?: string } {
    const source = this.readFrom("personal", id);
    if (!source) {
      const shared = this.readFrom("shared", id);
      if (shared) return { manifest: shared.manifest, commitSha: this.head(this.sharedDir), pushed: false };
      throw new HelmError("not_found", `personal macro not found: ${id}`);
    }
    const from = join(this.personalDir, id);
    const to = join(this.sharedDir, id);
    this.ensureRepo(this.sharedDir);
    if (hubSync) this.pullRepo(this.sharedDir, hubSync.identity.gitOrgRepoUrl, hubSync);
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
    const manifest = MacroManifestSchema.parse({ ...source.manifest, scope: "shared", updatedAt: this.now() });
    writeFileSync(join(to, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    const commitSha = this.commit(this.sharedDir, [id], message ?? `feat(macro): publish ${id}`);
    rmSync(from, { recursive: true, force: true });
    this.commit(this.root, [relative(this.root, from)], `feat(macro): move ${id} to shared`);
    let pushed = false;
    let error: string | undefined;
    if (hubSync?.identity.gitOrgRepoUrl) {
      const push = this.pushRepo(this.sharedDir, hubSync.identity.gitOrgRepoUrl, hubSync);
      pushed = push.ok;
      if (!push.ok) error = push.error;
    }
    return { manifest, ...(commitSha ? { commitSha } : {}), pushed, ...(error ? { error } : {}) };
  }

  /** Write the non-secret config snapshot into `config/` and commit it if it changed. */
  exportConfig(): void {
    const snapshot = this.opts.configSnapshot?.();
    if (!snapshot) return;
    const file = join(this.configDir, CONFIG_SNAPSHOT_FILE);
    const next = `${JSON.stringify(snapshot, null, 2)}\n`;
    if (existsSync(file) && readFileSync(file, "utf8") === next) return;
    writeFileSync(file, next);
    this.commit(this.root, ["config"], "chore(config): export Helm config snapshot");
  }

  /**
   * Pull + push the workspace repo against the user's personal repo and the shared directory
   * against the org repo. Credentials go through `GIT_CONFIG_*` env vars as a one-off
   * `http.extraHeader`, so they never land in `.git/config`, argv, or logs.
   */
  syncWithHub(config: HubConfig, apiKey: string, identity: HubIdentity): MacroSyncResult {
    const sync: MacroHubSync = { config, apiKey, identity };
    const result: MacroSyncResult = { ok: true, personal: { pulled: false, pushed: false }, shared: { pulled: false, pushed: false } };
    if (!this.ensureRepo(this.root)) {
      return { ok: false, personal: { pulled: false, pushed: false, error: "git unavailable" }, shared: { pulled: false, pushed: false, error: "git unavailable" } };
    }
    this.exportConfig();
    if (identity.gitUserRepoUrl) {
      const pull = this.pullRepo(this.root, identity.gitUserRepoUrl, sync);
      result.personal.pulled = pull.ok;
      const push = pull.ok ? this.pushRepo(this.root, identity.gitUserRepoUrl, sync) : { ok: false, error: pull.error };
      result.personal.pushed = push.ok;
      if (!push.ok) result.personal.error = push.error;
    }
    if (identity.gitOrgRepoUrl) {
      this.ensureRepo(this.sharedDir);
      const pull = this.pullRepo(this.sharedDir, identity.gitOrgRepoUrl, sync);
      result.shared.pulled = pull.ok;
      const push = pull.ok ? this.pushRepo(this.sharedDir, identity.gitOrgRepoUrl, sync) : { ok: false, error: pull.error };
      result.shared.pushed = push.ok;
      if (!push.ok) result.shared.error = push.error;
    }
    result.ok = !result.personal.error && !result.shared.error;
    return result;
  }

  private authEnv(sync: MacroHubSync): Record<string, string> {
    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${sync.apiKey}`,
    };
  }

  /** Fetch `main` from `url` and merge it (local changes win conflicts). An empty remote is fine. */
  private pullRepo(repo: string, url: string, sync: MacroHubSync): { ok: boolean; error?: string } {
    if (!url) return { ok: true };
    const env = this.authEnv(sync);
    const ls = this.run(["ls-remote", "--heads", url, BRANCH], repo, env);
    if (!ls.ok) return { ok: false, error: scrubGitOutput(ls.stderr || "git ls-remote failed") };
    if (!ls.stdout.trim()) return { ok: true };
    const fetch = this.run(["fetch", "-q", url, `${BRANCH}:refs/remotes/hub/${BRANCH}`], repo, env);
    if (!fetch.ok) return { ok: false, error: scrubGitOutput(fetch.stderr || "git fetch failed") };
    if (!this.head(repo)) {
      const reset = this.run(["reset", "-q", "--hard", `refs/remotes/hub/${BRANCH}`], repo);
      return reset.ok ? { ok: true } : { ok: false, error: scrubGitOutput(reset.stderr) };
    }
    const merge = this.run(
      [...GIT_AUTHOR, "merge", "-q", "--no-edit", "--allow-unrelated-histories", "-X", "ours", `refs/remotes/hub/${BRANCH}`],
      repo,
    );
    if (!merge.ok) {
      this.run(["merge", "--abort"], repo);
      return { ok: false, error: scrubGitOutput(merge.stderr || merge.stdout || "git merge failed") };
    }
    return { ok: true };
  }

  private pushRepo(repo: string, url: string, sync: MacroHubSync): { ok: boolean; error?: string } {
    if (!url || !this.head(repo)) return { ok: true };
    const push = this.run(["push", "-q", url, `HEAD:refs/heads/${BRANCH}`], repo, this.authEnv(sync));
    return push.ok ? { ok: true } : { ok: false, error: scrubGitOutput(push.stderr || "git push failed") };
  }
}
