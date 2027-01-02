import { HelmError } from "@helm/core";
import {
  AutomationIdSchema,
  AutomationManifestSchema,
  AutomationSourceSchema,
  type HubConfig,
  type HubIdentity,
  type AutomationManifest,
  type AutomationScope,
  type AutomationSource,
} from "@helm/protocol";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, normalize, relative, sep } from "node:path";
import type { z } from "zod";
import { childEnv } from "../util/child-path";
import type { Logger } from "../util/log";
import { lintAutomationCode, loaderFor, type AutomationLintWarning } from "./lint";
import {
  AUTOMATIONS_MESH_SETTING_PREFIX,
  type AutomationMeshCore,
  type AutomationMeshRecord,
  AutomationMeshRecordSchema,
  automationMeshKey,
  parseAutomationMeshRecord,
  putAutomationMeshRecord,
  timeOf,
} from "./mesh-sync";

export type AutomationSaveInput = z.input<typeof AutomationSourceSchema>;

export interface AutomationSaveResult {
  source: AutomationSource;
  warnings: AutomationLintWarning[];
  commitSha?: string;
}

export interface AutomationSyncResult {
  ok: boolean;
  personal: { pulled: boolean; pushed: boolean; error?: string };
  shared: { pulled: boolean; pushed: boolean; error?: string };
  /** Plain-English notices when local files were kept or merged during sync. */
  notices?: string[];
}

/** Hub credentials and identity for Git sync; pass one to `publishToShared` to push right away. */
export interface AutomationHubSync {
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

/**
 * Async variant used for remote (network) git commands, so a slow or stalled hub never blocks
 * helmd's event loop. Implementations must resolve (never hang) within `timeoutMs`.
 */
export type GitAsyncRunner = (args: string[], cwd: string, env?: Record<string, string>, timeoutMs?: number) => Promise<GitResult>;

/** Hard cap for one local (synchronous) git command. */
const LOCAL_GIT_TIMEOUT_MS = 10_000;
/** Hard cap for one remote (async) git command. */
export const REMOTE_GIT_TIMEOUT_MS = 30_000;

function gitEnv(env: Record<string, string>): Record<string, string | undefined> {
  return childEnv({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", ...env });
}

export const defaultGitRunner: GitRunner = (args, cwd, env = {}) => {
  try {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: gitEnv(env),
      stdout: "pipe",
      stderr: "pipe",
      timeout: LOCAL_GIT_TIMEOUT_MS,
    });
    const timedOut = proc.exitedDueToTimeout === true;
    return {
      ok: proc.exitCode === 0 && !timedOut,
      code: timedOut ? -1 : proc.exitCode ?? -1,
      stdout: proc.stdout?.toString() ?? "",
      stderr: timedOut ? "git timed out" : proc.stderr?.toString() ?? "",
    };
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: (e as Error).message };
  }
};

/** Non-blocking `git` via `Bun.spawn`; kills the child and reports `git timed out` past `timeoutMs`. */
export const defaultGitAsyncRunner: GitAsyncRunner = async (args, cwd, env = {}, timeoutMs = REMOTE_GIT_TIMEOUT_MS) => {
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(["git", ...args], { cwd, env: gitEnv(env), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: (e as Error).message };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const outcome = await Promise.race([done, timedOut]);
    if (outcome === "timeout") {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already gone
      }
      done.catch(() => undefined);
      return { ok: false, code: -1, stdout: "", stderr: "git timed out" };
    }
    const [code, stdout, stderr] = outcome;
    return { ok: code === 0, code, stdout, stderr };
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
};

/** Flags applied to every git command so user hooks / signing / pagers never interfere. */
const GIT_BASE = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.pager=cat"];
const GIT_AUTHOR = ["-c", "user.name=Helm", "-c", "user.email=helm@localhost"];
/** Remote commands abort when a (half-open, post sleep/wake) connection moves <1 B/s for 20 s. */
const GIT_REMOTE = ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=20"];
const BRANCH = "main";
const MANIFEST_FILE = "automation.json";
/** Workspace directory holding `personal/` and `shared/` automations. */
const WORKSPACE_DIR = "automations";
/** Pre-rename layout adopted once on startup (see `adoptPreviousLayout`). */
const PREVIOUS_WORKSPACE_DIR = "macros";
const PREVIOUS_MANIFEST_FILE = "macro.json";
const CONFIG_DIR = "config";
const CONFIG_SNAPSHOT_FILE = "helm-config.json";
const CONFIG_SNAPSHOT_PATH = `${CONFIG_DIR}/${CONFIG_SNAPSHOT_FILE}`;
const WORKSPACE_IGNORE_ENTRY = `${WORKSPACE_DIR}/shared/`;
const PREVIOUS_IGNORE_ENTRY = `${PREVIOUS_WORKSPACE_DIR}/shared/`;

function isUntouchedHelmIgnore(content: string): boolean {
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.every((line) => line === WORKSPACE_IGNORE_ENTRY || line === PREVIOUS_IGNORE_ENTRY);
}

function mergeIgnoreLines(base: string, extra: readonly string[], required: readonly string[]): { content: string; addedUserLines: string[] } {
  const lines = base.length ? base.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.at(-1) === "") lines.pop();
  const seen = new Set(lines.map((line) => line.trim()));
  const addedUserLines: string[] = [];
  for (const raw of extra) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    lines.push(raw.replace(/\r$/, ""));
    if (!required.includes(trimmed)) addedUserLines.push(trimmed);
  }
  for (const req of required) {
    if (!seen.has(req)) {
      seen.add(req);
      lines.push(req);
    }
  }
  return { content: lines.length ? `${lines.join("\n")}\n` : "", addedUserLines };
}

function conflictCopyPath(repo: string, relPath: string, reserved: ReadonlySet<string>): string {
  const dir = dirname(relPath);
  const base = basename(relPath);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${stem}.local${ext}` : `${stem}.local-${n}${ext}`;
    const candidate = dir === "." ? name : `${dir}/${name}`;
    if (!reserved.has(candidate) && !existsSync(join(repo, candidate))) return candidate;
  }
}

/** Parse `git status --porcelain=v1 -z --untracked-files=all` into `{ xy, path }` records. */
function parseStatusZ(stdout: string): { xy: string; path: string }[] {
  const tokens = stdout.split("\0");
  const out: { xy: string; path: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    out.push({ xy, path });
    // Renames/copies carry a second NUL-terminated source path.
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") i++;
  }
  return out;
}

/** Parse `git ls-tree -r -z <ref>` into a map of `path -> blob oid` and the set of parent directory prefixes. */
function parseLsTreeZ(stdout: string): { files: Map<string, string>; dirs: Set<string> } {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(" ");
    const oid = meta[2] ?? "";
    const path = entry.slice(tab + 1);
    files.set(path, oid);
    let idx = path.indexOf("/");
    while (idx > 0) {
      dirs.add(path.slice(0, idx));
      idx = path.indexOf("/", idx + 1);
    }
  }
  return { files, dirs };
}

function dirAncestors(path: string): string[] {
  const out: string[] = [];
  let idx = path.indexOf("/");
  while (idx > 0) {
    out.push(path.slice(0, idx));
    idx = path.indexOf("/", idx + 1);
  }
  return out;
}

export interface AutomationStoreOptions {
  dataDir: string;
  logger?: Logger;
  git?: GitRunner;
  /**
   * Runner for remote git commands (`ls-remote` / `fetch` / `push`). Defaults to wrapping an
   * injected `git` (tests), else `defaultGitAsyncRunner`.
   */
  gitAsync?: GitAsyncRunner;
  clock?: () => Date;
  /** Non-secret Helm config exported to `config/` before each sync. */
  configSnapshot?: () => Record<string, unknown>;
  /**
   * Replicated settings (`HelmCore`). When set, personal automation changes are
   * mirrored to `automations.mesh.<id>` and `reconcilePersonalFromMesh` imports peers' copies.
   */
  core?: AutomationMeshCore;
  /** Called with a plain-English notice whenever a sync keeps or merges local files. */
  onNotice?: (message: string) => void;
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
 * Git-backed automation workspace at `<dataDir>/workspace/`:
 *
 * - `automations/personal/<id>/` — `automation.json` + entry file (+ optional UI file); tracked by the
 *   workspace repo, which syncs with the user's personal repo on the hub.
 * - `automations/shared/` — a separate clone of the org's shared automations repo (ignored by the
 *   workspace repo); a plain directory while offline.
 * - `config/` — non-secret Helm config snapshot exported on each sync.
 *
 * Every save / delete is committed locally. Git is optional: when it is missing or fails, the
 * store keeps working on plain files and reports `gitAvailable: false`.
 */
export class AutomationStore {
  readonly root: string;
  readonly personalDir: string;
  readonly sharedDir: string;
  readonly configDir: string;
  private readonly git: GitRunner;
  private readonly gitAsync: GitAsyncRunner;
  /** Serializes Hub sync / publish so concurrent calls never race on `.git/index.lock`. */
  private gitQueue: Promise<unknown> = Promise.resolve();
  private gitOk?: boolean;
  private adoptedLayout = false;

  constructor(private readonly opts: AutomationStoreOptions) {
    this.root = join(opts.dataDir, "workspace");
    this.personalDir = join(this.root, WORKSPACE_DIR, "personal");
    this.sharedDir = join(this.root, WORKSPACE_DIR, "shared");
    this.configDir = join(this.root, CONFIG_DIR);
    this.git = opts.git ?? defaultGitRunner;
    const injected = opts.git;
    this.gitAsync = opts.gitAsync ?? (injected ? async (args, cwd, env) => injected(args, cwd, env) : defaultGitAsyncRunner);
    this.adoptPreviousLayout();
    for (const dir of [this.personalDir, this.sharedDir, this.configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.ensureRepo(this.root, [`${WORKSPACE_DIR}/shared/`]);
    this.adoptPreviousManifests();
  }

  /**
   * One-time on-disk migration from the pre-rename workspace layout: move the old scripts
   * directory to `automations/` (before anything is created there) so personal and shared
   * scripts, and the shared clone's git history, carry over intact.
   */
  private adoptPreviousLayout(): void {
    const previous = join(this.root, PREVIOUS_WORKSPACE_DIR);
    const next = join(this.root, WORKSPACE_DIR);
    if (!existsSync(previous) || existsSync(next)) return;
    try {
      renameSync(previous, next);
      this.adoptedLayout = true;
      const ignore = join(this.root, ".gitignore");
      if (existsSync(ignore)) {
        const lines = readFileSync(ignore, "utf8").split("\n").filter((line) => line !== `${PREVIOUS_WORKSPACE_DIR}/shared/`);
        writeFileSync(ignore, lines.join("\n"));
      }
    } catch (e) {
      this.opts.logger?.warn("automation workspace: could not adopt previous layout", { error: (e as Error).message });
    }
  }

  /** Rename pre-rename manifest files to `automation.json` and commit the moves in each repo. */
  private adoptPreviousManifests(): void {
    for (const [repo, scopeDir] of [[this.root, this.personalDir], [this.sharedDir, this.sharedDir]] as const) {
      let moved = repo === this.root && this.adoptedLayout;
      for (const name of readdirSync(scopeDir)) {
        const from = join(scopeDir, name, PREVIOUS_MANIFEST_FILE);
        if (!existsSync(from) || existsSync(join(scopeDir, name, MANIFEST_FILE))) continue;
        try {
          renameSync(from, join(scopeDir, name, MANIFEST_FILE));
          moved = true;
        } catch (e) {
          this.opts.logger?.warn("automation workspace: could not rename manifest", { id: name, error: (e as Error).message });
        }
      }
      if (moved) this.commit(repo, ["."], "chore(automations): adopt Apps & Automations workspace layout");
    }
  }

  private now(): string {
    return (this.opts.clock?.() ?? new Date()).toISOString();
  }

  private run(args: string[], cwd: string, env?: Record<string, string>): GitResult {
    return this.git([...GIT_BASE, ...args], cwd, env);
  }

  /** Remote git command (network): async + timeout-bounded so it never blocks the event loop. */
  private runRemote(args: string[], cwd: string, env?: Record<string, string>): Promise<GitResult> {
    return this.gitAsync([...GIT_BASE, ...GIT_REMOTE, ...args], cwd, env, REMOTE_GIT_TIMEOUT_MS);
  }

  /** Run `fn` after every previously queued Hub git operation settles. */
  private enqueueGit<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.gitQueue.then(fn, fn);
    this.gitQueue = next.catch(() => undefined);
    return next;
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
          this.opts.logger?.warn("automation workspace: git unavailable, continuing without version control", { error: scrubGitOutput(init.stderr) });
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
      this.opts.logger?.warn("automation workspace: git add failed", { error: scrubGitOutput(add.stderr) });
      return undefined;
    }
    const staged = this.run(["diff", "--cached", "--quiet"], repo);
    if (staged.ok) return this.head(repo);
    const res = this.run([...GIT_AUTHOR, "commit", "-q", "-m", message], repo);
    if (!res.ok) {
      this.opts.logger?.warn("automation workspace: git commit failed", { error: scrubGitOutput(res.stderr || res.stdout) });
      return undefined;
    }
    return this.head(repo);
  }

  private head(repo: string): string | undefined {
    const res = this.run(["rev-parse", "HEAD"], repo);
    return res.ok ? res.stdout.trim() : undefined;
  }

  private scopeDir(scope: AutomationScope): string {
    return scope === "shared" ? this.sharedDir : this.personalDir;
  }

  private automationDir(scope: AutomationScope, id: string): string {
    AutomationIdSchema.parse(id);
    return join(this.scopeDir(scope), id);
  }

  /** Resolve a file inside an automation directory, refusing paths that escape it. */
  private fileIn(dir: string, file: string): string {
    const full = normalize(join(dir, file));
    const rel = relative(dir, full);
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`) || rel.startsWith(sep)) {
      throw new HelmError("bad_request", `automation file must stay inside the automation directory: ${file}`);
    }
    return full;
  }

  private readFrom(scope: AutomationScope, id: string): AutomationSource | undefined {
    const dir = join(this.scopeDir(scope), id);
    const manifestPath = join(dir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const manifest = AutomationManifestSchema.parse({ ...raw, id, scope });
      const entry = this.fileIn(dir, manifest.entryFile);
      const code = existsSync(entry) ? readFileSync(entry, "utf8") : "";
      let uiCode: string | undefined;
      if (manifest.uiEntryFile) {
        const ui = this.fileIn(dir, manifest.uiEntryFile);
        if (existsSync(ui)) uiCode = readFileSync(ui, "utf8");
      }
      return { manifest, code, ...(uiCode !== undefined ? { uiCode } : {}), repoPath: relative(this.root, dir).split(sep).join("/") };
    } catch (e) {
      this.opts.logger?.warn("automation workspace: unreadable automation", { scope, id, error: (e as Error).message });
      return undefined;
    }
  }

  private idsIn(scope: AutomationScope): string[] {
    const dir = this.scopeDir(scope);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => !name.startsWith(".") && AutomationIdSchema.safeParse(name).success)
      .filter((name) => {
        try {
          return statSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, MANIFEST_FILE));
        } catch {
          return false;
        }
      })
      .sort();
  }

  /** Personal and shared automations; a personal automation hides a shared one with the same id. */
  list(filter: { scope?: AutomationScope; kind?: AutomationManifest["kind"] } = {}): AutomationSource[] {
    const out: AutomationSource[] = [];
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

  get(id: string): AutomationSource | undefined {
    if (!AutomationIdSchema.safeParse(id).success) return undefined;
    return this.readFrom("personal", id) ?? this.readFrom("shared", id);
  }

  require(id: string): AutomationSource {
    const source = this.get(id);
    if (!source) throw new HelmError("not_found", `automation not found: ${id}`);
    return source;
  }

  /** Old cron times or webhook patterns still sitting in `automation.json` that a save will drop. */
  legacyTriggers(id: string, scope: AutomationScope = "personal"): string[] {
    if (!AutomationIdSchema.safeParse(id).success) return [];
    const file = join(this.scopeDir(scope), id, MANIFEST_FILE);
    if (!existsSync(file)) return [];
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { triggers?: unknown };
      if (!Array.isArray(raw.triggers)) return [];
      return raw.triggers.flatMap((t) => {
        if (!t || typeof t !== "object") return [];
        const r = t as Record<string, unknown>;
        if (r.kind === "cron" && typeof r.expression === "string" && r.expression) {
          return [`cron "${r.expression}"${typeof r.timezone === "string" && r.timezone ? ` (${r.timezone})` : ""}`];
        }
        if (r.kind === "webhook" && typeof r.topicPattern === "string" && r.topicPattern) {
          return [`webhook "${r.topicPattern}"`];
        }
        return [];
      });
    } catch {
      return [];
    }
  }

  /** Validate, lint, write and commit an automation. Throws `bad_request` on syntax errors. */
  save(input: AutomationSaveInput): AutomationSaveResult {
    const result = this.write(input, false);
    if (result.source.manifest.scope === "personal") this.publishPersonal(result.source.manifest.id);
    return result;
  }

  /** `fromMesh` keeps the replicated timestamps and commits with a sync message. */
  private write(input: AutomationSaveInput, fromMesh: boolean): AutomationSaveResult {
    const parsed = AutomationSourceSchema.parse(input);
    const existing = this.readFrom(parsed.manifest.scope, parsed.manifest.id);
    let manifest: AutomationManifest = AutomationManifestSchema.parse({
      ...parsed.manifest,
      createdAt: fromMesh
        ? parsed.manifest.createdAt ?? existing?.manifest.createdAt ?? this.now()
        : existing?.manifest.createdAt ?? parsed.manifest.createdAt ?? this.now(),
      updatedAt: fromMesh ? parsed.manifest.updatedAt ?? this.now() : this.now(),
    });
    if (parsed.uiCode !== undefined && !manifest.uiEntryFile) {
      const looksHtml = /^\s*(<!doctype|<html|<head|<body|<div|<!--|<main|<section)/i.test(parsed.uiCode);
      manifest = { ...manifest, uiEntryFile: looksHtml ? "ui.html" : "ui.tsx" };
    }
    if (manifest.kind === "ui" && manifest.uiMode === "sandbox" && parsed.uiCode === undefined && !/\brender\b/.test(parsed.code)) {
      throw new HelmError("bad_request", "sandbox UI automations need uiCode (ui.html / ui.tsx) or a render() that returns { html }");
    }

    const errors: string[] = [];
    const lint = lintAutomationCode(parsed.code, manifest.entryFile);
    errors.push(...lint.errors);
    const warnings = [...lint.warnings];
    if (parsed.uiCode !== undefined && manifest.uiEntryFile && loaderFor(manifest.uiEntryFile)) {
      const uiLint = lintAutomationCode(parsed.uiCode, manifest.uiEntryFile);
      errors.push(...uiLint.errors);
    }
    if (errors.length) throw new HelmError("bad_request", `automation ${manifest.id} has syntax errors: ${errors.join("; ")}`, { errors, warnings });

    const dir = this.automationDir(manifest.scope, manifest.id);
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
    const commitSha = this.commit(repo, [relative(repo, dir) || "."], `${fromMesh ? "chore(automation): sync" : "feat(automation): save"} ${manifest.id}`);
    const source = this.readFrom(manifest.scope, manifest.id) as AutomationSource;
    return { source, warnings, ...(commitSha ? { commitSha } : {}) };
  }

  /** Delete a personal automation (shared automations are managed in the org repo). */
  delete(id: string): boolean {
    const deleted = this.removePersonal(id);
    if (deleted) this.publishTombstone(id);
    return deleted;
  }

  private removePersonal(id: string, message = `feat(automation): delete ${id}`): boolean {
    AutomationIdSchema.parse(id);
    const dir = join(this.personalDir, id);
    if (!existsSync(join(dir, MANIFEST_FILE))) {
      if (this.readFrom("shared", id)) throw new HelmError("forbidden", `automation ${id} is shared; remove it from the org repo instead`);
      return false;
    }
    rmSync(dir, { recursive: true, force: true });
    this.commit(this.root, [relative(this.root, dir)], message);
    return true;
  }

  toggle(id: string, enabled: boolean): AutomationManifest {
    const source = this.require(id);
    if (source.manifest.enabled === enabled) return source.manifest;
    const manifest = AutomationManifestSchema.parse({ ...source.manifest, enabled, updatedAt: this.now() });
    const dir = this.automationDir(manifest.scope, id);
    writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    const repo = manifest.scope === "shared" ? this.sharedDir : this.root;
    this.commit(repo, [relative(repo, dir)], `feat(automation): ${enabled ? "enable" : "disable"} ${id}`);
    if (manifest.scope === "personal") this.publishPersonal(id);
    return manifest;
  }

  /**
   * Move a personal automation into the shared org directory (scope `shared`) and commit it there.
   * With `hubSync`, the shared repo is pushed to the org remote right away.
   */
  /** Every file of a personal automation with the hash of what is in it: all of them are published. */
  fileHashes(id: string): Record<string, string> {
    const dir = join(this.personalDir, id);
    const hashes: Record<string, string> = {};
    if (!AutomationIdSchema.safeParse(id).success || !existsSync(dir)) return hashes;
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isDirectory()) continue;
      const content = entry.isSymbolicLink() ? `-> ${readlinkSync(path)}` : entry.isFile() ? readFileSync(path) : "";
      hashes[relative(dir, path)] = createHash("sha256").update(content).digest("hex");
    }
    return hashes;
  }

  publishToShared(id: string, hubSync?: AutomationHubSync, message?: string): Promise<{ manifest: AutomationManifest; commitSha?: string; pushed: boolean; error?: string }> {
    return this.enqueueGit(() => this.publishToSharedNow(id, hubSync, message));
  }

  private async publishToSharedNow(id: string, hubSync?: AutomationHubSync, message?: string): Promise<{ manifest: AutomationManifest; commitSha?: string; pushed: boolean; error?: string }> {
    // Before anything moves: the Hub would not take it, as a shared automation runs on everybody's computers.
    if (hubSync && hubSync.identity.role !== "admin") throw new HelmError("forbidden", "Only a Hub admin can share an automation with the team. Ask one to publish it.");
    const source = this.readFrom("personal", id);
    if (!source) {
      const shared = this.readFrom("shared", id);
      if (shared) return { manifest: shared.manifest, commitSha: this.head(this.sharedDir), pushed: false };
      throw new HelmError("not_found", `personal automation not found: ${id}`);
    }
    const from = join(this.personalDir, id);
    const to = join(this.sharedDir, id);
    this.ensureRepo(this.sharedDir);
    if (hubSync) await this.pullRepo(this.sharedDir, hubSync.identity.gitOrgRepoUrl, hubSync, false);
    // The personal copy may have moved while the pull was in flight.
    if (!existsSync(join(from, MANIFEST_FILE))) throw new HelmError("not_found", `personal automation not found: ${id}`);
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
    const manifest = AutomationManifestSchema.parse({ ...source.manifest, scope: "shared", updatedAt: this.now() });
    writeFileSync(join(to, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    const commitSha = this.commit(this.sharedDir, [id], message ?? `feat(automation): publish ${id}`);
    rmSync(from, { recursive: true, force: true });
    this.commit(this.root, [relative(this.root, from)], `feat(automation): move ${id} to shared`);
    // No longer personal on any pod: the shared copy travels through the org repo.
    this.publishTombstone(id);
    let pushed = false;
    let error: string | undefined;
    if (hubSync?.identity.gitOrgRepoUrl) {
      const push = await this.pushRepo(this.sharedDir, hubSync.identity.gitOrgRepoUrl, hubSync);
      pushed = push.ok;
      if (!push.ok) error = push.error;
    }
    return { manifest, ...(commitSha ? { commitSha } : {}), pushed, ...(error ? { error } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Mesh replication (personal automations only)
  // ---------------------------------------------------------------------------

  /** The replicated record of a personal automation, or null when there is none. */
  exportMeshRecord(id: string): AutomationMeshRecord | null {
    if (!AutomationIdSchema.safeParse(id).success) return null;
    const source = this.readFrom("personal", id);
    if (!source) return null;
    return AutomationMeshRecordSchema.parse({
      kind: "automation",
      id,
      manifest: source.manifest,
      code: source.code,
      ...(source.uiCode !== undefined ? { uiCode: source.uiCode } : {}),
      updatedAt: source.manifest.updatedAt ?? source.manifest.createdAt ?? new Date(0).toISOString(),
    });
  }

  private publishPersonal(id: string): void {
    const core = this.opts.core;
    if (!core) return;
    try {
      const record = this.exportMeshRecord(id);
      if (record) putAutomationMeshRecord(core, record);
    } catch (e) {
      this.opts.logger?.warn("automation workspace: mesh publish failed", { id, error: (e as Error).message });
    }
  }

  private publishTombstone(id: string): void {
    const core = this.opts.core;
    if (!core) return;
    try {
      putAutomationMeshRecord(core, { kind: "deleted", id, updatedAt: this.now() });
    } catch (e) {
      this.opts.logger?.warn("automation workspace: mesh publish failed", { id, error: (e as Error).message });
    }
  }

  /**
   * Converge personal automations with the mesh: publish local ones the mesh
   * lacks or holds an older copy of (pre-upgrade automations, Hub Git pulls),
   * then apply newer copies and tombstones from `automations.mesh.*` without
   * re-publishing them.
   */
  reconcilePersonalFromMesh(): { pushed: number; imported: number; deleted: number } {
    const core = this.opts.core;
    const out = { pushed: 0, imported: 0, deleted: 0 };
    if (!core) return out;
    const entries = core.settings.list(AUTOMATIONS_MESH_SETTING_PREFIX);
    const pushed = new Set<string>();
    for (const id of this.idsIn("personal")) {
      const local = this.exportMeshRecord(id);
      if (!local || local.kind !== "automation") continue;
      const remote = parseAutomationMeshRecord(entries[automationMeshKey(id)]);
      if (remote && timeOf(local.updatedAt) <= timeOf(remote.updatedAt)) continue;
      if (putAutomationMeshRecord(core, local)) out.pushed++;
      pushed.add(id);
    }
    for (const [key, value] of Object.entries(entries)) {
      const record = parseAutomationMeshRecord(value);
      if (!record || key !== automationMeshKey(record.id) || pushed.has(record.id)) continue;
      try {
        const local = this.exportMeshRecord(record.id);
        if (record.kind === "deleted") {
          if (!local || timeOf(local.updatedAt) > timeOf(record.updatedAt)) continue;
          if (this.removePersonal(record.id, `chore(automation): sync delete ${record.id}`)) {
            out.deleted++;
          }
          continue;
        }
        if (local) {
          const newer = timeOf(record.updatedAt) > timeOf(local.updatedAt);
          // Same timestamp, different content: the replicated (LWW-converged) copy wins on every pod.
          const tie = timeOf(record.updatedAt) === timeOf(local.updatedAt) && JSON.stringify(local) !== JSON.stringify(record);
          if (!newer && !tie) continue;
        }
        this.write({
          manifest: { ...record.manifest, scope: "personal", updatedAt: record.manifest.updatedAt ?? record.updatedAt },
          code: record.code,
          ...(record.uiCode !== undefined ? { uiCode: record.uiCode } : {}),
        }, true);
        out.imported++;
      } catch (e) {
        this.opts.logger?.warn("automation workspace: could not import automation from mesh", { id: record.id, error: (e as Error).message });
      }
    }
    return out;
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
  syncWithHub(config: HubConfig, apiKey: string, identity: HubIdentity): Promise<AutomationSyncResult> {
    return this.enqueueGit(() => this.syncWithHubNow(config, apiKey, identity));
  }

  private async syncWithHubNow(config: HubConfig, apiKey: string, identity: HubIdentity): Promise<AutomationSyncResult> {
    const sync: AutomationHubSync = { config, apiKey, identity };
    const result: AutomationSyncResult = { ok: true, personal: { pulled: false, pushed: false }, shared: { pulled: false, pushed: false } };
    const notices: string[] = [];
    if (!this.ensureRepo(this.root)) {
      return { ok: false, personal: { pulled: false, pushed: false, error: "git unavailable" }, shared: { pulled: false, pushed: false, error: "git unavailable" } };
    }
    if (identity.gitUserRepoUrl) {
      const pull = await this.pullRepo(this.root, identity.gitUserRepoUrl, sync, true);
      result.personal.pulled = pull.ok;
      if (pull.notices?.length) notices.push(...pull.notices);
      this.exportConfig();
      if (pull.ok) this.commitWorkspaceIgnoreIfNeeded();
      const push = pull.ok ? await this.pushRepo(this.root, identity.gitUserRepoUrl, sync) : { ok: false, error: pull.error };
      result.personal.pushed = push.ok;
      if (!push.ok) result.personal.error = push.error;
    } else {
      this.exportConfig();
    }
    if (identity.gitOrgRepoUrl) {
      this.ensureRepo(this.sharedDir);
      const pull = await this.pullRepo(this.sharedDir, identity.gitOrgRepoUrl, sync, false);
      result.shared.pulled = pull.ok;
      if (pull.notices?.length) notices.push(...pull.notices);
      // Only an admin's changes go to the team; the Hub takes no others.
      const push = pull.ok && identity.role === "admin" ? await this.pushRepo(this.sharedDir, identity.gitOrgRepoUrl, sync) : pull;
      result.shared.pushed = push.ok && identity.role === "admin";
      if (!push.ok) result.shared.error = push.error;
    }
    result.ok = !result.personal.error && !result.shared.error;
    if (notices.length) {
      result.notices = notices;
      for (const notice of notices) this.opts.onNotice?.(notice);
    }
    return result;
  }

  /** Keep `.gitignore` tracked once the workspace repo has a history so it never blocks future merges. */
  private commitWorkspaceIgnoreIfNeeded(): void {
    const ignore = join(this.root, ".gitignore");
    if (!existsSync(ignore) || !this.head(this.root)) return;
    const status = this.run(["status", "--porcelain", "--", ".gitignore"], this.root);
    if (status.ok && status.stdout.trim()) this.commit(this.root, [".gitignore"], "chore(automations): track workspace .gitignore");
  }

  private authEnv(sync: AutomationHubSync): Record<string, string> {
    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${sync.apiKey}`,
    };
  }

  private blobOid(repo: string, relPath: string): string | undefined {
    const res = this.run(["hash-object", "--", relPath], repo);
    return res.ok ? res.stdout.trim() : undefined;
  }

  /**
   * Clear working-tree collisions before checking out or merging `refs/remotes/hub/main`:
   * - Untouched Helm files (`.gitignore` with only `automations/shared/`, `config/helm-config.json`) give way.
   * - User-edited `.gitignore` lines are remembered so they can be merged after the pull.
   * - Files identical to the remote copy give way silently.
   * - Any other user file or directory that collides with the remote is preserved at a `.local` sibling path and reported.
   */
  private prepareWorkingTreeForPull(
    repo: string,
    remoteRef: string,
    isRoot: boolean,
    hasHead: boolean,
  ): { savedIgnoreLines?: string[]; notices: string[]; remoteFiles: Map<string, string> } {
    const notices: string[] = [];
    const tree = this.run(["ls-tree", "-r", "-z", remoteRef], repo);
    const { files: remoteFiles, dirs: remoteDirs } = tree.ok ? parseLsTreeZ(tree.stdout) : { files: new Map<string, string>(), dirs: new Set<string>() };
    const status = this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo);
    if (!status.ok || !status.stdout) return { notices, remoteFiles };

    const reserved = new Set<string>(remoteFiles.keys());
    const movedDirs = new Set<string>();
    let savedIgnoreLines: string[] | undefined;
    const scopeLabel = isRoot ? "personal automations" : "shared automations";

    // On a repo with an existing HEAD, tracked files modified locally only block merge if remote also changed them.
    let changedByRemote: Set<string> | undefined;
    if (hasHead) {
      const diff = this.run(["diff", "--name-only", "-z", "HEAD", remoteRef], repo);
      if (diff.ok) changedByRemote = new Set(diff.stdout.split("\0").filter(Boolean));
    }

    for (const { xy, path } of parseStatusZ(status.stdout)) {
      const untracked = xy === "??";
      if (!untracked && hasHead && changedByRemote && !changedByRemote.has(path) && !remoteDirs.has(path)) continue;

      // File/directory prefix collision: remote has a regular file at an ancestor of this local path.
      const blockingAncestor = dirAncestors(path).find((anc) => remoteFiles.has(anc));
      if (blockingAncestor) {
        if (!movedDirs.has(blockingAncestor)) {
          movedDirs.add(blockingAncestor);
          const absAnc = join(repo, blockingAncestor);
          if (existsSync(absAnc)) {
            const backup = conflictCopyPath(repo, blockingAncestor, reserved);
            reserved.add(backup);
            renameSync(absAnc, join(repo, backup));
            notices.push(`Kept your local folder "${blockingAncestor}" as "${backup}" while syncing ${scopeLabel} with Helm Hub.`);
          }
        }
        continue;
      }

      const collides = remoteFiles.has(path) || remoteDirs.has(path);
      if (!collides) continue;
      const abs = join(repo, path);

      // Untouched or user-edited `.gitignore` in the workspace root.
      if (isRoot && path === ".gitignore" && existsSync(abs)) {
        const content = readFileSync(abs, "utf8");
        if (!isUntouchedHelmIgnore(content)) savedIgnoreLines = content.split(/\r?\n/);
        this.yieldPath(repo, path, untracked, hasHead);
        continue;
      }

      // Helm's generated config snapshot is rewritten by `exportConfig()` right after pull.
      if (isRoot && path === CONFIG_SNAPSHOT_PATH && untracked) {
        this.yieldPath(repo, path, true, hasHead);
        continue;
      }

      // Byte-for-byte identical to the remote file: nothing would be lost.
      const remoteOid = remoteFiles.get(path);
      if (remoteOid && existsSync(abs) && this.blobOid(repo, path) === remoteOid) {
        this.yieldPath(repo, path, untracked, hasHead);
        continue;
      }

      // Preserve the person's file next to the synced copy so nothing is ever lost.
      if (existsSync(abs)) {
        const backup = conflictCopyPath(repo, path, reserved);
        reserved.add(backup);
        mkdirSync(dirname(join(repo, backup)), { recursive: true });
        if (untracked) renameSync(abs, join(repo, backup));
        else {
          cpSync(abs, join(repo, backup), { recursive: true });
          this.yieldPath(repo, path, false, hasHead);
        }
        notices.push(`Kept your local "${path}" as "${backup}" while syncing ${scopeLabel} with Helm Hub.`);
      } else {
        this.yieldPath(repo, path, untracked, hasHead);
      }
    }

    return { ...(savedIgnoreLines ? { savedIgnoreLines } : {}), notices, remoteFiles };
  }

  /** Clear `path` from the working tree (and index if staged) so checkout / merge can write the remote version. */
  private yieldPath(repo: string, path: string, untracked: boolean, hasHead: boolean): void {
    const abs = join(repo, path);
    if (untracked) {
      rmSync(abs, { recursive: true, force: true });
      return;
    }
    if (hasHead) {
      this.run(["reset", "-q", "HEAD", "--", path], repo);
      const tracked = this.run(["ls-files", "--error-unmatch", "--", path], repo).ok;
      if (tracked) this.run(["checkout", "-q", "--", path], repo);
      else rmSync(abs, { recursive: true, force: true });
    } else {
      this.run(["rm", "-q", "-f", "--cached", "--", path], repo);
      rmSync(abs, { recursive: true, force: true });
    }
  }

  /**
   * Resolve unmerged paths left by `git merge` without losing the person's files:
   * - `config/helm-config.json` keeps local (Helm's own snapshot).
   * - `.gitignore` union-merges local + remote lines and ensures `automations/shared/`.
   * - Any other conflicted file keeps the Hub's copy at `<path>` and preserves the local copy as `<stem>.local<ext>`.
   */
  private resolveMergeConflicts(repo: string, isRoot: boolean, remoteFiles: ReadonlyMap<string, string>): { ok: boolean; notices: string[]; error?: string } {
    const unmerged = this.run(["diff", "--name-only", "--diff-filter=U", "-z"], repo);
    const paths = unmerged.ok ? unmerged.stdout.split("\0").filter(Boolean) : [];
    if (!paths.length) return { ok: false, notices: [], error: "git merge failed" };

    const reserved = new Set<string>(remoteFiles.keys());
    const notices: string[] = [];
    const scopeLabel = isRoot ? "personal automations" : "shared automations";

    for (const path of paths) {
      if (isRoot && path === CONFIG_SNAPSHOT_PATH) {
        this.run(["checkout", "--ours", "--", path], repo);
        this.run(["add", "--", path], repo);
        continue;
      }
      if (isRoot && path === ".gitignore") {
        const ours = this.run(["show", `:2:${path}`], repo);
        const theirs = this.run(["show", `:3:${path}`], repo);
        const merged = mergeIgnoreLines(theirs.ok ? theirs.stdout : "", ours.ok ? ours.stdout.split(/\r?\n/) : [], [WORKSPACE_IGNORE_ENTRY]);
        writeFileSync(join(repo, ".gitignore"), merged.content);
        this.run(["add", "--", ".gitignore"], repo);
        if (merged.addedUserLines.length) {
          notices.push(`Merged your local .gitignore entries with Helm Hub's ${scopeLabel} repository.`);
        }
        continue;
      }
      const oursOid = this.run(["rev-parse", "-q", "--verify", `:2:${path}`], repo);
      const theirsOid = this.run(["rev-parse", "-q", "--verify", `:3:${path}`], repo);
      if (oursOid.ok && theirsOid.ok) {
        if (oursOid.stdout.trim() !== theirsOid.stdout.trim()) {
          this.run(["checkout", "--ours", "--", path], repo);
          const backup = conflictCopyPath(repo, path, reserved);
          reserved.add(backup);
          mkdirSync(dirname(join(repo, backup)), { recursive: true });
          cpSync(join(repo, path), join(repo, backup), { recursive: true });
          notices.push(`Kept your local "${path}" as "${backup}" while syncing ${scopeLabel} with Helm Hub.`);
        }
        this.run(["checkout", "--theirs", "--", path], repo);
        this.run(["add", "--", path], repo);
      } else if (oursOid.ok) {
        this.run(["checkout", "--ours", "--", path], repo);
        this.run(["add", "--", path], repo);
      } else if (theirsOid.ok) {
        this.run(["checkout", "--theirs", "--", path], repo);
        this.run(["add", "--", path], repo);
      }
    }

    const commit = this.run([...GIT_AUTHOR, "commit", "-q", "--no-edit"], repo);
    if (!commit.ok) return { ok: false, notices, error: scrubGitOutput(commit.stderr || commit.stdout || "git merge commit failed") };
    return { ok: true, notices };
  }

  /** Ensure `.gitignore` in the workspace root keeps `automations/shared/` and any saved user lines. */
  private restoreWorkspaceIgnore(savedIgnoreLines: readonly string[] | undefined, notices: string[]): void {
    const file = join(this.root, ".gitignore");
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const merged = mergeIgnoreLines(current, savedIgnoreLines ?? [], [WORKSPACE_IGNORE_ENTRY]);
    if (merged.content !== current) {
      writeFileSync(file, merged.content);
      if (this.head(this.root)) this.commit(this.root, [".gitignore"], "chore(automations): merge workspace .gitignore");
    }
    if (merged.addedUserLines.length) {
      notices.push("Merged your local .gitignore entries with Helm Hub's personal automations repository.");
    }
  }

  /** Fetch `main` from `url` and pull/merge it without losing local user files. An empty remote is fine. */
  private async pullRepo(repo: string, url: string, sync: AutomationHubSync, isRoot: boolean): Promise<{ ok: boolean; error?: string; notices?: string[] }> {
    if (!url) return { ok: true };
    const env = this.authEnv(sync);
    const ls = await this.runRemote(["ls-remote", "--heads", url, BRANCH], repo, env);
    if (!ls.ok) return { ok: false, error: scrubGitOutput(ls.stderr || "git ls-remote failed") };
    if (!ls.stdout.trim()) return { ok: true };
    const remoteRef = `refs/remotes/hub/${BRANCH}`;
    const fetch = await this.runRemote(["fetch", "-q", url, `${BRANCH}:${remoteRef}`], repo, env);
    if (!fetch.ok) return { ok: false, error: scrubGitOutput(fetch.stderr || "git fetch failed") };

    // Repair any interrupted merge left behind by an earlier crash or failed sync.
    if (existsSync(join(repo, ".git", "MERGE_HEAD"))) this.run(["merge", "--abort"], repo);

    const hasHead = !!this.head(repo);
    const { savedIgnoreLines, notices, remoteFiles } = this.prepareWorkingTreeForPull(repo, remoteRef, isRoot, hasHead);

    if (!hasHead) {
      const checkout = this.run(["checkout", "-q", "-B", BRANCH, remoteRef], repo);
      if (!checkout.ok) {
        if (isRoot) this.restoreWorkspaceIgnore(savedIgnoreLines, notices);
        return { ok: false, error: scrubGitOutput(checkout.stderr || checkout.stdout || "git checkout failed") };
      }
      if (isRoot) this.restoreWorkspaceIgnore(savedIgnoreLines, notices);
      return { ok: true, ...(notices.length ? { notices } : {}) };
    }

    if (this.run(["merge-base", "--is-ancestor", remoteRef, "HEAD"], repo).ok) {
      if (isRoot) this.restoreWorkspaceIgnore(savedIgnoreLines, notices);
      return { ok: true, ...(notices.length ? { notices } : {}) };
    }

    const merge = this.run(
      [...GIT_AUTHOR, "merge", "-q", "--no-edit", "--allow-unrelated-histories", remoteRef],
      repo,
    );
    if (!merge.ok) {
      const resolved = this.resolveMergeConflicts(repo, isRoot, remoteFiles);
      if (!resolved.ok) {
        this.run(["merge", "--abort"], repo);
        if (isRoot) this.restoreWorkspaceIgnore(savedIgnoreLines, notices);
        return { ok: false, error: scrubGitOutput(merge.stderr || merge.stdout || resolved.error || "git merge failed") };
      }
      notices.push(...resolved.notices);
    }

    if (isRoot) this.restoreWorkspaceIgnore(savedIgnoreLines, notices);
    return { ok: true, ...(notices.length ? { notices } : {}) };
  }

  private async pushRepo(repo: string, url: string, sync: AutomationHubSync): Promise<{ ok: boolean; error?: string }> {
    if (!url || !this.head(repo)) return { ok: true };
    const push = await this.runRemote(["push", "-q", url, `HEAD:refs/heads/${BRANCH}`], repo, this.authEnv(sync));
    return push.ok ? { ok: true } : { ok: false, error: scrubGitOutput(push.stderr || "git push failed") };
  }
}
