import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AppCapabilitiesSummary,
  type AppDoc,
  AppDocSchema,
  AppIdSchema,
  type ComponentId,
  HubAppIdSchema,
  type HubAppPartRecall,
  HubAppPartRecallSchema,
  type HubUserRole,
  MAX_APPROVAL_IMAGE_BYTES,
  type NormalizedConnectionCap,
  type NormalizedWriteActionCap,
  canonicalAppDoc,
  canonicalAppJson,
  canonicalJson,
  changes,
  extractHubCompanyIconHash,
  extractHubImageHash,
  findLocalOnlyAppFields,
  findAddressSecretsInText,
  findLockedChanges,
  hashAppDoc,
  inferHubAppPartRecallKind,
  prettyCanonicalJson,
  refuseAddressSecrets,
  sha256Hex,
  staticCheckApp,
  summarizeAppCapabilities,
} from "@helm/protocol";
import { isAdmin, isEditor, type Principal } from "./auth";
import { withRepoLock, type HubContext } from "./context";
import {
  newHubId,
  nowIso,
  type HubAppApprovalRecord,
  type HubAppAudience,
  type HubAppRecord,
  type HubAppReleaseRecord,
  type HubUser,
} from "./db";
import { readSafeImageBlob, storeSafeImageBlob } from "./image-blobs";
import {
  INTERNAL_REF_PREFIX,
  cleanStaleGitRepoArtifacts,
  listGitLockFiles,
  listStrayInternalRefs,
} from "./repo-hygiene";

export { summarizeAppCapabilities, type AppCapabilitiesSummary, type NormalizedConnectionCap, type NormalizedWriteActionCap };

/**
 * Per-app Git repository engine (`/git/apps/<id>.git`), `pre-receive` validation hook,
 * capability/risk analyzer, and crash-safe Git -> SQLite reconciler.
 *
 * Truth model:
 * - Bare Git repo holds immutable release snapshots (`refs/heads/main` fast-forward only,
 *   protected tags `r<N>`, unapproved submissions on `refs/pending/<approvalId>`).
 * - SQLite (`hub_apps`, `hub_releases`, `hub_release_docs`, `hub_app_approvals`) is the
 *   fast query index keyed by `(commit_sha, canonicalDocHash)`.
 * - Every mutation acquires `withRepoLock(ctx, "app:" + appId)`.
 */

export const ZERO_OID = "0000000000000000000000000000000000000000";

export const APP_REPO_LIMITS = {
  maxFiles: 200,
  maxFileBytes: 1 * 1024 * 1024,
  maxTotalBytes: 5 * 1024 * 1024,
  maxPushBodyBytes: 10 * 1024 * 1024,
  maxScreenshots: 6,
  maxScreenshotChars: 512 * 1024,
} as const;

export const appRepoPath = (ctx: HubContext, appId: string): string => join(ctx.reposDir, "apps", `${appId}.git`);

export function gitBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: "/nonexistent",
  };
  // Preserve Git's receive-pack quarantine object dirs when running inside `hooks/pre-receive`.
  for (const key of ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_QUARANTINE_PATH"] as const) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  return env;
}

export function gitRun(
  repoPath: string,
  args: string[],
  opts: { input?: string | Uint8Array; allowFail?: boolean } = {},
): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", "-C", repoPath, ...args], {
    stdin: opts.input !== undefined ? (typeof opts.input === "string" ? Buffer.from(opts.input, "utf8") : opts.input) : undefined,
    stdout: "pipe",
    stderr: "pipe",
    env: gitBaseEnv(),
  });
  const stdout = proc.stdout.toString("utf8");
  const stderr = proc.stderr.toString("utf8");
  if (proc.exitCode !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${stderr.trim() || stdout.trim()}`);
  }
  return { exitCode: proc.exitCode, stdout, stderr };
}

/**
 * Fast ref OID lookup without spawning git (reads loose ref or `packed-refs`).
 * Returns null if the ref does not exist.
 */
export function readRefOidFast(repoPath: string, refName: string): string | null {
  const loosePath = join(repoPath, refName);
  if (existsSync(loosePath)) {
    const raw = readFileSync(loosePath, "utf8").trim();
    if (/^[0-9a-f]{40,64}$/.test(raw)) return raw;
    if (raw.startsWith("ref: ")) return readRefOidFast(repoPath, raw.slice(5).trim());
  }
  const packedPath = join(repoPath, "packed-refs");
  if (existsSync(packedPath)) {
    const content = readFileSync(packedPath, "utf8");
    for (const line of content.split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      if (line.slice(space + 1).trim() === refName) {
        const oid = line.slice(0, space).trim();
        if (/^[0-9a-f]{40,64}$/.test(oid)) return oid;
      }
    }
  }
  return null;
}

/** Initialize a bare git repo (recovering from any partial init/kill) and install our `pre-receive` validation hook. */
export function ensureHookedBareRepo(repoPath: string): void {
  cleanStaleGitRepoArtifacts(repoPath);

  const headPath = join(repoPath, "HEAD");
  const objectsPath = join(repoPath, "objects");
  const configPath = join(repoPath, "config");
  const headValid = existsSync(headPath) && readFileSync(headPath, "utf8").trim().length > 0;
  if (!headValid || !existsSync(objectsPath) || !existsSync(configPath)) {
    mkdirSync(dirname(repoPath), { recursive: true });
    const init = Bun.spawnSync(["git", "init", "--bare", "--quiet", "--initial-branch=main", repoPath], {
      stdout: "ignore",
      stderr: "pipe",
      env: gitBaseEnv(),
    });
    if (init.exitCode !== 0) {
      throw new Error(`git init --bare failed: ${init.stderr.toString("utf8").trim()}`);
    }
  }
  const cfgText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  if (!/receivepack\s*=\s*true/i.test(cfgText)) gitRun(repoPath, ["config", "http.receivepack", "true"]);
  if (!/denyDeletes\s*=\s*false/i.test(cfgText)) gitRun(repoPath, ["config", "receive.denyDeletes", "false"]);
  if (!/denyNonFastForwards\s*=\s*false/i.test(cfgText)) gitRun(repoPath, ["config", "receive.denyNonFastForwards", "false"]);

  const hookDir = join(repoPath, "hooks");
  mkdirSync(hookDir, { recursive: true });
  const hookPath = join(hookDir, "pre-receive");
  const script = `#!/bin/sh\nexec "\${HELM_GIT_HOOK_BUN}" "\${HELM_GIT_HOOK_SCRIPT}"\n`;
  if (!existsSync(hookPath) || readFileSync(hookPath, "utf8") !== script) {
    const tmpHook = join(hookDir, `pre-receive.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmpHook, script, { mode: 0o755 });
      chmodSync(tmpHook, 0o755);
      renameSync(tmpHook, hookPath);
    } finally {
      if (existsSync(tmpHook)) rmSync(tmpHook, { force: true });
    }
  }
}

export const gitHookScriptPath = (): string => join(import.meta.dir, "apps-git.ts");

// ---------------------------------------------------------------------------
// Secret scanning for raw text files (`README.md`, `CHANGES.md`, `code/*`, `setup.json`)
// ---------------------------------------------------------------------------

const RAW_SECRET_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "private key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "API key", re: /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|pk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,})\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "Helm Hub key", re: /\bhka?_[A-Za-z0-9_-]{16,}\b/ },
  { name: "Bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/ },
  { name: "Basic auth credential", re: /\bBasic\s+[A-Za-z0-9+/=]{12,}\b/ },
  { name: "JWT token", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
];

export function scanRawTextForSecrets(text: string, path: string): string[] {
  const found: string[] = [];
  for (const pat of RAW_SECRET_PATTERNS) {
    if (pat.re.test(text)) {
      found.push(`Remove embedded ${pat.name} in ${path}.`);
    }
  }
  for (const urlErr of findAddressSecretsInText(text, path)) {
    found.push(urlErr);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Hub commit sealing (HMAC-SHA256 keyed by Hub DB secret, bound to repo identity)
// ---------------------------------------------------------------------------

export type CommitSealScope = { kind: "app"; appId: string } | { kind: "setup" };

const COMMIT_SEAL_KEY_SETTING = "hub_commit_seal_key_v1";
const SEAL_STAGING_REF_PREFIX = `${INTERNAL_REF_PREFIX}seal-staging-`;

export function formatCommitSealScope(scope: CommitSealScope): string {
  return scope.kind === "setup" ? "setup" : `app:${scope.appId}`;
}

/** Infer the canonical seal scope from a bare repository path (`.../setup.git` or `.../apps/<id>.git`). */
export function inferCommitSealScopeFromRepoPath(repoPath: string): CommitSealScope | null {
  const normalized = repoPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.endsWith("/setup.git") || normalized === "setup.git") {
    return { kind: "setup" };
  }
  const appMatch = /(?:^|\/)apps\/([^/]+)\.git$/.exec(normalized);
  if (appMatch?.[1] && HubAppIdSchema.safeParse(appMatch[1]).success) {
    return { kind: "app", appId: appMatch[1] };
  }
  return null;
}

export function getCommitSealKey(ctx: HubContext): string {
  const existing = ctx.store.getSetting<string>(COMMIT_SEAL_KEY_SETTING);
  if (existing && typeof existing.value === "string" && existing.value.length >= 32) {
    return existing.value;
  }
  const generated = randomBytes(32).toString("hex");
  ctx.store.setSetting(COMMIT_SEAL_KEY_SETTING, generated);
  return generated;
}

export function extractHelmTrailerLines(body: string): { lines: string[]; seal: string | null } {
  const lines: string[] = [];
  let seal: string | null = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("Helm-")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key === "Helm-Seal") {
      seal = val;
    } else {
      lines.push(`${key}: ${val}`);
    }
  }
  return { lines, seal };
}

export function computeCommitSeal(
  sealKey: string,
  scope: CommitSealScope,
  treeOid: string,
  parentOids: readonly string[],
  helmLines: readonly string[],
): string {
  const payload = [
    "v2",
    `scope:${formatCommitSealScope(scope)}`,
    `tree:${treeOid}`,
    `parents:${parentOids.join(" ")}`,
    ...helmLines,
  ].join("\n");
  return `v2:${createHmac("sha256", sealKey).update(payload, "utf8").digest("hex")}`;
}

export function verifyCommitSeal(
  sealKey: string,
  scope: CommitSealScope,
  treeOid: string,
  parentOids: readonly string[],
  body: string,
): boolean {
  const { lines, seal } = extractHelmTrailerLines(body);
  if (!seal || lines.length === 0) return false;
  const expected = computeCommitSeal(sealKey, scope, treeOid, parentOids, lines);
  const a = Buffer.from(seal, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Fast-import commit writer (atomic, zero working tree, optional Hub seal)
// ---------------------------------------------------------------------------

export interface FastImportCommitInput {
  ref: string;
  parentOid?: string | null;
  files: ReadonlyMap<string, string>;
  authorName: string;
  authorEmail: string;
  message: string;
  tag?: string;
  timestampSec?: number;
  /** When provided, seals the commit over (repo scope, tree, parents, Helm-* lines) with `Helm-Seal`. */
  sealKey?: string;
  /** Repository identity bound into the seal (inferred from `repoPath` when omitted). */
  sealScope?: CommitSealScope;
}

const sanitizeGitIdent = (s: string, fallback: string): string => {
  const cleaned = s.replace(/[\r\n<>]/g, "").trim();
  return cleaned || fallback;
};

/**
 * Write a complete commit (and optional lightweight tag) directly to a bare repository
 * via `git fast-import --quiet`. When `sealKey` is set, computes an HMAC seal over
 * `(repo scope, tree, parents, Helm-* lines)` and writes the sealed commit atomically to `ref`.
 */
export function commitFilesFastImport(repoPath: string, input: FastImportCommitInput): string {
  // Clear any unheld stale lock or leftover staging ref left by a prior crash before writing.
  cleanStaleGitRepoArtifacts(repoPath);

  const ts = input.timestampSec ?? Math.floor(Date.now() / 1000);
  const name = sanitizeGitIdent(input.authorName, "Helm Hub");
  const email = sanitizeGitIdent(input.authorEmail, "hub@helm.local");
  const baseMsg = input.message.endsWith("\n") ? input.message : `${input.message}\n`;
  const stagingRef = input.sealKey ? `${SEAL_STAGING_REF_PREFIX}${process.pid}-${randomBytes(8).toString("hex")}` : null;
  const targetRef = stagingRef ?? input.ref;
  const msgBytes = Buffer.from(baseMsg, "utf8");

  const chunks: Buffer[] = [];
  chunks.push(Buffer.from(`commit ${targetRef}\n`, "utf8"));
  chunks.push(Buffer.from("mark :1\n", "utf8"));
  chunks.push(Buffer.from(`author ${name} <${email}> ${ts} +0000\n`, "utf8"));
  chunks.push(Buffer.from(`committer ${name} <${email}> ${ts} +0000\n`, "utf8"));
  chunks.push(Buffer.from(`data ${msgBytes.byteLength}\n`, "utf8"));
  chunks.push(msgBytes);
  chunks.push(Buffer.from("\n", "utf8"));
  if (input.parentOid && input.parentOid !== ZERO_OID) {
    chunks.push(Buffer.from(`from ${input.parentOid}\n`, "utf8"));
    chunks.push(Buffer.from("deleteall\n", "utf8"));
  }

  const sortedPaths = [...input.files.keys()].sort();
  for (const path of sortedPaths) {
    const content = Buffer.from(input.files.get(path)!, "utf8");
    chunks.push(Buffer.from(`M 100644 inline ${path}\ndata ${content.byteLength}\n`, "utf8"));
    chunks.push(content);
    chunks.push(Buffer.from("\n", "utf8"));
  }
  if (!stagingRef && input.tag) {
    chunks.push(Buffer.from(`reset refs/tags/${input.tag}\nfrom :1\n`, "utf8"));
  }
  chunks.push(Buffer.from("done\n", "utf8"));

  const payload = Buffer.concat(chunks);
  const fastImportArgs = stagingRef ? ["fast-import", "--quiet", "--done", "--force"] : ["fast-import", "--quiet", "--done"];

  if (!stagingRef) {
    gitRun(repoPath, fastImportArgs, { input: payload });
    const oid = readRefOidFast(repoPath, input.ref);
    if (!oid) throw new Error(`fast-import did not update ${input.ref}`);
    return oid;
  }

  try {
    gitRun(repoPath, fastImportArgs, { input: payload });

    const sealScope = input.sealScope ?? inferCommitSealScopeFromRepoPath(repoPath);
    if (!sealScope) {
      throw new Error(`Cannot seal commit for unknown repository path "${repoPath}".`);
    }

    const stagingOid = readRefOidFast(repoPath, stagingRef);
    if (!stagingOid) throw new Error("fast-import did not create seal staging commit");

    const treeOid = gitRun(repoPath, ["rev-parse", `${stagingOid}^{tree}`]).stdout.trim();
    const parentOids = input.parentOid && input.parentOid !== ZERO_OID ? [input.parentOid] : [];
    const { lines: helmLines } = extractHelmTrailerLines(baseMsg);
    const sealedMessage =
      helmLines.length > 0
        ? `${baseMsg}Helm-Seal: ${computeCommitSeal(input.sealKey!, sealScope, treeOid, parentOids, helmLines)}\n`
        : baseMsg;

    const commitTreeArgs = ["commit-tree", treeOid];
    for (const p of parentOids) commitTreeArgs.push("-p", p);
    const ctProc = Bun.spawnSync(["git", "-C", repoPath, ...commitTreeArgs], {
      stdin: Buffer.from(sealedMessage, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...gitBaseEnv(),
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_AUTHOR_DATE: `${ts} +0000`,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
        GIT_COMMITTER_DATE: `${ts} +0000`,
      },
    });
    if (ctProc.exitCode !== 0) {
      throw new Error(`git commit-tree failed: ${ctProc.stderr.toString("utf8").trim()}`);
    }
    const finalOid = ctProc.stdout.toString("utf8").trim();

    const refUpdates = [`update ${input.ref} ${finalOid}`];
    if (input.tag) refUpdates.push(`update refs/tags/${input.tag} ${finalOid}`);
    refUpdates.push(`delete ${stagingRef}`);
    gitRun(repoPath, ["update-ref", "--stdin"], { input: `${refUpdates.join("\n")}\n` });
    return finalOid;
  } finally {
    if (readRefOidFast(repoPath, stagingRef)) {
      gitRun(repoPath, ["update-ref", "-d", stagingRef], { allowFail: true });
    }
    const internalDir = join(repoPath, "refs", "helm-internal");
    if (existsSync(internalDir) && listStrayInternalRefs(repoPath).length === 0) {
      rmSync(internalDir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Tree inspection & batch blob reader
// ---------------------------------------------------------------------------

export interface GitTreeEntry {
  mode: string;
  type: string;
  oid: string;
  size: number;
  path: string;
}

export function listCommitTree(repoPath: string, commitOid: string): GitTreeEntry[] {
  const res = gitRun(repoPath, ["ls-tree", "-r", "-l", commitOid]);
  const entries: GitTreeEntry[] = [];
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const meta = line.slice(0, tab).trim().split(/\s+/);
    const path = unquoteGitPath(line.slice(tab + 1));
    const mode = meta[0] ?? "";
    const type = meta[1] ?? "";
    const oid = meta[2] ?? "";
    const size = meta[3] === "-" ? 0 : Number.parseInt(meta[3] ?? "0", 10);
    entries.push({ mode, type, oid, size: Number.isFinite(size) ? size : 0, path });
  }
  return entries;
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return raw.slice(1, -1);
  }
}

/** Read multiple git blobs in a single `git cat-file --batch` call. */
export function readBlobsBatch(repoPath: string, oids: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (oids.length === 0) return out;
  const unique = [...new Set(oids)];
  const proc = Bun.spawnSync(["git", "-C", repoPath, "cat-file", "--batch"], {
    stdin: Buffer.from(`${unique.join("\n")}\n`, "utf8"),
    stdout: "pipe",
    stderr: "pipe",
    env: gitBaseEnv(),
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git cat-file --batch failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  const buf = proc.stdout;
  let offset = 0;
  for (const oid of unique) {
    const nl = buf.indexOf(10, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) continue;
    const parts = header.split(" ");
    const size = Number.parseInt(parts[2] ?? "0", 10);
    const body = buf.subarray(offset, offset + size).toString("utf8");
    out.set(oid, body);
    offset += size + 1; // trailing LF after each object
  }
  return out;
}

// ---------------------------------------------------------------------------
// AppDoc <-> Git tree serialization & validation
// ---------------------------------------------------------------------------

const CODE_FILE_RE = /^code\/(cmp_[A-Za-z0-9]{4,40})\.(html|js|css)$/;

export function renderAppReadme(doc: AppDoc, meta: { about?: string }): string {
  const lines: string[] = [`# ${doc.name}`, ""];
  if (meta.about?.trim()) lines.push(meta.about.trim(), "");
  else if (doc.description?.trim()) lines.push(doc.description.trim(), "");
  const pageNames = Object.values(doc.pages).map((p) => `- ${p.name}`);
  if (pageNames.length > 0) lines.push("## Pages", "", ...pageNames, "");
  const conns = Object.entries(doc.connections ?? {}).map(([slot, c]) => `- **${c.name}** (\`${slot}\`): ${c.why}`);
  if (conns.length > 0) lines.push("## Connections", "", ...conns, "");
  return `${lines.join("\n").trimEnd()}\n`;
}

export function prependChangesMd(previous: string | null, releaseNumber: number, words: string, atIso: string): string {
  const header = "# Changes\n\n";
  const date = atIso.slice(0, 10);
  const entry = `## Release ${releaseNumber} (${date})\n\n${words.trim() || "Updated app."}\n`;
  if (!previous || !previous.trim()) return `${header}${entry}`;
  const stripped = previous.startsWith(header) ? previous.slice(header.length) : previous;
  return `${header}${entry}\n${stripped.trimStart()}`;
}

/**
 * Serialize a canonical `AppDoc` into `/git/apps/<id>.git` files:
 * `app.json` (pretty, stable order), `code/<cmpId>.{html,js,css}` for code parts, `README.md`, `CHANGES.md`.
 */
export function serializeAppRepoFiles(
  rawDoc: AppDoc,
  meta: { about: string; release: number; words: string; at: string; previousChangesMd?: string | null },
): { files: Map<string, string>; canonicalDoc: AppDoc; docJson: string; hash: string } {
  const normalizedInput = structuredClone(rawDoc);
  for (const comp of Object.values(normalizedInput.components)) {
    if (comp.type !== "code") continue;
    for (const ext of ["html", "js", "css"] as const) {
      const val = comp[ext];
      if (typeof val === "string" && val.endsWith("\n")) {
        comp[ext] = val.slice(0, -1);
      }
    }
  }
  const canonicalDoc = canonicalAppDoc(normalizedInput);
  const docJson = canonicalAppJson(canonicalDoc);
  const hash = hashAppDoc(canonicalDoc);

  const files = new Map<string, string>();
  const appJsonDoc = structuredClone(canonicalDoc);

  for (const [cid, comp] of Object.entries(appJsonDoc.components)) {
    if (comp.type !== "code") continue;
    if (comp.html !== undefined && comp.html.length > 0) {
      files.set(`code/${cid}.html`, `${comp.html}\n`);
      delete comp.html;
    }
    if (comp.js !== undefined && comp.js.length > 0) {
      files.set(`code/${cid}.js`, `${comp.js}\n`);
      delete comp.js;
    }
    if (comp.css !== undefined && comp.css.length > 0) {
      files.set(`code/${cid}.css`, `${comp.css}\n`);
      delete comp.css;
    }
  }

  files.set("app.json", prettyCanonicalJson(appJsonDoc));
  files.set("README.md", renderAppReadme(canonicalDoc, { about: meta.about }));
  files.set("CHANGES.md", prependChangesMd(meta.previousChangesMd ?? null, meta.release, meta.words, meta.at));

  return { files, canonicalDoc, docJson, hash };
}

export type AppCommitInspection =
  | {
      ok: true;
      doc: AppDoc;
      docJson: string;
      hash: string;
      changesMd: string | null;
    }
  | {
      ok: false;
      errors: string[];
    };

/**
 * Validate a git commit tree in `/git/apps/<id>.git` without checking it out to disk:
 * checks symlinks, submodules, file count, file/total size, allowed layout, secrets,
 * schema validity, and `staticCheckApp`.
 */
export function inspectAndAssembleAppCommit(repoPath: string, commitOid: string): AppCommitInspection {
  let entries: GitTreeEntry[];
  try {
    entries = listCommitTree(repoPath, commitOid);
  } catch (err) {
    return { ok: false, errors: [`Could not read repository tree: ${err instanceof Error ? err.message : String(err)}`] };
  }

  const errors: string[] = [];

  if (entries.length === 0) {
    return { ok: false, errors: ["Repository is empty: app.json is required."] };
  }
  if (entries.length > APP_REPO_LIMITS.maxFiles) {
    return { ok: false, errors: [`Repository has too many files (${entries.length}; maximum is ${APP_REPO_LIMITS.maxFiles}).`] };
  }

  let totalBytes = 0;
  let appJsonEntry: GitTreeEntry | null = null;
  let changesEntry: GitTreeEntry | null = null;
  const codeEntries: { entry: GitTreeEntry; cid: ComponentId; ext: "html" | "js" | "css" }[] = [];
  const textEntriesToRead: GitTreeEntry[] = [];

  for (const e of entries) {
    if (e.mode === "120000") {
      errors.push(`Symlinks are not allowed in app repositories: ${e.path}`);
      continue;
    }
    if (e.mode === "160000" || e.type === "commit") {
      errors.push(`Git submodules are not allowed in app repositories: ${e.path}`);
      continue;
    }
    if (e.path.startsWith("/") || e.path.split("/").includes("..")) {
      errors.push(`Invalid file path: ${e.path}`);
      continue;
    }
    if (e.size > APP_REPO_LIMITS.maxFileBytes) {
      errors.push(`File ${e.path} is too large (${e.size} bytes; maximum is ${APP_REPO_LIMITS.maxFileBytes} bytes).`);
      continue;
    }
    totalBytes += e.size;
    if (totalBytes > APP_REPO_LIMITS.maxTotalBytes) {
      errors.push(`Repository exceeds the ${Math.round(APP_REPO_LIMITS.maxTotalBytes / (1024 * 1024))} MB size limit.`);
      break;
    }

    if (e.path === "app.json") {
      appJsonEntry = e;
      textEntriesToRead.push(e);
    } else if (e.path === "README.md") {
      textEntriesToRead.push(e);
    } else if (e.path === "CHANGES.md") {
      changesEntry = e;
      textEntriesToRead.push(e);
    } else {
      const m = CODE_FILE_RE.exec(e.path);
      if (!m) {
        errors.push(`Unsupported file in app repository: ${e.path}. Only app.json, README.md, CHANGES.md, and code/<componentId>.{html,js,css} are allowed.`);
      } else {
        codeEntries.push({ entry: e, cid: m[1] as ComponentId, ext: m[2] as "html" | "js" | "css" });
        textEntriesToRead.push(e);
      }
    }
  }

  if (!appJsonEntry) errors.push("app.json is required at the repository root.");
  if (errors.length > 0) return { ok: false, errors };

  const blobs = readBlobsBatch(repoPath, textEntriesToRead.map((e) => e.oid));

  // Scan all files for leaked secrets before parsing.
  for (const e of textEntriesToRead) {
    const content = blobs.get(e.oid) ?? "";
    if (content.includes("\0")) {
      errors.push(`Binary file is not allowed: ${e.path}`);
      continue;
    }
    for (const secretErr of scanRawTextForSecrets(content, e.path)) {
      errors.push(secretErr);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const rawAppJson = blobs.get(appJsonEntry!.oid) ?? "";
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawAppJson);
  } catch (err) {
    return { ok: false, errors: [`app.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }

  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return { ok: false, errors: ["app.json must contain a JSON object."] };
  }

  const localOnlyErrors = findLocalOnlyAppFields(parsedRaw);
  if (localOnlyErrors.length > 0) {
    return { ok: false, errors: localOnlyErrors };
  }
  if (/"(?:keptFrom|recordedAnswer)"\s*:/.test(rawAppJson)) {
    return { ok: false, errors: ["app.json contains local-only provenance fields that cannot be shared."] };
  }

  const docObj = structuredClone(parsedRaw) as Record<string, unknown>;
  const components = (docObj.components && typeof docObj.components === "object" && !Array.isArray(docObj.components)
    ? docObj.components
    : {}) as Record<string, Record<string, unknown>>;

  for (const { entry, cid, ext } of codeEntries) {
    const comp = components[cid];
    if (!comp || comp.type !== "code") {
      errors.push(`${entry.path} does not match any code component "${cid}" in app.json.`);
      continue;
    }
    const content = blobs.get(entry.oid) ?? "";
    // Preserve exact content (strip the single trailing newline we add only if needed? Keep trimmed end-newline consistent).
    comp[ext] = content.endsWith("\n") ? content.slice(0, -1) : content;
  }
  if (errors.length > 0) return { ok: false, errors };

  const schemaRes = AppDocSchema.safeParse(docObj);
  if (!schemaRes.success) {
    return {
      ok: false,
      errors: schemaRes.error.issues.map((i) => (i.path.length ? `app.json (${i.path.join(".")}): ${i.message}` : `app.json: ${i.message}`)),
    };
  }

  const check = staticCheckApp(schemaRes.data);
  if (!check.ok) {
    return { ok: false, errors: check.oneLineIssues.length > 0 ? check.oneLineIssues : ["App failed static validation."] };
  }

  const doc = canonicalAppDoc(schemaRes.data);
  const docJson = canonicalAppJson(doc);
  const hash = hashAppDoc(doc);
  const changesMd = changesEntry ? (blobs.get(changesEntry.oid) ?? null) : null;
  return { ok: true, doc, docJson, hash, changesMd };
}

// ---------------------------------------------------------------------------
// Capability & risk analysis for sharing / approvals
// (`summarizeAppCapabilities` lives in `@helm/protocol`)
// ---------------------------------------------------------------------------

/**
 * Describe any added or changed script query between `previousDoc` and `nextDoc`.
 * First scripts and changed scripts ALWAYS require admin approval (trusted author or not).
 */
export function describeScriptChanges(previousDoc: AppDoc | null, nextDoc: AppDoc): string[] {
  const prev = previousDoc ? summarizeAppCapabilities(previousDoc) : null;
  const next = summarizeAppCapabilities(nextDoc);
  const reasons: string[] = [];
  for (const [qid, nextScript] of [...next.scriptQueries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const prevScript = prev?.scriptQueries.get(qid);
    if (!prevScript) {
      reasons.push(`Adds script "${nextScript.automationId}".`);
    } else if (prevScript.sig !== nextScript.sig) {
      reasons.push(`Changes script "${nextScript.automationId}".`);
    }
  }
  return reasons;
}

/**
 * Describe every capability change that requires admin approval even from a trusted author,
 * returning one plain-English sentence per change (using normalized values, never glued strings).
 */
export function describeRiskyChanges(previousDoc: AppDoc | null, nextDoc: AppDoc): string[] {
  const prev = previousDoc ? summarizeAppCapabilities(previousDoc) : null;
  const next = summarizeAppCapabilities(nextDoc);
  const reasons: string[] = [];

  // 1. Connections: any new connection (reading or writing), any changed address/template/command, any stdio command.
  for (const [slot, nextConn] of [...next.connections.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const prevConn = prev?.connections.get(slot);
    if (!prevConn) {
      if (nextConn.isStdio) {
        reasons.push(`Adds a local stdio command connection "${nextConn.name}".`);
      } else {
        reasons.push(`Adds a new connection "${nextConn.name}" (${nextConn.displayTarget}).`);
      }
      continue;
    }
    const urlChanged = prevConn.url !== nextConn.url;
    const templateChanged = prevConn.template !== nextConn.template;
    const stdioChanged = prevConn.isStdio !== nextConn.isStdio;
    if (urlChanged || templateChanged || stdioChanged) {
      if (nextConn.isStdio) {
        reasons.push(`Changes connection "${nextConn.name}" to use a local stdio command (${nextConn.displayTarget}).`);
      } else {
        reasons.push(`Changes where connection "${nextConn.name}" points (from ${prevConn.displayTarget} to ${nextConn.displayTarget}).`);
      }
    }
  }

  // 2. Script sources: any new or changed script.
  reasons.push(...describeScriptChanges(previousDoc, nextDoc));

  // 3. Write actions: new write action, changed connection/tool, changed fixed arguments, or weaker confirmation.
  for (const [key, nextAct] of [...next.writeActions.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const prevAct = prev?.writeActions.get(key);
    if (!prevAct) {
      reasons.push(`Adds a new write action "${nextAct.label}" (${nextAct.connection}.${nextAct.tool}).`);
      continue;
    }
    if (prevAct.connection !== nextAct.connection || prevAct.tool !== nextAct.tool) {
      reasons.push(
        `Changes write action "${nextAct.label}" from ${prevAct.connection}.${prevAct.tool} to ${nextAct.connection}.${nextAct.tool}.`,
      );
    }
    if (prevAct.fixedArgsJson !== nextAct.fixedArgsJson) {
      reasons.push(`Changes fixed arguments on write action "${nextAct.label}" (${nextAct.connection}.${nextAct.tool}).`);
    }
    if (nextAct.confirmLevel < prevAct.confirmLevel) {
      reasons.push(`Weakens confirmation on write action "${nextAct.label}" (${nextAct.connection}.${nextAct.tool}).`);
    }
  }

  // 4. First code part: adding the app's first custom code part requires approval (edits inside an existing one go live).
  if (next.codePartIds.size > 0 && (!prev || prev.codePartIds.size === 0)) {
    reasons.push("Adds the app's first custom code part.");
  }

  return reasons;
}

/**
 * Determine whether a share requires admin approval.
 * - Admins (on own device, never cloud container) publish live immediately.
 * - A first script or a changed script ALWAYS requires an admin, whether the author
 *   is an editor, trusted author, or person.
 * - Editors publish non-script releases live immediately.
 * - Non-editors require admin approval UNLESS `authorUser.trustedAppAuthor` is true
 *   AND the release has no risky capability changes (new connection, changed connection
 *   address/template/command, new/changed script, new write action, changed write tool
 *   or fixed arguments, weaker confirmation, or first code part).
 */
export function detectApprovalRequirement(
  principal: Principal,
  authorUser: HubUser | null,
  previousDoc: AppDoc | null,
  nextDoc: AppDoc,
  opts: { previousAudience?: HubAppAudience | null; nextAudience?: HubAppAudience } = {},
): string | null {
  if (isAdmin(principal)) return null;

  const scriptReasons = describeScriptChanges(previousDoc, nextDoc);
  if (scriptReasons.length > 0 && isEditor(principal)) {
    return `${scriptReasons.join(" ")} Adding or changing a script always requires admin approval.`;
  }

  if (isEditor(principal)) return null;

  const reasons: string[] = [];
  // Who gets an app is a right of editors/admins: a person's change of audience
  // (especially to everybody) always waits for admin approval, trusted or not.
  if (opts.nextAudience === "everybody" && opts.previousAudience !== "everybody") {
    reasons.push("Changes who gets this app to everybody (requires admin approval even for trusted authors).");
  } else if (opts.previousAudience === "everybody" && opts.nextAudience === "opt_in") {
    reasons.push("Changes who gets this app from everybody to optional (requires admin approval even for trusted authors).");
  }
  reasons.push(...describeRiskyChanges(previousDoc, nextDoc));
  if (reasons.length > 0) {
    return reasons.join(" ");
  }

  if (authorUser?.trustedAppAuthor) return null;
  return "Shared by a team member; an admin must approve before everyone can use it.";
}

export function summarizeAppChanges(previousDoc: AppDoc | null, nextDoc: AppDoc): string[] {
  if (!previousDoc) return [`First release of "${nextDoc.name}".`];
  const risky = describeRiskyChanges(previousDoc, nextDoc);
  const diff = changes(previousDoc, nextDoc);
  const lines: string[] = [...risky];
  const seen = new Set(lines);

  for (const ch of diff) {
    if (lines.length >= 25) break;
    // Skip low-level connection/action/code paths already explained in plain sentences above.
    if (
      risky.length > 0 &&
      (ch.path.startsWith("connections.") || ch.path.startsWith("actions."))
    ) {
      continue;
    }
    const target = ch.label ? `"${ch.label}"` : ch.path;
    const where = ch.where ? ` on ${ch.where}` : "";
    const sentence =
      ch.kind === "added"
        ? `Added ${target}${where}.`
        : ch.kind === "removed"
          ? `Removed ${target}${where}.`
          : ch.kind === "moved"
            ? `Moved ${target}${where}.`
            : `Changed ${target}${where}.`;
    if (!seen.has(sentence)) {
      seen.add(sentence);
      lines.push(sentence);
    }
  }

  return lines.length > 0 ? lines : ["No document changes."];
}

// ---------------------------------------------------------------------------
// Commit message trailer encoding / parsing (for crash-safe Git -> DB recovery)
// ---------------------------------------------------------------------------

interface AppCommitTrailers {
  subject: string;
  release?: number;
  words?: string;
  authorId?: string;
  authorName?: string;
  approvedBy?: string;
  audience?: HubAppAudience;
  about?: string;
  icon?: string;
  approvalId?: string;
  rolledBackFrom?: number;
}

const cleanTrailer = (v: string | undefined): string => (v ?? "").replace(/[\r\n]+/g, " ").trim();

export function buildAppCommitMessage(t: AppCommitTrailers): string {
  const lines = [cleanTrailer(t.subject) || "Release app", ""];
  if (t.release !== undefined) lines.push(`Helm-Release: ${t.release}`);
  if (t.words) lines.push(`Helm-Words: ${cleanTrailer(t.words)}`);
  if (t.authorId) lines.push(`Helm-Author-Id: ${cleanTrailer(t.authorId)}`);
  if (t.authorName) lines.push(`Helm-Author-Name: ${cleanTrailer(t.authorName)}`);
  if (t.approvedBy) lines.push(`Helm-Approved-By: ${cleanTrailer(t.approvedBy)}`);
  if (t.audience) lines.push(`Helm-Audience: ${t.audience}`);
  if (t.about) lines.push(`Helm-About: ${cleanTrailer(t.about)}`);
  if (t.icon) lines.push(`Helm-Icon: ${cleanTrailer(t.icon)}`);
  if (t.approvalId) lines.push(`Helm-Approval-Id: ${cleanTrailer(t.approvalId)}`);
  if (t.rolledBackFrom !== undefined) lines.push(`Helm-Rolled-Back-From: ${t.rolledBackFrom}`);
  return `${lines.join("\n")}\n`;
}

export function parseCommitMetadata(
  repoPath: string,
  commitOid: string,
  sealKey?: string,
  sealScope?: CommitSealScope,
): {
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  at: string;
  treeOid: string;
  parentOids: string[];
  sealed: boolean;
  trailers: AppCommitTrailers;
} {
  const sep = "\x1f";
  const res = gitRun(repoPath, ["show", "-s", `--format=%s${sep}%b${sep}%an${sep}%ae${sep}%aI${sep}%T${sep}%P`, commitOid]);
  const [subject = "", body = "", authorName = "", authorEmail = "", at = nowIso(), treeOid = "", parentsRaw = ""] =
    res.stdout.trimEnd().split(sep);
  const parentOids = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
  const effectiveScope = sealScope ?? inferCommitSealScopeFromRepoPath(repoPath);
  const sealed = Boolean(
    sealKey && effectiveScope && treeOid && verifyCommitSeal(sealKey, effectiveScope, treeOid, parentOids, body),
  );
  const trailers: AppCommitTrailers = { subject: subject.trim() };

  // `Helm-*` lines only count when the Hub itself wrote and sealed this commit.
  if (sealed) {
    for (const line of body.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key === "Helm-Release") {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n) && n > 0) trailers.release = n;
      } else if (key === "Helm-Words") trailers.words = val;
      else if (key === "Helm-Author-Id") trailers.authorId = val;
      else if (key === "Helm-Author-Name") trailers.authorName = val;
      else if (key === "Helm-Approved-By") trailers.approvedBy = val;
      else if (key === "Helm-Audience" && (val === "everybody" || val === "opt_in")) trailers.audience = val;
      else if (key === "Helm-About") trailers.about = val;
      else if (key === "Helm-Icon") trailers.icon = val;
      else if (key === "Helm-Approval-Id") trailers.approvalId = val;
      else if (key === "Helm-Rolled-Back-From") {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n) && n > 0) trailers.rolledBackFrom = n;
      }
    }
  }
  return {
    subject: subject.trim(),
    body,
    authorName,
    authorEmail,
    at: at || nowIso(),
    treeOid: treeOid.trim(),
    parentOids,
    sealed,
    trailers,
  };
}

// ---------------------------------------------------------------------------
// Locked Hub operations: share (live or pending), approve, reject, reconcile
// ---------------------------------------------------------------------------

export function slugifyAppId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  if (base.length >= 2) return base;
  return `app-${sha256Hex(name + Date.now()).slice(0, 8)}`;
}

export function allocateUniqueHubAppId(ctx: HubContext, requested: string | undefined, name: string): string {
  if (requested) {
    const parsed = HubAppIdSchema.safeParse(requested);
    if (!parsed.success) throw new Error(`Invalid app id "${requested}".`);
    return parsed.data;
  }
  const base = slugifyAppId(name);
  if (!ctx.store.getHubApp(base) && !existsSync(appRepoPath(ctx, base))) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 72)}-${i}`;
    if (!ctx.store.getHubApp(candidate) && !existsSync(appRepoPath(ctx, candidate))) return candidate;
  }
  return `${base.slice(0, 64)}-${newHubId("a").slice(2, 10).toLowerCase()}`;
}

function readPreviousChangesMd(repoPath: string, commitOid: string | null): string | null {
  if (!commitOid) return null;
  const r = gitRun(repoPath, ["show", `${commitOid}:CHANGES.md`], { allowFail: true });
  return r.exitCode === 0 ? r.stdout : null;
}

export interface HubAppSetupBookkeepingInput {
  action: "upsert" | "remove";
  hubAppId: string;
  name: string;
  about?: string;
  icon?: string;
  words?: string;
  authorUser: HubUser | null;
}

/**
 * Hub-internal setup bookkeeping hook executed inside the app's repo lock
 * (acquiring the `setup` lock next in strict `app:*` -> `setup` order) so the
 * app DB write and setup DB write commit in ONE SQLite transaction, and any
 * failure rolls back both git refs and DB changes cleanly.
 */
export type HubAppSetupBookkeeper = (
  input: HubAppSetupBookkeepingInput,
  runInTransaction: (commitSetupDb: () => void) => void,
) => Promise<void>;

function revertGitRef(repoPath: string, ref: string, previousOid: string | null, tagToDelete?: string): void {
  const lines: string[] = [];
  if (previousOid && previousOid !== ZERO_OID) {
    lines.push(`update ${ref} ${previousOid}`);
  } else {
    lines.push(`delete ${ref}`);
  }
  if (tagToDelete) lines.push(`delete refs/tags/${tagToDelete}`);
  gitRun(repoPath, ["update-ref", "--stdin"], { input: `${lines.join("\n")}\n`, allowFail: true });
}

export interface ShareAppInput {
  hubAppId?: string;
  requestId?: string;
  name: string;
  about: string;
  icon: string;
  audience: HubAppAudience;
  words: string;
  doc: AppDoc;
  screenshots?: string[];
  principal: Principal;
  authorUser: HubUser | null;
  bookkeepSetup?: HubAppSetupBookkeeper;
}

export type ShareAppResult =
  | {
      state: "live";
      hubAppId: string;
      release: number;
      commit: string;
      hash: string;
      message: string;
    }
  | {
      state: "waiting";
      hubAppId: string;
      approvalId: string;
      release: number;
      commit: string;
      hash: string;
      reason: string;
      message: string;
    };

/**
 * Commit a shared app through the per-repo locked path.
 * Editors/admins (and trusted authors without risky changes) land directly on `refs/heads/main` + tag `r<N>`.
 * All others land on `refs/pending/<approvalId>` and wait for admin approval.
 */
export async function shareAppLocked(ctx: HubContext, input: ShareAppInput): Promise<ShareAppResult> {
  const localOnly = findLocalOnlyAppFields(input.doc);
  if (localOnly.length > 0) {
    throw new AppValidationError(localOnly);
  }
  const check = staticCheckApp(input.doc);
  if (!check.ok) {
    throw new AppValidationError(check.oneLineIssues);
  }
  const actorKey = input.authorUser?.id ?? "admin_key";
  const reqId = input.requestId?.trim() || undefined;
  const reqHash = reqId
    ? sha256Hex(
        canonicalJson({
          op: "share",
          hubAppId: input.hubAppId ?? null,
          name: input.name,
          about: input.about,
          icon: input.icon,
          audience: input.audience,
          words: input.words,
          doc: canonicalAppDoc(input.doc),
          screenshots: input.screenshots ?? [],
        }),
      )
    : "";

  const execute = async (): Promise<ShareAppResult> => {
    if (reqId) {
      const replay = checkIdempotencyReplay<ShareAppResult>(ctx, "app.share", actorKey, reqId, reqHash);
      if (replay.hit) return replay.payload;
    }

    const hubAppId = allocateUniqueHubAppId(ctx, input.hubAppId, input.name);

    return withRepoLock(ctx, `app:${hubAppId}`, async () => {
      if (reqId) {
        const replay = checkIdempotencyReplay<ShareAppResult>(ctx, "app.share", actorKey, reqId, reqHash);
        if (replay.hit) return replay.payload;
      }

      const repoPath = appRepoPath(ctx, hubAppId);
      ensureHookedBareRepo(repoPath);
      reconcileAppRepoUnlocked(ctx, hubAppId);

      const existing = ctx.store.getHubApp(hubAppId);
      if (existing?.recalled) {
        throw new AppConflictError("This app was recalled by an admin and cannot be updated.");
      }
      if (existing && !isEditor(input.principal)) {
        if (!input.authorUser || existing.ownerId !== input.authorUser.id) {
          throw new AppForbiddenError("Only the app's owner or an editor can share a new version of this app.");
        }
      }

      let previousDoc: AppDoc | null = null;
      if (existing && existing.release > 0) {
        const prevRel = ctx.store.getHubAppReleaseWithDoc(hubAppId, existing.release);
        if (prevRel) {
          try {
            previousDoc = JSON.parse(prevRel.docJson) as AppDoc;
          } catch {
            previousDoc = null;
          }
        }
      }

      if (existing && previousDoc && existing.locks.length > 0 && !isAdmin(input.principal)) {
        const lockedViolations = findLockedChanges(existing.locks, previousDoc, input.doc, { itemKind: "app" });
        if (lockedViolations.length > 0) {
          throw new AppForbiddenError(lockedViolations[0]?.message ?? "Only admins can change locked parts of this app.");
        }
      }

      const approvalReason = detectApprovalRequirement(input.principal, input.authorUser, previousDoc, input.doc, {
        previousAudience: existing?.audience ?? null,
        nextAudience: input.audience,
      });
      const parentOid = readRefOidFast(repoPath, "refs/heads/main");
      const nextRelease = Math.max(existing?.release ?? 0, ctx.store.getMaxHubAppReleaseNumber(hubAppId)) + 1;
      const at = nowIso();
      const authorId = input.authorUser?.id ?? null;
      const authorName = input.authorUser?.name ?? "Admin";
      const authorEmail = input.authorUser?.email ?? "admin@helm.local";
      const prevChanges = readPreviousChangesMd(repoPath, parentOid);
      const words = input.words.trim() || (nextRelease === 1 ? `Shared ${input.name}` : `Updated ${input.name}`);

      const { files, canonicalDoc, docJson, hash } = serializeAppRepoFiles(input.doc, {
        about: input.about,
        release: nextRelease,
        words,
        at,
        previousChangesMd: prevChanges,
      });
      const secretErrors: string[] = [];
      for (const [slot, conn] of Object.entries(canonicalDoc.connections ?? {})) {
        if (conn.url) {
          const err = refuseAddressSecrets(conn.url, `connection "${conn.name || slot}"`);
          if (err) secretErrors.push(err);
        }
      }
      for (const [filePath, content] of files) {
        secretErrors.push(...scanRawTextForSecrets(content, filePath));
      }
      if (secretErrors.length > 0) {
        throw new AppValidationError([...new Set(secretErrors)]);
      }

      const sealKey = getCommitSealKey(ctx);
      const sealScope: CommitSealScope = { kind: "app", appId: hubAppId };

      if (!approvalReason) {
        const approvedBy = input.authorUser?.email ?? "The server's admin key";
        const message = buildAppCommitMessage({
          subject: `Release ${nextRelease}: ${words}`,
          release: nextRelease,
          words,
          authorId: authorId ?? undefined,
          authorName,
          approvedBy,
          audience: input.audience,
          about: input.about,
          icon: input.icon,
        });
        const tag = `r${nextRelease}`;
        const commitSha = commitFilesFastImport(repoPath, {
          ref: "refs/heads/main",
          parentOid,
          files,
          authorName,
          authorEmail,
          message,
          tag,
          sealKey,
          sealScope,
        });

        const liveResult: ShareAppResult = {
          state: "live",
          hubAppId,
          release: nextRelease,
          commit: commitSha,
          hash,
          message: nextRelease === 1 ? "Shared with the company." : `Released version ${nextRelease} to the company.`,
        };

        const commitAppDb = () => {
          ctx.store.upsertHubApp({
            id: hubAppId,
            name: input.name,
            about: input.about,
            icon: input.icon,
            ownerId: existing?.ownerId ?? authorId,
            ownerName: existing?.ownerName || authorName,
            audience: input.audience,
            state: "live",
            recalled: false,
            stateReason: "",
            release: nextRelease,
            latestCommit: commitSha,
            latestHash: hash,
            at,
          });
          ctx.store.insertHubAppRelease({
            appId: hubAppId,
            number: nextRelease,
            commitSha,
            hash,
            words,
            authorId,
            authorName,
            approvedBy,
            docJson,
            at,
          });
          if (reqId) {
            ctx.store.putIdempotencyRecord("app.share", actorKey, reqId, 201, JSON.stringify(liveResult), reqHash, at);
          }
        };

        try {
          if (input.bookkeepSetup) {
            await input.bookkeepSetup(
              input.audience === "everybody"
                ? {
                    action: "upsert",
                    hubAppId,
                    name: input.name,
                    about: input.about,
                    icon: input.icon,
                    authorUser: input.authorUser,
                  }
                : {
                    action: "remove",
                    hubAppId,
                    name: input.name,
                    words: `Moved "${input.name}" to optional company apps.`,
                    authorUser: input.authorUser,
                  },
              (commitSetupDb) => {
                ctx.store.raw.transaction(() => {
                  commitAppDb();
                  commitSetupDb();
                })();
              },
            );
          } else {
            ctx.store.raw.transaction(() => {
              commitAppDb();
            })();
          }
        } catch (err) {
          revertGitRef(repoPath, "refs/heads/main", parentOid, tag);
          throw err;
        }

        return liveResult;
      }

      // Needs admin approval -> validate & store safe PNG/JPEG/WebP screenshots as blobs by hash.
      const storedScreenshots: string[] = [];
      for (const rawShot of (input.screenshots ?? []).slice(0, APP_REPO_LIMITS.maxScreenshots)) {
        const stored = storeSafeImageBlob(ctx, rawShot, MAX_APPROVAL_IMAGE_BYTES);
        if (stored && !storedScreenshots.includes(stored.path)) {
          storedScreenshots.push(stored.path);
        }
      }

      // Commit on `refs/pending/<approvalId>`, never touching `refs/heads/main`.
      const approvalId = newHubId("apr");
      const pendingRef = `refs/pending/${approvalId}`;
      const caps = summarizeAppCapabilities(canonicalDoc);
      const diffLines = summarizeAppChanges(previousDoc, canonicalDoc);
      const message = buildAppCommitMessage({
        subject: `Pending release ${nextRelease}: ${words}`,
        release: nextRelease,
        words,
        authorId: authorId ?? undefined,
        authorName,
        audience: input.audience,
        about: input.about,
        icon: input.icon,
        approvalId,
      });
      const commitSha = commitFilesFastImport(repoPath, {
        ref: pendingRef,
        parentOid,
        files,
        authorName,
        authorEmail,
        message,
        sealKey,
        sealScope,
      });

      const waitingResult: ShareAppResult = {
        state: "waiting",
        hubAppId,
        approvalId,
        release: nextRelease,
        commit: commitSha,
        hash,
        reason: approvalReason,
        message: "Sent to an admin for approval.",
      };

      ctx.store.raw.transaction(() => {
        if (!existing) {
          ctx.store.upsertHubApp({
            id: hubAppId,
            name: input.name,
            about: input.about,
            icon: input.icon,
            ownerId: authorId,
            ownerName: authorName,
            audience: input.audience,
            state: "waiting",
            recalled: false,
            stateReason: "",
            release: 0,
            latestCommit: null,
            latestHash: null,
            at,
          });
        }
        ctx.store.insertHubAppApproval({
          id: approvalId,
          appId: hubAppId,
          releaseNumber: nextRelease,
          pendingRef,
          commitSha,
          hash,
          name: input.name,
          about: input.about,
          icon: input.icon,
          audience: input.audience,
          authorId,
          authorName,
          words,
          reads: caps.reads,
          writes: caps.writes,
          changes: diffLines,
          screenshots: storedScreenshots,
          requiresApprovalReason: approvalReason,
          docJson,
          createdAt: at,
        });
        if (reqId) {
          ctx.store.putIdempotencyRecord("app.share", actorKey, reqId, 201, JSON.stringify(waitingResult), reqHash, at);
        }
      })();

      return waitingResult;
    });
  };

  return reqId ? withRepoLock(ctx, `idem:share:${actorKey}:${reqId}`, execute) : execute();
}

/** Approve or reject a waiting app release under the app's per-repo lock. */
export async function decideApprovalLocked(
  ctx: HubContext,
  input: {
    approvalId: string;
    approve: boolean;
    word: string;
    trustAuthor?: boolean;
    decidedBy: string;
    actorUser?: HubUser | null;
    actorKey?: string;
    requestId?: string;
    bookkeepSetup?: HubAppSetupBookkeeper;
  },
): Promise<{ state: "live" | "rejected"; hubAppId: string; release?: number; approval: HubAppApprovalRecord; replayed?: boolean }> {
  const initial = ctx.store.getHubAppApproval(input.approvalId);
  if (!initial) throw new AppNotFoundError("Approval request not found.");
  const reqId = input.requestId?.trim() || undefined;
  const actorKey = input.actorKey ?? input.decidedBy;
  const reqHash = reqId
    ? sha256Hex(
        canonicalJson({
          op: "decide",
          approvalId: input.approvalId,
          approve: input.approve,
          word: input.word,
          trustAuthor: Boolean(input.trustAuthor),
        }),
      )
    : "";

  return withRepoLock(ctx, `app:${initial.appId}`, async () => {
    if (reqId) {
      const replay = checkIdempotencyReplay<{ state: "live" | "rejected"; hubAppId: string; release?: number }>(
        ctx,
        `approval.decide:${input.approvalId}`,
        actorKey,
        reqId,
        reqHash,
      );
      if (replay.hit) {
        const approval = ctx.store.getHubAppApproval(input.approvalId) ?? initial;
        return { ...replay.payload, approval, replayed: true };
      }
    }

    const repoPath = appRepoPath(ctx, initial.appId);
    ensureHookedBareRepo(repoPath);
    reconcileAppRepoUnlocked(ctx, initial.appId);

    const approval = ctx.store.getHubAppApproval(input.approvalId);
    if (!approval) throw new AppNotFoundError("Approval request not found.");
    const existing = ctx.store.getHubApp(approval.appId);
    if (existing?.recalled) {
      throw new AppConflictError("This app was recalled by an admin. Bring it back explicitly before approving it.");
    }
    if (approval.status !== "waiting") {
      throw new AppConflictError(`This approval was already ${approval.status}.`);
    }

    if (!input.approve) {
      gitRun(repoPath, ["update-ref", "-d", approval.pendingRef], { allowFail: true });
      const updated = ctx.store.raw.transaction(() => {
        const app = ctx.store.getHubApp(approval.appId);
        const otherWaiting = ctx.store.listHubAppApprovals({ status: "waiting", appId: approval.appId }).filter((a) => a.id !== approval.id);
        if (app && app.release === 0 && otherWaiting.length === 0) {
          ctx.store.updateHubAppState(app.id, "withdrawn", { recalled: true, reason: input.word || "Rejected by admin." });
        }
        const decided = ctx.store.decideHubAppApproval(approval.id, "rejected", input.decidedBy, input.word)!;
        if (reqId) {
          ctx.store.putIdempotencyRecord(
            `approval.decide:${input.approvalId}`,
            actorKey,
            reqId,
            200,
            JSON.stringify({ state: "rejected", hubAppId: approval.appId }),
            reqHash,
          );
        }
        return decided;
      })();
      return { state: "rejected", hubAppId: approval.appId, approval: updated };
    }

    // Approve: inspect pending commit (or stored doc) and advance refs/heads/main fast-forward + tag r<N>.
    let doc: AppDoc;
    try {
      doc = AppDocSchema.parse(JSON.parse(approval.docJson));
    } catch {
      throw new AppValidationError(["Pending app document is no longer valid."]);
    }
    const check = staticCheckApp(doc);
    if (!check.ok) throw new AppValidationError(check.oneLineIssues);

    const parentOid = readRefOidFast(repoPath, "refs/heads/main");
    const nextRelease = Math.max(existing?.release ?? 0, ctx.store.getMaxHubAppReleaseNumber(approval.appId)) + 1;
    const at = nowIso();
    const prevChanges = readPreviousChangesMd(repoPath, parentOid);
    const { files, docJson, hash } = serializeAppRepoFiles(doc, {
      about: approval.about,
      release: nextRelease,
      words: approval.words,
      at,
      previousChangesMd: prevChanges,
    });

    const authorUser = approval.authorId ? ctx.store.getUser(approval.authorId) : null;
    const message = buildAppCommitMessage({
      subject: `Release ${nextRelease}: ${approval.words}`,
      release: nextRelease,
      words: approval.words,
      authorId: approval.authorId ?? undefined,
      authorName: approval.authorName,
      approvedBy: input.decidedBy,
      audience: approval.audience,
      about: approval.about,
      icon: approval.icon,
      approvalId: approval.id,
    });

    // Always fast-forward on top of current main so parallel releases never conflict.
    const tag = `r${nextRelease}`;
    const commitSha = commitFilesFastImport(repoPath, {
      ref: "refs/heads/main",
      parentOid,
      files,
      authorName: approval.authorName || "Team member",
      authorEmail: authorUser?.email ?? "member@helm.local",
      message,
      tag,
      sealKey: getCommitSealKey(ctx),
      sealScope: { kind: "app", appId: approval.appId },
    });

    let updated!: HubAppApprovalRecord;
    const commitAppDb = () => {
      ctx.store.upsertHubApp({
        id: approval.appId,
        name: approval.name,
        about: approval.about,
        icon: approval.icon,
        ownerId: existing?.ownerId ?? approval.authorId,
        ownerName: existing?.ownerName || approval.authorName,
        audience: approval.audience,
        state: "live",
        recalled: false,
        stateReason: "",
        release: nextRelease,
        latestCommit: commitSha,
        latestHash: hash,
        at,
      });
      ctx.store.insertHubAppRelease({
        appId: approval.appId,
        number: nextRelease,
        commitSha,
        hash,
        words: approval.words,
        authorId: approval.authorId,
        authorName: approval.authorName,
        approvedBy: input.decidedBy,
        docJson,
        at,
      });
      if (input.trustAuthor && approval.authorId) {
        ctx.store.setUserTrustedAppAuthor(approval.authorId, true);
      }
      updated = ctx.store.decideHubAppApproval(approval.id, "approved", input.decidedBy, input.word)!;
      if (reqId) {
        ctx.store.putIdempotencyRecord(
          `approval.decide:${input.approvalId}`,
          actorKey,
          reqId,
          200,
          JSON.stringify({ state: "live", hubAppId: approval.appId, release: nextRelease }),
          reqHash,
          at,
        );
      }
    };

    try {
      if (input.bookkeepSetup && approval.audience === "everybody") {
        await input.bookkeepSetup(
          {
            action: "upsert",
            hubAppId: approval.appId,
            name: approval.name,
            about: approval.about,
            icon: approval.icon,
            authorUser: input.actorUser ?? null,
          },
          (commitSetupDb) => {
            ctx.store.raw.transaction(() => {
              commitAppDb();
              commitSetupDb();
            })();
          },
        );
      } else if (input.bookkeepSetup && existing?.audience === "everybody" && approval.audience === "opt_in") {
        await input.bookkeepSetup(
          {
            action: "remove",
            hubAppId: approval.appId,
            name: approval.name,
            words: `Moved "${approval.name}" to optional company apps.`,
            authorUser: input.actorUser ?? null,
          },
          (commitSetupDb) => {
            ctx.store.raw.transaction(() => {
              commitAppDb();
              commitSetupDb();
            })();
          },
        );
      } else {
        ctx.store.raw.transaction(() => {
          commitAppDb();
        })();
      }
    } catch (err) {
      revertGitRef(repoPath, "refs/heads/main", parentOid, tag);
      throw err;
    }

    gitRun(repoPath, ["update-ref", "-d", approval.pendingRef], { allowFail: true });
    return { state: "live", hubAppId: approval.appId, release: nextRelease, approval: updated };
  });
}

/**
 * Withdraw an app under its per-repo lock and atomically remove it from Company Setup if present.
 */
export async function withdrawAppLocked(
  ctx: HubContext,
  input: {
    appId: string;
    reason: string;
    authorUser: HubUser | null;
    bookkeepSetup?: HubAppSetupBookkeeper;
  },
): Promise<HubAppRecord> {
  return withRepoLock(ctx, `app:${input.appId}`, async () => {
    const record = ctx.store.getHubApp(input.appId);
    if (!record) throw new AppNotFoundError("App not found.");
    if (record.recalled) {
      throw new AppConflictError("This app was recalled by an admin. Bring it back explicitly before changing its status.");
    }
    let updated!: HubAppRecord;
    const commitAppDb = () => {
      updated = ctx.store.updateHubAppState(input.appId, "withdrawn", { recalled: false, reason: input.reason })!;
    };
    if (input.bookkeepSetup) {
      await input.bookkeepSetup(
        {
          action: "remove",
          hubAppId: input.appId,
          name: record.name,
          words: `Turned off "${record.name}": ${input.reason}`,
          authorUser: input.authorUser,
        },
        (commitSetupDb) => {
          ctx.store.raw.transaction(() => {
            commitAppDb();
            commitSetupDb();
          })();
        },
      );
    } else {
      ctx.store.raw.transaction(() => {
        commitAppDb();
      })();
    }
    return updated;
  });
}

/**
 * Recall an entire app or specific parts (`pg_*`, `cmp_*`, `act_*`) under the per-repo lock.
 * Whole-app recall also closes every waiting approval for that app, deletes its pending git ref,
 * and atomically removes the app from Company Setup.
 */
export async function recallAppLocked(
  ctx: HubContext,
  input: {
    appId: string;
    reason: string;
    partIds?: readonly string[];
    decidedBy: string;
    authorUser?: HubUser | null;
    bookkeepSetup?: HubAppSetupBookkeeper;
  },
): Promise<{ mode: "app" | "parts"; app: HubAppRecord; closedApprovals: number }> {
  return withRepoLock(ctx, `app:${input.appId}`, async () => {
    const record = ctx.store.getHubApp(input.appId);
    if (!record) throw new AppNotFoundError("App not found.");

    if (input.partIds && input.partIds.length > 0) {
      const at = nowIso();
      const existing = new Map<string, HubAppPartRecall>(record.recalls.map((r) => [r.targetId, r]));
      for (const targetId of input.partIds) {
        const entry = HubAppPartRecallSchema.parse({
          targetId,
          kind: inferHubAppPartRecallKind(targetId),
          mode: "remove",
          reason: input.reason,
          at,
        });
        existing.set(targetId, entry);
      }
      const updated = ctx.store.updateHubAppRecalls(input.appId, [...existing.values()])!;
      return { mode: "parts", app: updated, closedApprovals: 0 };
    }

    const repoPath = appRepoPath(ctx, input.appId);
    const waiting = ctx.store.listHubAppApprovals({ status: "waiting", appId: input.appId });

    let updated!: HubAppRecord;
    const commitAppDb = () => {
      for (const apr of waiting) {
        ctx.store.decideHubAppApproval(
          apr.id,
          "rejected",
          input.decidedBy,
          `Closed because this app was recalled: ${input.reason}`,
        );
      }
      updated = ctx.store.updateHubAppState(input.appId, "withdrawn", { recalled: true, reason: input.reason })!;
    };

    if (input.bookkeepSetup) {
      await input.bookkeepSetup(
        {
          action: "remove",
          hubAppId: input.appId,
          name: record.name,
          words: `Removed "${record.name}" from everybody: ${input.reason}`,
          authorUser: input.authorUser ?? null,
        },
        (commitSetupDb) => {
          ctx.store.raw.transaction(() => {
            commitAppDb();
            commitSetupDb();
          })();
        },
      );
    } else {
      ctx.store.raw.transaction(() => {
        commitAppDb();
      })();
    }

    for (const apr of waiting) {
      if (existsSync(join(repoPath, "HEAD"))) {
        gitRun(repoPath, ["update-ref", "-d", apr.pendingRef], { allowFail: true });
      }
    }

    return { mode: "app", app: updated, closedApprovals: waiting.length };
  });
}

/**
 * Explicit admin step to bring a recalled app back (never triggered implicitly by approving
 * a stale request, withdrawing, or pushing).
 */
export async function restoreRecalledAppLocked(
  ctx: HubContext,
  input: {
    appId: string;
    reason?: string;
  },
): Promise<HubAppRecord> {
  return withRepoLock(ctx, `app:${input.appId}`, async () => {
    const record = ctx.store.getHubApp(input.appId);
    if (!record) throw new AppNotFoundError("App not found.");
    if (!record.recalled) {
      throw new AppConflictError("This app is not recalled.");
    }
    const nextState = record.release > 0 ? "live" : "withdrawn";
    return ctx.store.updateHubAppState(input.appId, nextState, {
      recalled: false,
      reason: nextState === "live" ? "" : (input.reason || ""),
    })!;
  });
}

/** Update admin locks on an app strictly inside its per-repo lock. */
export async function updateAppLocksLocked(
  ctx: HubContext,
  input: { appId: string; locks: readonly string[] },
): Promise<HubAppRecord> {
  return withRepoLock(ctx, `app:${input.appId}`, async () => {
    const record = ctx.store.getHubApp(input.appId);
    if (!record) throw new AppNotFoundError("App not found.");
    return ctx.store.updateHubAppLocks(input.appId, input.locks)!;
  });
}

/** Transfer ownership of a shared company app strictly inside its per-repo lock. */
export async function transferAppOwnerLocked(
  ctx: HubContext,
  input: { appId: string; newOwnerId: string },
): Promise<{ app: HubAppRecord; newOwner: HubUser }> {
  return withRepoLock(ctx, `app:${input.appId}`, async () => {
    const record = ctx.store.getHubApp(input.appId);
    if (!record) throw new AppNotFoundError("App not found.");
    const newOwner = ctx.store.getUser(input.newOwnerId);
    if (!newOwner) throw new AppNotFoundError("Target user not found.");
    if (newOwner.disabled) throw new AppConflictError("Cannot transfer an app to a disabled account.");
    const updated = ctx.store.transferHubAppOwner(input.appId, newOwner.id, newOwner.name)!;
    return { app: updated, newOwner };
  });
}

/** Roll back an app to a prior release, reading current record and target release INSIDE its lock. */
export async function rollbackAppLocked(
  ctx: HubContext,
  input: {
    appId: string;
    targetRelease: number;
    requestId?: string;
    words?: string;
    principal: Principal;
    authorUser: HubUser | null;
    bookkeepSetup?: HubAppSetupBookkeeper;
  },
): Promise<{ appName: string; result: ShareAppResult }> {
  const actorKey = input.authorUser?.id ?? "admin_key";
  const reqId = input.requestId?.trim() || undefined;
  const reqHash = reqId
    ? sha256Hex(
        canonicalJson({
          op: "rollback",
          appId: input.appId,
          targetRelease: input.targetRelease,
          words: input.words?.trim() ?? "",
        }),
      )
    : "";

  const execute = async (): Promise<{ appName: string; result: ShareAppResult }> =>
    withRepoLock(ctx, `app:${input.appId}`, async () => {
      if (reqId) {
        const replay = checkIdempotencyReplay<ShareAppResult>(ctx, "app.share", actorKey, reqId, reqHash);
        if (replay.hit) {
          const rec = ctx.store.getHubApp(input.appId);
          return { appName: rec?.name ?? input.appId, result: replay.payload };
        }
      }
      const repoPath = appRepoPath(ctx, input.appId);
      ensureHookedBareRepo(repoPath);
      reconcileAppRepoUnlocked(ctx, input.appId);

      const record = ctx.store.getHubApp(input.appId);
      if (!record) throw new AppNotFoundError("App not found.");
      if (record.recalled) {
        throw new AppConflictError("This app was recalled by an admin and cannot be updated.");
      }
      const target = ctx.store.getHubAppReleaseWithDoc(input.appId, input.targetRelease);
      if (!target) throw new AppNotFoundError(`Release ${input.targetRelease} was not found.`);

      const doc = AppDocSchema.parse(JSON.parse(target.docJson));
      const check = staticCheckApp(doc);
      if (!check.ok) throw new AppValidationError(check.oneLineIssues);

      let previousDoc: AppDoc | null = null;
      if (record.release > 0) {
        const prevRel = ctx.store.getHubAppReleaseWithDoc(input.appId, record.release);
        if (prevRel) {
          try {
            previousDoc = JSON.parse(prevRel.docJson) as AppDoc;
          } catch {
            previousDoc = null;
          }
        }
      }
      if (previousDoc && record.locks.length > 0 && !isAdmin(input.principal)) {
        const lockedViolations = findLockedChanges(record.locks, previousDoc, doc, { itemKind: "app" });
        if (lockedViolations.length > 0) {
          throw new AppForbiddenError(lockedViolations[0]?.message ?? "Only admins can change locked parts of this app.");
        }
      }

      const parentOid = readRefOidFast(repoPath, "refs/heads/main");
      const nextRelease = Math.max(record.release, ctx.store.getMaxHubAppReleaseNumber(input.appId)) + 1;
      const at = nowIso();
      const authorId = input.authorUser?.id ?? null;
      const authorName = input.authorUser?.name ?? "Admin";
      const authorEmail = input.authorUser?.email ?? "admin@helm.local";
      const approvedBy = input.authorUser?.email ?? "The server's admin key";
      const prevChanges = readPreviousChangesMd(repoPath, parentOid);
      const words = input.words?.trim() || `Rolled back to release ${input.targetRelease}.`;

      const { files, docJson, hash } = serializeAppRepoFiles(doc, {
        about: record.about,
        release: nextRelease,
        words,
        at,
        previousChangesMd: prevChanges,
      });

      const tag = `r${nextRelease}`;
      const commitSha = commitFilesFastImport(repoPath, {
        ref: "refs/heads/main",
        parentOid,
        files,
        authorName,
        authorEmail,
        message: buildAppCommitMessage({
          subject: `Release ${nextRelease}: ${words}`,
          release: nextRelease,
          words,
          authorId: authorId ?? undefined,
          authorName,
          approvedBy,
          audience: record.audience,
          about: record.about,
          icon: record.icon,
          rolledBackFrom: input.targetRelease,
        }),
        tag,
        sealKey: getCommitSealKey(ctx),
        sealScope: { kind: "app", appId: input.appId },
      });

      const liveResult: ShareAppResult = {
        state: "live",
        hubAppId: input.appId,
        release: nextRelease,
        commit: commitSha,
        hash,
        message: `Released version ${nextRelease} to the company.`,
      };

      const commitAppDb = () => {
        ctx.store.upsertHubApp({
          id: input.appId,
          name: record.name,
          about: record.about,
          icon: record.icon,
          ownerId: record.ownerId ?? authorId,
          ownerName: record.ownerName || authorName,
          audience: record.audience,
          state: "live",
          recalled: false,
          stateReason: "",
          release: nextRelease,
          latestCommit: commitSha,
          latestHash: hash,
          at,
        });
        ctx.store.insertHubAppRelease({
          appId: input.appId,
          number: nextRelease,
          commitSha,
          hash,
          words,
          authorId,
          authorName,
          approvedBy,
          docJson,
          at,
        });
        if (reqId) {
          ctx.store.putIdempotencyRecord("app.share", actorKey, reqId, 201, JSON.stringify(liveResult), reqHash, at);
        }
      };

      try {
        if (input.bookkeepSetup && record.audience === "everybody") {
          await input.bookkeepSetup(
            {
              action: "upsert",
              hubAppId: input.appId,
              name: record.name,
              about: record.about,
              icon: record.icon,
              authorUser: input.authorUser,
            },
            (commitSetupDb) => {
              ctx.store.raw.transaction(() => {
                commitAppDb();
                commitSetupDb();
              })();
            },
          );
        } else {
          ctx.store.raw.transaction(() => {
            commitAppDb();
          })();
        }
      } catch (err) {
        revertGitRef(repoPath, "refs/heads/main", parentOid, tag);
        throw err;
      }

      return { appName: record.name, result: liveResult };
    });

  return reqId ? withRepoLock(ctx, `idem:share:${actorKey}:${reqId}`, execute) : execute();
}

// ---------------------------------------------------------------------------
// Crash-safe Git -> SQLite reconciliation
// ---------------------------------------------------------------------------

function readTagReleaseMap(repoPath: string): Map<string, number> {
  const byCommit = new Map<string, number>();
  const res = gitRun(repoPath, ["for-each-ref", "--format=%(objectname) %(refname:short)", "refs/tags"], { allowFail: true });
  if (res.exitCode !== 0) return byCommit;
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const oid = line.slice(0, space).trim();
    const tag = line.slice(space + 1).trim();
    const m = /^r(\d+)$/.exec(tag);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n > 0) byCommit.set(oid, n);
    }
  }
  return byCommit;
}

/**
 * Read-back equality check for a single app repository: verifies Git (`refs/heads/main`,
 * tag `r<release>`, blobs, seal when Hub-sealed, zero stray internal refs or lock files)
 * matches SQLite (`hub_apps`, `hub_releases`, `hub_release_docs`).
 */
export function verifyAppRepoReadBack(
  ctx: HubContext,
  appId: string,
  opts: { expectedHash?: string; requireSeal?: boolean } = {},
): { mainOid: string; release: number; hash: string; sealed: boolean } {
  const repoPath = appRepoPath(ctx, appId);
  const locks = listGitLockFiles(repoPath);
  if (locks.length > 0) {
    throw new Error(`App "${appId}" still has leftover git lock file(s): ${locks.join(", ")}`);
  }
  const strayRefs = listStrayInternalRefs(repoPath);
  if (strayRefs.length > 0) {
    throw new Error(`App "${appId}" still has stray internal ref(s): ${strayRefs.join(", ")}`);
  }
  const mainOid = readRefOidFast(repoPath, "refs/heads/main");
  if (!mainOid) {
    throw new Error(`App "${appId}" repository has no refs/heads/main commit.`);
  }
  const inspected = inspectAndAssembleAppCommit(repoPath, mainOid);
  if (!inspected.ok) {
    throw new Error(`App "${appId}" commit ${mainOid.slice(0, 12)} failed inspection: ${inspected.errors.join("; ")}`);
  }
  if (opts.expectedHash && inspected.hash !== opts.expectedHash) {
    throw new Error(`App "${appId}" read-back hash mismatch (expected ${opts.expectedHash.slice(0, 12)}, got ${inspected.hash.slice(0, 12)}).`);
  }
  const dbApp = ctx.store.getHubApp(appId);
  if (!dbApp) {
    throw new Error(`App "${appId}" is present in git (${mainOid.slice(0, 12)}) but missing from the database.`);
  }
  if (dbApp.latestCommit !== mainOid || dbApp.latestHash !== inspected.hash) {
    throw new Error(`App "${appId}" database row does not match git HEAD (${mainOid.slice(0, 12)}).`);
  }
  const dbRel = ctx.store.getHubAppReleaseWithDoc(appId, dbApp.release);
  if (!dbRel) {
    throw new Error(`App "${appId}" release r${dbApp.release} document is missing from the database.`);
  }
  if (dbRel.commitSha !== mainOid || dbRel.hash !== inspected.hash || dbRel.docJson !== inspected.docJson) {
    throw new Error(`App "${appId}" release r${dbApp.release} in database does not match git tree.`);
  }
  const tagOid = readRefOidFast(repoPath, `refs/tags/r${dbApp.release}`);
  if (tagOid !== mainOid) {
    throw new Error(`App "${appId}" tag r${dbApp.release} is missing or does not match HEAD.`);
  }
  const sealKey = getCommitSealKey(ctx);
  const meta = parseCommitMetadata(repoPath, mainOid, sealKey, { kind: "app", appId });
  if (opts.requireSeal && !meta.sealed) {
    throw new Error(`App "${appId}" commit ${mainOid.slice(0, 12)} failed Hub seal verification.`);
  }
  return { mainOid, release: dbApp.release, hash: inspected.hash, sealed: meta.sealed };
}

function hasAnyPendingRef(repoPath: string): boolean {
  const pendingDir = join(repoPath, "refs", "pending");
  if (existsSync(pendingDir) && readdirSync(pendingDir).length > 0) return true;
  const packedPath = join(repoPath, "packed-refs");
  if (existsSync(packedPath)) {
    try {
      const content = readFileSync(packedPath, "utf8");
      if (content.includes(" refs/pending/")) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Reconcile a single app repo's `refs/heads/main` (and tags) into SQLite.
 * Called automatically after `git push` AND on Hub startup whenever a repo's HEAD
 * differs from SQLite (for example if the Hub was killed between committing and writing the DB row).
 * Caller must hold `withRepoLock(ctx, "app:" + appId)` (or be in single-threaded startup).
 */
export function reconcileAppRepoUnlocked(
  ctx: HubContext,
  appId: string,
  fallbackActor?: { authorId: string | null; authorName: string; approvedBy: string | null },
): { indexedReleases: HubAppReleaseRecord[]; app: HubAppRecord | null } {
  const repoPath = appRepoPath(ctx, appId);
  if (!existsSync(join(repoPath, "HEAD"))) return { indexedReleases: [], app: ctx.store.getHubApp(appId) };

  cleanStaleGitRepoArtifacts(repoPath, { log: ctx.log });

  const mainOid = readRefOidFast(repoPath, "refs/heads/main");
  const existing = ctx.store.getHubApp(appId);
  const indexedReleases: HubAppReleaseRecord[] = [];
  const existingRelFull = existing && existing.release > 0 ? ctx.store.getHubAppReleaseWithDoc(appId, existing.release) : null;
  const existingTagOid = existing && existing.release > 0 ? readRefOidFast(repoPath, `refs/tags/r${existing.release}`) : null;
  const needsMainReconcile = Boolean(
    mainOid &&
      (!existing ||
        existing.latestCommit !== mainOid ||
        !existingRelFull ||
        existingRelFull.commitSha !== mainOid ||
        existingTagOid !== mainOid),
  );

  if (mainOid && needsMainReconcile) {
    // Walk first-parent lineage so merging another app's history produces one release on main.
    const revArgs =
      existing?.latestCommit &&
      existingRelFull &&
      gitRun(repoPath, ["merge-base", "--is-ancestor", existing.latestCommit, mainOid], { allowFail: true }).exitCode === 0
        ? ["rev-list", "--reverse", "--first-parent", `${existing.latestCommit}..${mainOid}`]
        : ["rev-list", "--reverse", "--first-parent", mainOid];
    const commits = gitRun(repoPath, revArgs)
      .stdout.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (commits.length === 0) commits.push(mainOid);

    const tagMap = readTagReleaseMap(repoPath);
    const sealKey = fallbackActor ? undefined : getCommitSealKey(ctx);
    let nextNum = ctx.store.getMaxHubAppReleaseNumber(appId);

    for (const commitSha of commits) {
      const already = ctx.store.getHubAppReleaseByCommit(appId, commitSha);
      const alreadyFull = already ? ctx.store.getHubAppReleaseWithDoc(appId, already.number) : null;
      if (already && alreadyFull) {
        nextNum = Math.max(nextNum, already.number);
        if (readRefOidFast(repoPath, `refs/tags/r${already.number}`) !== commitSha) {
          gitRun(repoPath, ["update-ref", `refs/tags/r${already.number}`, commitSha]);
        }
        if (commitSha === mainOid && (!existing || existing.latestCommit !== mainOid || existing.latestHash !== already.hash || existing.release !== already.number)) {
          const cur = ctx.store.getHubApp(appId);
          const inspected = inspectAndAssembleAppCommit(repoPath, commitSha);
          if (!inspected.ok) {
            throw new Error(`App "${appId}" HEAD commit ${commitSha} is invalid: ${inspected.errors.join("; ")}`);
          }
          ctx.store.upsertHubApp({
            id: appId,
            name: cur?.name ?? inspected.doc.name,
            about: cur?.about ?? inspected.doc.description ?? "",
            icon: cur?.icon ?? inspected.doc.icon ?? "",
            ownerId: cur?.ownerId ?? already.authorId,
            ownerName: cur?.ownerName || already.authorName,
            audience: cur?.audience ?? "opt_in",
            state: cur?.recalled ? "withdrawn" : "live",
            recalled: cur?.recalled ?? false,
            stateReason: cur?.stateReason ?? "",
            release: already.number,
            latestCommit: commitSha,
            latestHash: already.hash,
            at: already.at,
          });
        }
        continue;
      }
      const inspected = inspectAndAssembleAppCommit(repoPath, commitSha);
      if (!inspected.ok) {
        if (commitSha === mainOid) {
          throw new Error(`App "${appId}" HEAD commit ${commitSha} failed inspection: ${inspected.errors.join("; ")}`);
        }
        ctx.log(`reconcile skipped invalid commit ${commitSha} in app ${appId}: ${inspected.errors.join("; ")}`);
        continue;
      }
      const meta = parseCommitMetadata(repoPath, commitSha, sealKey, { kind: "app", appId });
      const trustedTrailers = !fallbackActor && meta.sealed ? meta.trailers : { subject: meta.subject };
      const taggedNum = !fallbackActor ? tagMap.get(commitSha) : undefined;
      const number = already?.number ?? taggedNum ?? Math.max(nextNum + 1, trustedTrailers.release ?? 0);
      nextNum = Math.max(nextNum, number);

      if (readRefOidFast(repoPath, `refs/tags/r${number}`) !== commitSha) {
        gitRun(repoPath, ["update-ref", `refs/tags/r${number}`, commitSha]);
        tagMap.set(commitSha, number);
      }

      const curApp = ctx.store.getHubApp(appId);
      const authorId = fallbackActor
        ? fallbackActor.authorId
        : (trustedTrailers.authorId ?? curApp?.ownerId ?? null);
      const authorName = fallbackActor
        ? fallbackActor.authorName
        : (trustedTrailers.authorName ?? meta.authorName ?? curApp?.ownerName ?? "Editor");
      const approvedBy = fallbackActor
        ? fallbackActor.approvedBy
        : (trustedTrailers.approvedBy ?? null);
      const words = trustedTrailers.words ?? (meta.subject || `Release ${number}`);
      const about = trustedTrailers.about ?? inspected.doc.description ?? curApp?.about ?? "";
      const icon = trustedTrailers.icon ?? inspected.doc.icon ?? curApp?.icon ?? "";
      const audience = trustedTrailers.audience ?? curApp?.audience ?? "opt_in";

      const rel = ctx.store.raw.transaction(() => {
        ctx.store.upsertHubApp({
          id: appId,
          name: inspected.doc.name,
          about,
          icon,
          ownerId: curApp?.ownerId ?? authorId,
          ownerName: curApp?.ownerName || authorName,
          audience,
          state: curApp?.recalled ? "withdrawn" : "live",
          recalled: curApp?.recalled ?? false,
          stateReason: curApp?.stateReason ?? "",
          release: number,
          latestCommit: commitSha,
          latestHash: inspected.hash,
          at: meta.at,
        });
        const inserted = ctx.store.insertHubAppRelease({
          appId,
          number,
          commitSha,
          hash: inspected.hash,
          words,
          authorId,
          authorName,
          approvedBy,
          docJson: inspected.docJson,
          at: meta.at,
        });
        if (trustedTrailers.approvalId) {
          const pendingApproval = ctx.store.getHubAppApproval(trustedTrailers.approvalId);
          if (pendingApproval && pendingApproval.status === "waiting") {
            ctx.store.decideHubAppApproval(
              pendingApproval.id,
              "approved",
              approvedBy ?? "Helm Hub",
              "",
            );
          }
        }
        return inserted;
      })();
      if (trustedTrailers.approvalId) {
        gitRun(repoPath, ["update-ref", "-d", `refs/pending/${trustedTrailers.approvalId}`], { allowFail: true });
      }
      indexedReleases.push(rel);
    }
  }

  // Reconcile any orphaned `refs/pending/<id>` commits created right before a crash.
  const pendingRes = gitRun(repoPath, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/pending"], { allowFail: true });
  if (pendingRes.exitCode === 0) {
    const sealKey = getCommitSealKey(ctx);
    for (const line of pendingRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const oid = line.slice(0, space).trim();
      const pendingRef = line.slice(space + 1).trim();
      const existingApproval = ctx.store.getHubAppApprovalByPendingRef(appId, pendingRef);
      if (existingApproval) {
        if (existingApproval.status !== "waiting") {
          gitRun(repoPath, ["update-ref", "-d", pendingRef]);
        }
        continue;
      }
      const inspected = inspectAndAssembleAppCommit(repoPath, oid);
      if (!inspected.ok) {
        throw new Error(`Pending ref "${pendingRef}" in app "${appId}" failed inspection: ${inspected.errors.join("; ")}`);
      }
      const meta = parseCommitMetadata(repoPath, oid, sealKey, { kind: "app", appId });
      const trustedTrailers = meta.sealed ? meta.trailers : { subject: meta.subject };
      const approvalId = trustedTrailers.approvalId ?? pendingRef.slice("refs/pending/".length);
      const caps = summarizeAppCapabilities(inspected.doc);
      const curApp = ctx.store.getHubApp(appId);
      const nextRelease = Math.max(curApp?.release ?? 0, ctx.store.getMaxHubAppReleaseNumber(appId)) + 1;
      ctx.store.raw.transaction(() => {
        if (!curApp) {
          ctx.store.upsertHubApp({
            id: appId,
            name: inspected.doc.name,
            about: trustedTrailers.about ?? inspected.doc.description ?? "",
            icon: trustedTrailers.icon ?? inspected.doc.icon ?? "",
            ownerId: trustedTrailers.authorId ?? null,
            ownerName: trustedTrailers.authorName ?? meta.authorName ?? "Team member",
            audience: trustedTrailers.audience ?? "opt_in",
            state: "waiting",
            recalled: false,
            stateReason: "",
            release: 0,
            latestCommit: null,
            latestHash: null,
            at: meta.at,
          });
        }
        ctx.store.insertHubAppApproval({
          id: approvalId,
          appId,
          releaseNumber: trustedTrailers.release ?? nextRelease,
          pendingRef,
          commitSha: oid,
          hash: inspected.hash,
          name: inspected.doc.name,
          about: trustedTrailers.about ?? inspected.doc.description ?? "",
          icon: trustedTrailers.icon ?? inspected.doc.icon ?? "",
          audience: trustedTrailers.audience ?? "opt_in",
          authorId: trustedTrailers.authorId ?? null,
          authorName: trustedTrailers.authorName ?? meta.authorName ?? "Team member",
          words: trustedTrailers.words ?? meta.subject ?? "Pending release",
          reads: caps.reads,
          writes: caps.writes,
          changes: ["Recovered pending submission after restart."],
          screenshots: [],
          requiresApprovalReason: "Requires admin approval before the company can see it.",
          docJson: inspected.docJson,
          createdAt: meta.at,
        });
      })();
    }
  }

  if (mainOid && (needsMainReconcile || indexedReleases.length > 0)) {
    verifyAppRepoReadBack(ctx, appId);
  }

  return { indexedReleases, app: ctx.store.getHubApp(appId) };
}

/**
 * Startup reconciliation across all `/git/apps/*.git` repositories plus verification of
 * stored image blobs referenced by waiting approvals and company profile.
 * Fast path: reads 41-byte `refs/heads/main`, tag, and SQLite metadata (zero git spawns when in sync).
 */
export function reconcileAllAppRepos(ctx: HubContext): number {
  const appsDir = join(ctx.reposDir, "apps");
  let reconciled = 0;
  if (existsSync(appsDir)) {
    for (const entry of readdirSync(appsDir)) {
      if (!entry.endsWith(".git")) continue;
      const appId = entry.slice(0, -4);
      if (!HubAppIdSchema.safeParse(appId).success) continue;
      const repoPath = join(appsDir, entry);
      const cleanup = cleanStaleGitRepoArtifacts(repoPath, { log: ctx.log });
      const mainOid = readRefOidFast(repoPath, "refs/heads/main");
      const existing = ctx.store.getHubApp(appId);
      const existingRelMeta = existing && existing.release > 0 ? ctx.store.getHubAppReleaseMeta(appId, existing.release) : null;
      const existingTagOid = existing && existing.release > 0 ? readRefOidFast(repoPath, `refs/tags/r${existing.release}`) : null;
      const hasPending = hasAnyPendingRef(repoPath);
      const outOfSync = Boolean(
        mainOid &&
          (!existing ||
            existing.latestCommit !== mainOid ||
            !existingRelMeta ||
            existingRelMeta.commitSha !== mainOid ||
            existingRelMeta.hash !== existing.latestHash ||
            existingTagOid !== mainOid),
      );
      const hadStaleArtifacts =
        cleanup.removedLocks.length > 0 || cleanup.removedTempRefs.length > 0 || cleanup.removedTempFiles.length > 0;
      if (outOfSync || hasPending || (mainOid && hadStaleArtifacts)) {
        const res = reconcileAppRepoUnlocked(ctx, appId);
        if (mainOid) verifyAppRepoReadBack(ctx, appId);
        if (res.indexedReleases.length > 0 || hasPending || hadStaleArtifacts) reconciled++;
      }
    }
  }

  // Verify every image blob referenced by waiting approvals or company profile is readable & valid.
  const waitingApprovals = ctx.store.listHubAppApprovals({ status: "waiting", limit: 500 });
  for (const apr of waitingApprovals) {
    for (const shot of apr.screenshots) {
      const hash = extractHubImageHash(shot);
      if (hash && !readSafeImageBlob(ctx, hash)) {
        throw new Error(`Approval "${apr.id}" references a missing or corrupt image blob (${hash.slice(0, 12)}).`);
      }
    }
  }
  const companySetting = ctx.store.getSetting<{ icon?: unknown }>("company_profile")?.value;
  if (typeof companySetting?.icon === "string") {
    const hash = extractHubCompanyIconHash(companySetting.icon) ?? extractHubImageHash(companySetting.icon);
    if (hash && !readSafeImageBlob(ctx, hash)) {
      throw new Error(`Company picture references a missing or corrupt image blob (${hash.slice(0, 12)}).`);
    }
  }

  return reconciled;
}

/**
 * Look up a stored idempotency record and enforce that a reused `requestId` carries the exact
 * same canonical request content (otherwise throws `AppConflictError` -> HTTP 409).
 */
export function checkIdempotencyReplay<T>(
  ctx: HubContext,
  scope: string,
  actorKey: string,
  requestId: string,
  requestHash: string,
): { hit: true; statusCode: number; payload: T } | { hit: false } {
  const prev = ctx.store.getIdempotencyRecord(scope, actorKey, requestId);
  if (!prev) return { hit: false };
  if (prev.requestHash !== requestHash) {
    throw new AppConflictError(
      "This requestId was already used with different content. Use a new requestId for a different change.",
    );
  }
  return { hit: true, statusCode: prev.statusCode, payload: JSON.parse(prev.responseJson) as T };
}

// ---------------------------------------------------------------------------
// Typed domain errors for clean HTTP status mapping
// ---------------------------------------------------------------------------

export class AppValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(issues[0] ?? "App validation failed.");
  }
}

export class AppForbiddenError extends Error {}
export class AppConflictError extends Error {}
export class AppNotFoundError extends Error {}

// ---------------------------------------------------------------------------
// `pre-receive` hook validation for `/git/apps/<id>.git`
// ---------------------------------------------------------------------------

/** Enumerate every commit new to the repository in a push update (merges included). */
export function listNewPushCommits(repoPath: string, oldOid: string, newOid: string): string[] {
  if (newOid === ZERO_OID || oldOid === newOid) return [];
  const revArgs =
    oldOid !== ZERO_OID
      ? ["rev-list", "--reverse", `${oldOid}..${newOid}`]
      : ["rev-list", "--reverse", newOid];
  return gitRun(repoPath, revArgs)
    .stdout.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function validateAppPreReceive(
  repoPath: string,
  updates: readonly { oldOid: string; newOid: string; refName: string }[],
  opts: { role?: HubUserRole; appLocks?: readonly string[] } = {},
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  for (const u of updates) {
    if (u.refName.startsWith("refs/tags/")) {
      errors.push(`Release tags are managed by Helm Hub and cannot be pushed, changed, or deleted (${u.refName}).`);
      continue;
    }
    if (u.refName.startsWith("refs/pending/")) {
      errors.push(`Pending approval refs cannot be pushed directly (${u.refName}).`);
      continue;
    }
    if (u.refName !== "refs/heads/main") {
      errors.push(`Only the main branch can be pushed (refused ${u.refName}).`);
      continue;
    }
    if (u.newOid === ZERO_OID) {
      errors.push("Cannot delete the main branch.");
      continue;
    }
    if (u.oldOid !== ZERO_OID) {
      const anc = gitRun(repoPath, ["merge-base", "--is-ancestor", u.oldOid, u.newOid], { allowFail: true });
      if (anc.exitCode !== 0) {
        errors.push("History cannot be rewritten on main. Pull the latest release and push a fast-forward commit.");
        continue;
      }
    }

    // Inspect EVERY commit that is new to the repository in this push (merges included).
    const newCommits = listNewPushCommits(repoPath, u.oldOid, u.newOid);
    const toCheck = newCommits.length > 0 ? newCommits : [u.newOid];
    let tipDoc: AppDoc | null = null;
    for (const commitOid of toCheck) {
      const inspected = inspectAndAssembleAppCommit(repoPath, commitOid);
      if (!inspected.ok) {
        const prefix = commitOid === u.newOid ? "" : `Commit ${commitOid.slice(0, 8)}: `;
        for (const e of inspected.errors) errors.push(`${prefix}${e}`);
      } else if (commitOid === u.newOid) {
        tipDoc = inspected.doc;
      }
    }

    // Enforce admin-locked app fields and admin-only script changes for non-admin pushers.
    if (tipDoc && opts.role && opts.role !== "admin") {
      const prevInspected = u.oldOid !== ZERO_OID ? inspectAndAssembleAppCommit(repoPath, u.oldOid) : null;
      const prevDoc = prevInspected && prevInspected.ok ? prevInspected.doc : null;
      const scriptChanges = describeScriptChanges(prevDoc, tipDoc);
      if (scriptChanges.length > 0) {
        errors.push(`${scriptChanges.join(" ")} Adding or changing a script requires admin approval.`);
      }
      if (prevDoc && opts.appLocks && opts.appLocks.length > 0) {
        const violations = findLockedChanges(opts.appLocks, prevDoc, tipDoc, { itemKind: "app" });
        if (violations.length > 0) {
          errors.push(violations[0]?.message ?? "Only admins can change locked parts of this app.");
        }
      }
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

// ---------------------------------------------------------------------------
// Hook CLI entrypoint (invoked directly by `<repo>/hooks/pre-receive`)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const stdin = readFileSync(0, "utf8");
  const updates = stdin
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [oldOid = "", newOid = "", refName = ""] = line.split(/\s+/);
      return { oldOid, newOid, refName };
    });

  const kind = process.env.HELM_GIT_HOOK_KIND ?? "app";
  const repoPath = process.cwd();

  const runHook = async () => {
    let result: { ok: true } | { ok: false; errors: string[] };
    const role = (process.env.HELM_GIT_HOOK_ROLE as "person" | "editor" | "admin") || "editor";
    if (kind === "setup") {
      const { validateSetupPreReceive } = await import("./setup-git");
      result = validateSetupPreReceive(repoPath, updates, { role });
    } else {
      let appLocks: string[] = [];
      try {
        if (process.env.HELM_GIT_HOOK_APP_LOCKS) {
          const parsed = JSON.parse(process.env.HELM_GIT_HOOK_APP_LOCKS) as unknown;
          if (Array.isArray(parsed)) appLocks = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        appLocks = [];
      }
      result = validateAppPreReceive(repoPath, updates, { role, appLocks });
    }

    if (!result.ok) {
      process.stderr.write("Helm Hub refused this push:\n");
      for (const err of result.errors) {
        process.stderr.write(`  - ${err}\n`);
      }
      process.exit(1);
    }
    process.exit(0);
  };

  void runHook().catch((err: unknown) => {
    process.stderr.write(`Helm Hub hook error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

// Keep unused import check happy if AppIdSchema is useful to callers
export { AppIdSchema };
