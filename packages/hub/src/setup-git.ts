import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  HubMasterTemplateSchema,
  type HubUserRole,
  type PageId,
  type QueryId,
  SetupItemKindSchema,
  type SetupItemKind,
  canonicalAppDoc,
  canonicalJson,
  checkSetupItemLocks,
  cleanAddressSecrets,
  createBlankApp,
  hashAppDoc,
  prettyCanonicalJson,
  refuseAddressSecrets,
  sha256Hex,
  staticCheckApp,
} from "@helm/protocol";
import { z } from "zod";
import {
  APP_REPO_LIMITS,
  AppConflictError,
  AppForbiddenError,
  AppNotFoundError,
  AppValidationError,
  type HubAppSetupBookkeeper,
  ZERO_OID,
  appRepoPath,
  buildAppCommitMessage,
  checkIdempotencyReplay,
  commitFilesFastImport,
  ensureHookedBareRepo,
  getCommitSealKey,
  gitRun,
  listCommitTree,
  listNewPushCommits,
  parseCommitMetadata,
  prependChangesMd,
  readBlobsBatch,
  readRefOidFast,
  reconcileAppRepoUnlocked,
  scanRawTextForSecrets,
  serializeAppRepoFiles,
  slugifyAppId,
  verifyAppRepoReadBack,
} from "./apps-git";
import { isAdmin, isEditor, type Principal } from "./auth";
import { withRepoLock, type HubContext } from "./context";
import { nowIso, type HubSetupReleaseRecord, type HubUser } from "./db";
import { cleanStaleGitRepoArtifacts, listGitLockFiles, listStrayInternalRefs } from "./repo-hygiene";

const LEGACY_MASTER_TEMPLATE_KEY = "master_template";
const legacyOrgRepoPath = (ctx: HubContext): string => join(ctx.reposDir, "org", "shared.git");

/**
 * Company Setup Git repository engine (`/git/setup.git`), secret stripping for
 * "Give this to everybody", accidental bulk-wipe guard, one-click rollback,
 * crash-safe Git -> SQLite reconciliation, and one-time migration from legacy
 * `master_template` + `org/shared.git`.
 */

export const SETUP_MIGRATION_SETTING_KEY = "apps_legacy_migrated_v1";

export const SetupItemWhoSchema = z.union([
  z.literal("everybody"),
  z.strictObject({ role: z.enum(["person", "editor", "admin"]) }),
]);
export type SetupItemWho = z.infer<typeof SetupItemWhoSchema>;

export const SetupItemSchema = z.strictObject({
  kind: SetupItemKindSchema,
  id: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(200),
  who: SetupItemWhoSchema.default("everybody"),
  must: z.boolean().default(false),
  locked: z.array(z.string().trim().min(1).max(160)).max(50).default([]),
  data: z.record(z.string(), z.unknown()),
});
export type SetupItem = z.infer<typeof SetupItemSchema>;

export const SetupDocSchema = z.strictObject({
  schemaVersion: z.literal(1).default(1),
  name: z.string().trim().min(1).max(120).default("Company Setup"),
  description: z.string().max(2000).default(""),
  items: z.array(SetupItemSchema).max(500).default([]),
});
export type SetupDoc = z.infer<typeof SetupDocSchema>;

export const setupRepoPath = (ctx: HubContext): string => join(ctx.reposDir, "setup.git");

export const setupItemKey = (item: Pick<SetupItem, "kind" | "id">): string => `${item.kind}:${item.id}`;

export function emptySetupDoc(): SetupDoc {
  return {
    schemaVersion: 1,
    name: "Company Setup",
    description: "",
    items: [],
  };
}

export function canonicalSetupDoc(doc: SetupDoc): SetupDoc {
  const items = [...doc.items]
    .map((item) => ({
      kind: item.kind,
      id: item.id,
      label: item.label,
      who: item.who,
      must: Boolean(item.must),
      locked: [...new Set(item.locked ?? [])].sort(),
      data: item.data,
    }))
    .sort((a, b) => (a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind.localeCompare(b.kind)));
  return JSON.parse(
    canonicalJson({
      schemaVersion: 1,
      name: doc.name,
      description: doc.description ?? "",
      items,
    }),
  ) as SetupDoc;
}

export function hashSetupDoc(doc: SetupDoc): string {
  return sha256Hex(canonicalJson(canonicalSetupDoc(doc)));
}

export function isAdminOnlySetupItem(item: Pick<SetupItem, "who">): boolean {
  return item.who !== "everybody" && item.who.role === "admin";
}

export function setupItemAppliesToRole(item: SetupItem, role: HubUserRole): boolean {
  if (item.who === "everybody") return true;
  return item.who.role === role;
}

export function filterSetupForRole(doc: SetupDoc, role: HubUserRole): SetupItem[] {
  return doc.items.filter((i) => setupItemAppliesToRole(i, role));
}

export function filterSetupVisibleToEditor(doc: SetupDoc): SetupDoc {
  return { ...doc, items: doc.items.filter((i) => !isAdminOnlySetupItem(i)) };
}

// ---------------------------------------------------------------------------
// Secret stripping (for "Give this to everybody") & validation
// ---------------------------------------------------------------------------

/** Short explicit allowlist of non-secret HTTP protocol/version headers. */
export const HARMLESS_HEADER_NAMES: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "user-agent",
  "cache-control",
  "x-api-version",
  "anthropic-version",
  "openai-beta",
  "mcp-protocol-version",
]);

const SECRET_REF_RE = /^\$\{secret:[\w./-]+\}$|^secret:[\w./-]+$/i;
const SECRET_FIELD_KEY_RE =
  /(?:^|[_-])(?:api_?key|access_?token|refresh_?token|id_?token|password|passwd|secret|client_?secret|private_?key|bearer_?token|auth_?token|token|credential)$/i;
const SECRET_FIELD_CAMEL_RE =
  /(?:ApiKey|AccessToken|RefreshToken|IdToken|Password|Passwd|Secret|PrivateKey|BearerToken|AuthToken|Token|Credential)$/;

function isSecretFieldKey(key: string): boolean {
  return SECRET_FIELD_KEY_RE.test(key) || SECRET_FIELD_CAMEL_RE.test(key);
}

function isSecretReferenceString(v: string): boolean {
  const trimmed = v.trim();
  if (SECRET_REF_RE.test(trimmed)) return true;
  // Allow `"Bearer ${secret:my_token}"`, `"Basic ${secret:my_cred}"`, etc.
  if (/^(?:Bearer|Basic|Token|ApiKey)\s+\$\{secret:[\w./-]+\}$/i.test(trimmed)) return true;
  return false;
}

function stripUrlSecrets(urlStr: string, stripped: string[], path: string): string {
  const cleaned = cleanAddressSecrets(urlStr);
  if (cleaned.hadSecrets) {
    for (const reason of cleaned.reasons) {
      stripped.push(`${path} (${reason})`);
    }
    return cleaned.uncleanable ? "" : cleaned.cleanedUrl;
  }
  return urlStr;
}

function stripSecretsDeep(value: unknown, path: string, stripped: string[]): unknown {
  if (typeof value === "string") {
    if (isSecretReferenceString(value)) return value;
    if (/^(?:https?|wss?):\/\//i.test(value)) {
      const cleaned = stripUrlSecrets(value, stripped, path);
      if (scanRawTextForSecrets(cleaned, path).length > 0) {
        stripped.push(path);
        return "";
      }
      return cleaned;
    }
    if (scanRawTextForSecrets(value, path).length > 0) {
      stripped.push(path);
      return "";
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => stripSecretsDeep(v, `${path}[${i}]`, stripped));
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const nextPath = path ? `${path}.${k}` : k;
      // Strip raw HTTP headers (except short allowlist of harmless protocol headers) and all literal env vars.
      if (k === "headers" && v && typeof v === "object" && !Array.isArray(v)) {
        const cleanMap: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(v as Record<string, unknown>)) {
          if (typeof hv !== "string") continue;
          const trimmed = hv.trim();
          if (!trimmed) continue;
          if (isSecretReferenceString(trimmed)) {
            cleanMap[hk] = hv;
          } else if (
            HARMLESS_HEADER_NAMES.has(hk.trim().toLowerCase()) &&
            scanRawTextForSecrets(trimmed, `${nextPath}.${hk}`).length === 0
          ) {
            cleanMap[hk] = hv;
          } else {
            stripped.push(`${nextPath}.${hk}`);
          }
        }
        if (Object.keys(cleanMap).length > 0) out[k] = cleanMap;
        continue;
      }
      if (k === "env" && v && typeof v === "object" && !Array.isArray(v)) {
        const cleanMap: Record<string, string> = {};
        for (const [ek, ev] of Object.entries(v as Record<string, unknown>)) {
          if (typeof ev === "string" && isSecretReferenceString(ev)) {
            cleanMap[ek] = ev;
          } else if (typeof ev === "string" && ev.trim() !== "") {
            stripped.push(`${nextPath}.${ek}`);
          }
        }
        if (Object.keys(cleanMap).length > 0) out[k] = cleanMap;
        continue;
      }
      if (isSecretFieldKey(k)) {
        if (typeof v === "string" && isSecretReferenceString(v)) {
          out[k] = v;
        } else if (v !== undefined && v !== null && v !== "") {
          stripped.push(nextPath);
        }
        continue;
      }
      out[k] = stripSecretsDeep(v, nextPath, stripped);
    }
    return out;
  }
  return value;
}

/**
 * Strip all literal secrets/tokens from a setup item (used by "Give this to everybody").
 * Keeps OAuth config and named `${secret:key}` prompts intact.
 */
export function stripSetupItemSecrets(item: SetupItem): { item: SetupItem; stripped: string[] } {
  const stripped: string[] = [];
  const cleanData = stripSecretsDeep(item.data, "data", stripped) as Record<string, unknown>;
  return {
    item: { ...item, data: cleanData },
    stripped,
  };
}

export function validateSetupDoc(raw: unknown): { ok: true; doc: SetupDoc } | { ok: false; errors: string[] } {
  const parsed = SetupDocSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => (i.path.length ? `setup.json (${i.path.join(".")}): ${i.message}` : `setup.json: ${i.message}`)),
    };
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed.data.items) {
    const key = setupItemKey(item);
    if (seen.has(key)) errors.push(`Duplicate setup item "${key}".`);
    seen.add(key);

    // Reject literal secrets inside item.data (while allowing `${secret:...}` references).
    const checkObj = (val: unknown, path: string) => {
      if (typeof val === "string") {
        if (isSecretReferenceString(val)) return;
        if (/^(?:https?|wss?):\/\//i.test(val.trim())) {
          const urlErr = refuseAddressSecrets(val.trim(), path);
          if (urlErr) {
            errors.push(urlErr);
            return;
          }
        }
        for (const err of scanRawTextForSecrets(val, path)) errors.push(err);
        return;
      }
      if (Array.isArray(val)) {
        val.forEach((v, i) => checkObj(v, `${path}[${i}]`));
        return;
      }
      if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          const nextPath = `${path}.${k}`;
          if (k === "headers" && v && typeof v === "object" && !Array.isArray(v)) {
            for (const [hk, hv] of Object.entries(v as Record<string, unknown>)) {
              if (typeof hv !== "string" || hv.trim() === "") continue;
              if (isSecretReferenceString(hv)) continue;
              if (HARMLESS_HEADER_NAMES.has(hk.trim().toLowerCase())) {
                for (const err of scanRawTextForSecrets(hv, `${nextPath}.${hk}`)) errors.push(err);
                continue;
              }
              errors.push(
                `Remove literal header "${hk}" in ${nextPath}.${hk} — use OAuth sign-in or a \${secret:name} placeholder so each person uses their own login.`,
              );
            }
            continue;
          }
          if (k === "env" && v && typeof v === "object" && !Array.isArray(v)) {
            for (const [ek, ev] of Object.entries(v as Record<string, unknown>)) {
              if (typeof ev !== "string" || ev.trim() === "") continue;
              if (isSecretReferenceString(ev)) continue;
              errors.push(
                `Remove literal environment value "${ek}" in ${nextPath}.${ek} — use a \${secret:name} placeholder so each person supplies their own secret.`,
              );
            }
            continue;
          }
          if (isSecretFieldKey(k) && typeof v === "string" && v.trim() !== "" && !isSecretReferenceString(v)) {
            errors.push(`Remove literal secret in ${nextPath} — use OAuth sign-in or a \${secret:name} placeholder so each person uses their own login.`);
            continue;
          }
          checkObj(v, nextPath);
        }
      }
    };
    checkObj(item.data, `setup.json items[${key}].data`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, doc: canonicalSetupDoc(parsed.data) };
}

// ---------------------------------------------------------------------------
// Diffing, per-role preview & accidental bulk-wipe guard
// ---------------------------------------------------------------------------

export interface SetupDiff {
  added: { key: string; kind: SetupItemKind; id: string; label: string }[];
  changed: { key: string; kind: SetupItemKind; id: string; label: string }[];
  removed: { key: string; kind: SetupItemKind; id: string; label: string }[];
  removedCount: number;
  lockedChanged: boolean;
  lockedViolationReason: string | null;
  adminOnlyChanged: boolean;
  perRole: Record<HubUserRole, { count: number; items: { key: string; label: string; must: boolean }[] }>;
}

export function diffSetupDocs(previous: SetupDoc, next: SetupDoc): SetupDiff {
  const prevMap = new Map(previous.items.map((i) => [setupItemKey(i), i]));
  const nextMap = new Map(next.items.map((i) => [setupItemKey(i), i]));

  const added: SetupDiff["added"] = [];
  const changed: SetupDiff["changed"] = [];
  const removed: SetupDiff["removed"] = [];
  let lockedChanged = false;
  let lockedViolationReason: string | null = null;
  let adminOnlyChanged = false;

  for (const [key, item] of nextMap) {
    const prev = prevMap.get(key);
    if (!prev) {
      added.push({ key, kind: item.kind, id: item.id, label: item.label });
      if (isAdminOnlySetupItem(item)) adminOnlyChanged = true;
    } else if (canonicalJson(prev) !== canonicalJson(item)) {
      changed.push({ key, kind: item.kind, id: item.id, label: item.label });
      if (isAdminOnlySetupItem(prev) || isAdminOnlySetupItem(item)) adminOnlyChanged = true;
    }
    const lockCheck = checkSetupItemLocks(prev, item, { itemKind: item.kind });
    if (lockCheck.violated) {
      lockedChanged = true;
      lockedViolationReason ??= lockCheck.changes[0]?.message ?? null;
    }
  }
  for (const [key, prev] of prevMap) {
    if (!nextMap.has(key)) {
      removed.push({ key, kind: prev.kind, id: prev.id, label: prev.label });
      if (isAdminOnlySetupItem(prev)) adminOnlyChanged = true;
      const lockCheck = checkSetupItemLocks(prev, undefined, { itemKind: prev.kind });
      if (lockCheck.violated) {
        lockedChanged = true;
        lockedViolationReason ??= lockCheck.changes[0]?.message ?? null;
      }
    }
  }

  const perRole = {
    person: {
      count: 0,
      items: [] as { key: string; label: string; must: boolean }[],
    },
    editor: {
      count: 0,
      items: [] as { key: string; label: string; must: boolean }[],
    },
    admin: {
      count: 0,
      items: [] as { key: string; label: string; must: boolean }[],
    },
  };
  for (const role of ["person", "editor", "admin"] as const) {
    const list = filterSetupForRole(next, role).map((i) => ({ key: setupItemKey(i), label: i.label, must: i.must }));
    perRole[role] = { count: list.length, items: list };
  }

  return { added, changed, removed, removedCount: removed.length, lockedChanged, lockedViolationReason, adminOnlyChanged, perRole };
}

export function isAccidentalBulkWipe(previous: SetupDoc, next: SetupDoc): boolean {
  const prevCount = previous.items.length;
  if (prevCount === 0) return false;
  if (next.items.length === 0) return true;
  const diff = diffSetupDocs(previous, next);
  return prevCount >= 4 && diff.removedCount >= Math.ceil(prevCount * 0.6);
}

// ---------------------------------------------------------------------------
// Git serialization & `pre-receive` validation for `/git/setup.git`
// ---------------------------------------------------------------------------

function renderSetupReadme(doc: SetupDoc): string {
  const lines = [`# ${doc.name}`, ""];
  if (doc.description.trim()) lines.push(doc.description.trim(), "");
  lines.push(`Items: ${doc.items.length}`, "");
  for (const item of doc.items) {
    const who = item.who === "everybody" ? "everybody" : item.who.role;
    lines.push(`- \`${item.kind}:${item.id}\` — ${item.label} (${who}${item.must ? ", required" : ""})`);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function serializeSetupRepoFiles(
  doc: SetupDoc,
  meta: { release: number; words: string; at: string; previousChangesMd?: string | null },
): { files: Map<string, string>; canonical: SetupDoc; setupJson: string; hash: string } {
  const canonical = canonicalSetupDoc(doc);
  const setupJson = canonicalJson(canonical);
  const hash = sha256Hex(setupJson);
  const files = new Map<string, string>();
  files.set("setup.json", prettyCanonicalJson(canonical));
  files.set("README.md", renderSetupReadme(canonical));
  files.set("CHANGES.md", prependChangesMd(meta.previousChangesMd ?? null, meta.release, meta.words, meta.at));
  return { files, canonical, setupJson, hash };
}

export function inspectSetupCommit(
  repoPath: string,
  commitOid: string,
): { ok: true; doc: SetupDoc; setupJson: string; hash: string } | { ok: false; errors: string[] } {
  const entries = listCommitTree(repoPath, commitOid);
  const errors: string[] = [];
  if (entries.length === 0) return { ok: false, errors: ["Repository is empty: setup.json is required."] };
  if (entries.length > 20) return { ok: false, errors: [`Setup repository has too many files (${entries.length}; maximum is 20).`] };

  let totalBytes = 0;
  let setupEntry = null as (typeof entries)[number] | null;
  for (const e of entries) {
    if (e.mode === "120000") errors.push(`Symlinks are not allowed in the setup repository: ${e.path}`);
    else if (e.mode === "160000" || e.type === "commit") errors.push(`Submodules are not allowed in the setup repository: ${e.path}`);
    else if (e.size > APP_REPO_LIMITS.maxFileBytes) errors.push(`File ${e.path} exceeds the 1 MB size limit.`);
    else if (e.path !== "setup.json" && e.path !== "README.md" && e.path !== "CHANGES.md") {
      errors.push(`Unsupported file in setup repository: ${e.path}. Only setup.json, README.md, and CHANGES.md are allowed.`);
    }
    totalBytes += e.size;
    if (totalBytes > APP_REPO_LIMITS.maxTotalBytes) {
      errors.push("Setup repository exceeds the 5 MB total size limit.");
      break;
    }
    if (e.path === "setup.json") setupEntry = e;
  }
  if (!setupEntry) errors.push("setup.json is required at the repository root.");
  if (errors.length > 0) return { ok: false, errors };

  const blobs = readBlobsBatch(repoPath, entries.map((e) => e.oid));
  for (const e of entries) {
    const text = blobs.get(e.oid) ?? "";
    if (text.includes("\0")) errors.push(`Binary file is not allowed: ${e.path}`);
    if (e.path !== "setup.json") {
      for (const err of scanRawTextForSecrets(text, e.path)) errors.push(err);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(blobs.get(setupEntry!.oid) ?? "");
  } catch (err) {
    return { ok: false, errors: [`setup.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const validated = validateSetupDoc(parsedRaw);
  if (!validated.ok) return validated;
  const setupJson = canonicalJson(validated.doc);
  return { ok: true, doc: validated.doc, setupJson, hash: sha256Hex(setupJson) };
}

export function validateSetupPreReceive(
  repoPath: string,
  updates: readonly { oldOid: string; newOid: string; refName: string }[],
  opts: { role: HubUserRole },
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  for (const u of updates) {
    if (u.refName.startsWith("refs/tags/")) {
      errors.push(`Release tags are managed by Helm Hub and cannot be pushed, changed, or deleted (${u.refName}).`);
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
    let tipDoc: SetupDoc | null = null;
    for (const commitOid of toCheck) {
      const inspected = inspectSetupCommit(repoPath, commitOid);
      if (!inspected.ok) {
        const prefix = commitOid === u.newOid ? "" : `Commit ${commitOid.slice(0, 8)}: `;
        for (const e of inspected.errors) errors.push(`${prefix}${e}`);
      } else if (commitOid === u.newOid) {
        tipDoc = inspected.doc;
      }
    }
    if (!tipDoc) continue;

    const prevDoc =
      u.oldOid !== ZERO_OID
        ? (() => {
            const p = inspectSetupCommit(repoPath, u.oldOid);
            return p.ok ? p.doc : emptySetupDoc();
          })()
        : emptySetupDoc();

    const diff = diffSetupDocs(prevDoc, tipDoc);
    if (opts.role !== "admin" && diff.lockedChanged) {
      errors.push(diff.lockedViolationReason ?? "Only admins can add, remove, or change locked fields in the company setup.");
    }
    if (opts.role !== "admin" && diff.adminOnlyChanged) {
      errors.push("Only admins can view or change admin-only setup items.");
    }

    if (isAccidentalBulkWipe(prevDoc, tipDoc)) {
      const msg = gitRun(repoPath, ["show", "-s", "--format=%B", u.newOid]).stdout;
      if (!/Allow-Bulk-Remove:\s*true/i.test(msg)) {
        errors.push(
          `Refused: this push removes ${diff.removedCount} of ${prevDoc.items.length} company setup items (looks like an accidental wipe). Include "Allow-Bulk-Remove: true" in the commit message if intentional, or use the Hub dashboard.`,
        );
      }
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

// ---------------------------------------------------------------------------
// Locked Setup operations: get current, release, give, rollback, reconcile
// ---------------------------------------------------------------------------

export class SetupRemovalConfirmError extends Error {
  constructor(
    readonly diff: SetupDiff,
    message = `This release removes ${diff.removedCount} item${diff.removedCount === 1 ? "" : "s"} from the company setup. Confirm removals to continue.`,
  ) {
    super(message);
  }
}

export interface SetupConflictClash {
  key: string;
  kind: SetupItemKind | "setup";
  id: string;
  label: string;
  changedBy: string;
  changedAt: string;
  changedInRelease: number;
  mine: SetupItem | null;
  theirs: SetupItem | null;
  base: SetupItem | null;
  summary: string;
}

export class SetupMergeConflictError extends Error {
  constructor(
    readonly currentRelease: number,
    readonly baseRelease: number | null,
    readonly clashes: SetupConflictClash[],
    readonly currentDoc: SetupDoc,
    readonly mergedNonConflictingItems: SetupItem[],
    message = "Someone else changed some of the same items while you were editing.",
  ) {
    super(message);
  }
}

function findItemChangeAttribution(
  history: readonly ProjectedSetupRelease[],
  baseRelease: number,
  latestRelease: number,
): Map<string, { changedBy: string; changedAt: string; changedInRelease: number }> {
  const attribution = new Map<string, { changedBy: string; changedAt: string; changedInRelease: number }>();
  const baseEntry = baseRelease > 0 ? history.find((r) => r.number === baseRelease) : undefined;
  let prevDoc: SetupDoc = baseEntry ? baseEntry.doc : emptySetupDoc();
  let prevMap = new Map(prevDoc.items.map((i) => [setupItemKey(i), i]));

  for (const rel of history) {
    if (rel.number <= baseRelease || rel.number > latestRelease) continue;
    const doc = rel.doc;
    const curMap = new Map(doc.items.map((i) => [setupItemKey(i), i]));
    const who = {
      changedBy: rel.authorName || "Another admin",
      changedAt: rel.at,
      changedInRelease: rel.number,
    };
    const keys = new Set([...prevMap.keys(), ...curMap.keys()]);
    for (const k of keys) {
      if (canonicalJson(prevMap.get(k) ?? null) !== canonicalJson(curMap.get(k) ?? null)) {
        attribution.set(k, who);
      }
    }
    if (prevDoc.name !== doc.name) attribution.set("setup:name", who);
    if (prevDoc.description !== doc.description) attribution.set("setup:description", who);
    prevDoc = doc;
    prevMap = curMap;
  }
  return attribution;
}

function mergeSetupDocsThreeWay(
  history: readonly ProjectedSetupRelease[],
  baseRelease: number,
  latestEntry: ProjectedSetupRelease,
  baseDoc: SetupDoc,
  mineDoc: SetupDoc,
  theirsDoc: SetupDoc,
): { ok: true; doc: SetupDoc } | { ok: false; clashes: SetupConflictClash[]; mergedNonConflictingItems: SetupItem[] } {
  const baseMap = new Map(baseDoc.items.map((i) => [setupItemKey(i), i]));
  const mineMap = new Map(mineDoc.items.map((i) => [setupItemKey(i), i]));
  const theirsMap = new Map(theirsDoc.items.map((i) => [setupItemKey(i), i]));
  const allKeys = [...new Set([...baseMap.keys(), ...mineMap.keys(), ...theirsMap.keys()])].sort();

  const attribution = findItemChangeAttribution(history, baseRelease, latestEntry.number);
  const fallbackActor = {
    changedBy: latestEntry.authorName || "Another admin",
    changedAt: latestEntry.at,
    changedInRelease: latestEntry.number,
  };

  const mergedItems: SetupItem[] = [];
  const clashes: SetupConflictClash[] = [];

  for (const key of allKeys) {
    const baseItem = baseMap.get(key) ?? null;
    const mineItem = mineMap.get(key) ?? null;
    const theirsItem = theirsMap.get(key) ?? null;
    const mineChanged = canonicalJson(baseItem) !== canonicalJson(mineItem);
    const theirsChanged = canonicalJson(baseItem) !== canonicalJson(theirsItem);

    if (!mineChanged) {
      if (theirsItem) mergedItems.push(theirsItem);
      continue;
    }
    if (!theirsChanged) {
      if (mineItem) mergedItems.push(mineItem);
      continue;
    }
    if (canonicalJson(mineItem) === canonicalJson(theirsItem)) {
      if (mineItem) mergedItems.push(mineItem);
      continue;
    }

    // True clash: both changed this same item differently!
    const ref = (theirsItem ?? mineItem ?? baseItem)!;
    const attr = attribution.get(key) ?? fallbackActor;
    const summary =
      mineItem && theirsItem
        ? `${attr.changedBy} changed "${ref.label}" in Release ${attr.changedInRelease} while you also changed it.`
        : !theirsItem && mineItem
          ? `${attr.changedBy} removed "${ref.label}" in Release ${attr.changedInRelease} while you changed it.`
          : `${attr.changedBy} changed "${ref.label}" in Release ${attr.changedInRelease} while you removed it.`;

    clashes.push({
      key,
      kind: ref.kind,
      id: ref.id,
      label: ref.label,
      changedBy: attr.changedBy,
      changedAt: attr.changedAt,
      changedInRelease: attr.changedInRelease,
      mine: mineItem,
      theirs: theirsItem,
      base: baseItem,
      summary,
    });
    if (theirsItem) mergedItems.push(theirsItem);
  }

  let mergedName = theirsDoc.name;
  if (mineDoc.name !== baseDoc.name) {
    if (theirsDoc.name === baseDoc.name || mineDoc.name === theirsDoc.name) {
      mergedName = mineDoc.name;
    } else {
      const attr = attribution.get("setup:name") ?? fallbackActor;
      clashes.push({
        key: "setup:name",
        kind: "setup",
        id: "name",
        label: "Company setup name",
        changedBy: attr.changedBy,
        changedAt: attr.changedAt,
        changedInRelease: attr.changedInRelease,
        mine: null,
        theirs: null,
        base: null,
        summary: `${attr.changedBy} renamed the setup to "${theirsDoc.name}" in Release ${attr.changedInRelease} while you renamed it to "${mineDoc.name}".`,
      });
    }
  }

  let mergedDescription = theirsDoc.description;
  if (mineDoc.description !== baseDoc.description) {
    if (theirsDoc.description === baseDoc.description || mineDoc.description === theirsDoc.description) {
      mergedDescription = mineDoc.description;
    } else {
      const attr = attribution.get("setup:description") ?? fallbackActor;
      clashes.push({
        key: "setup:description",
        kind: "setup",
        id: "description",
        label: "Company setup description",
        changedBy: attr.changedBy,
        changedAt: attr.changedAt,
        changedInRelease: attr.changedInRelease,
        mine: null,
        theirs: null,
        base: null,
        summary: `${attr.changedBy} updated the setup description in Release ${attr.changedInRelease} while you also changed it.`,
      });
    }
  }

  const canonicalMerged = canonicalSetupDoc({
    schemaVersion: 1,
    name: mergedName,
    description: mergedDescription,
    items: mergedItems,
  });

  if (clashes.length > 0) {
    return { ok: false, clashes, mergedNonConflictingItems: canonicalMerged.items };
  }
  return { ok: true, doc: canonicalMerged };
}

export function visibleSetupDocForRole(doc: SetupDoc, role: HubUserRole): SetupDoc {
  if (role === "admin") return canonicalSetupDoc(doc);
  if (role === "editor") return filterSetupVisibleToEditor(doc);
  return canonicalSetupDoc({ ...doc, items: filterSetupForRole(doc, "person") });
}

function hashHiddenSetupItemsForRole(doc: SetupDoc, role: HubUserRole): string {
  if (role === "admin") return "";
  const visibleKeys = new Set(visibleSetupDocForRole(doc, role).items.map((i) => setupItemKey(i)));
  const hidden = doc.items.filter((i) => !visibleKeys.has(setupItemKey(i)));
  return sha256Hex(canonicalJson(hidden));
}

export interface ProjectedSetupRelease {
  /** Role-local sequential release number (1..M; equals DB release number for admins). */
  number: number;
  /** Underlying DB release number. */
  dbNumber: number;
  /** Git commit SHA (admin only; null for non-admin because commit SHA incorporates hidden items). */
  commitSha: string | null;
  /** Hash of the role-visible canonical SetupDoc. */
  hash: string;
  /** Release words guaranteed never to mention hidden items or hidden release numbers. */
  words: string;
  authorId: string | null;
  authorName: string;
  /** Count of role-visible items in this release. */
  itemCount: number;
  /** Role-local release number rolled back from, if applicable. */
  rolledBackFrom: number | null;
  at: string;
  doc: SetupDoc;
}

export interface ProjectedSetupHistory {
  role: HubUserRole;
  releases: ProjectedSetupRelease[];
  byNumber: Map<number, ProjectedSetupRelease>;
  latest: ProjectedSetupRelease | null;
  currentDoc: SetupDoc;
}

const AUTO_RELEASE_WORDS_RE = /^Company setup release \d+(?:: .*)?\.$/;
const AUTO_ROLLBACK_WORDS_RE = /^Rolled back company setup to release \d+\.?$/;

/**
 * Project the full Company Setup history strictly onto what `role` may see.
 *
 * Non-interference invariant: for `editor` and `person`, every count, size, date, hash,
 * ETag, release number, words summary, and error depends ONLY on items visible to that role
 * — adding, editing, or removing hidden items/releases leaves the projected history untouched.
 */
export function projectSetupHistoryForRole(ctx: HubContext, role: HubUserRole): ProjectedSetupHistory {
  const rows = ctx.store.listHubSetupReleasesWithDocsAsc();
  const releases: ProjectedSetupRelease[] = [];
  const byNumber = new Map<number, ProjectedSetupRelease>();

  if (role === "admin") {
    for (const row of rows) {
      let doc: SetupDoc;
      try {
        doc = canonicalSetupDoc(SetupDocSchema.parse(JSON.parse(row.setupJson)));
      } catch {
        doc = emptySetupDoc();
      }
      const entry: ProjectedSetupRelease = {
        number: row.number,
        dbNumber: row.number,
        commitSha: row.commitSha,
        hash: row.hash,
        words: row.words,
        authorId: row.authorId,
        authorName: row.authorName,
        itemCount: doc.items.length,
        rolledBackFrom: row.rolledBackFrom,
        at: row.at,
        doc,
      };
      releases.push(entry);
      byNumber.set(entry.number, entry);
    }
    const latest = releases.at(-1) ?? null;
    return { role, releases, byNumber, latest, currentDoc: latest?.doc ?? emptySetupDoc() };
  }

  let prevVisibleDoc = emptySetupDoc();
  let prevVisibleHash = hashSetupDoc(prevVisibleDoc);
  let prevHiddenHash = hashHiddenSetupItemsForRole(emptySetupDoc(), role);
  let visibleNum = 0;
  const dbToVisible = new Map<number, number>();

  for (const row of rows) {
    let fullDoc: SetupDoc;
    try {
      fullDoc = canonicalSetupDoc(SetupDocSchema.parse(JSON.parse(row.setupJson)));
    } catch {
      fullDoc = emptySetupDoc();
    }
    const visDoc = visibleSetupDocForRole(fullDoc, role);
    const visHash = hashSetupDoc(visDoc);
    const hidHash = hashHiddenSetupItemsForRole(fullDoc, role);

    if (visHash === prevVisibleHash) {
      // No visible change for this role: omit completely so dates, counts, and release numbers stay invariant.
      prevHiddenHash = hidHash;
      dbToVisible.set(row.number, visibleNum);
      continue;
    }

    visibleNum += 1;
    const visibleKeys = new Set(visDoc.items.map((i) => setupItemKey(i)));
    const hiddenItems = fullDoc.items.filter((i) => !visibleKeys.has(setupItemKey(i)));
    const hiddenChanged = hidHash !== prevHiddenHash;
    const authorUser = row.authorId ? ctx.store.getUser(row.authorId) : null;
    const authorIsHigherRole =
      !authorUser ||
      authorUser.role === "admin" ||
      (role === "person" && authorUser.role === "editor");
    const visDiff = diffSetupDocs(prevVisibleDoc, visDoc);
    const visRolledBackFrom = row.rolledBackFrom !== null ? (dbToVisible.get(row.rolledBackFrom) ?? null) : null;

    let safeWords: string;
    if (hiddenChanged || (hiddenItems.length > 0 && authorIsHigherRole)) {
      // Never expose release words authored by a higher-privilege role while hidden items exist or changed.
      safeWords = summarizeSetupDiffWords(visDiff, visibleNum);
    } else if (AUTO_RELEASE_WORDS_RE.test(row.words)) {
      safeWords = summarizeSetupDiffWords(visDiff, visibleNum);
    } else if (AUTO_ROLLBACK_WORDS_RE.test(row.words) && visRolledBackFrom !== null) {
      safeWords = `Rolled back company setup to release ${visRolledBackFrom}.`;
    } else {
      safeWords = row.words;
    }

    const entry: ProjectedSetupRelease = {
      number: visibleNum,
      dbNumber: row.number,
      commitSha: null,
      hash: visHash,
      words: safeWords,
      authorId: row.authorId,
      authorName: row.authorName,
      itemCount: visDoc.items.length,
      rolledBackFrom: visRolledBackFrom,
      at: row.at,
      doc: visDoc,
    };
    releases.push(entry);
    byNumber.set(entry.number, entry);
    prevVisibleDoc = visDoc;
    prevVisibleHash = visHash;
    prevHiddenHash = hidHash;
    dbToVisible.set(row.number, visibleNum);
  }

  const latest = releases.at(-1) ?? null;
  return { role, releases, byNumber, latest, currentDoc: latest?.doc ?? emptySetupDoc() };
}

export function getCurrentSetupDoc(ctx: HubContext): { release: HubSetupReleaseRecord | null; doc: SetupDoc } {
  const latest = ctx.store.getLatestHubSetupReleaseMeta();
  if (!latest) return { release: null, doc: emptySetupDoc() };
  const full = ctx.store.getHubSetupReleaseWithDoc(latest.number);
  if (!full) return { release: latest, doc: emptySetupDoc() };
  try {
    return { release: latest, doc: canonicalSetupDoc(SetupDocSchema.parse(JSON.parse(full.setupJson))) };
  } catch {
    return { release: latest, doc: emptySetupDoc() };
  }
}

function buildSetupCommitMessage(meta: {
  subject: string;
  release: number;
  words: string;
  authorId: string | null;
  authorName: string;
  rolledBackFrom?: number | null;
}): string {
  const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
  const lines = [clean(meta.subject), ""];
  lines.push(`Helm-Release: ${meta.release}`);
  lines.push(`Helm-Words: ${clean(meta.words)}`);
  if (meta.authorId) lines.push(`Helm-Author-Id: ${clean(meta.authorId)}`);
  lines.push(`Helm-Author-Name: ${clean(meta.authorName)}`);
  if (meta.rolledBackFrom) lines.push(`Helm-Rolled-Back-From: ${meta.rolledBackFrom}`);
  return `${lines.join("\n")}\n`;
}

function revertSetupGitRef(repoPath: string, previousOid: string | null, tagToDelete?: string): void {
  const lines: string[] = [];
  if (previousOid && previousOid !== ZERO_OID) {
    lines.push(`update refs/heads/main ${previousOid}`);
  } else {
    lines.push("delete refs/heads/main");
  }
  if (tagToDelete) lines.push(`delete refs/tags/${tagToDelete}`);
  gitRun(repoPath, ["update-ref", "--stdin"], { input: `${lines.join("\n")}\n`, allowFail: true });
}

interface ReleaseSetupInput {
  doc?: unknown;
  items?: SetupItem[];
  name?: string;
  description?: string;
  baseRelease?: number;
  requestId?: string;
  /** Optional explicit idempotency fingerprint (used by rollback so rollback & release never collide). */
  requestHashOverride?: string;
  words?: string;
  confirmRemovals?: boolean;
  principal: Principal;
  authorUser: HubUser | null;
  rolledBackFrom?: number | null;
  /** When true (HTTP editor saves), automatically preserve hidden admin-only items from previous release. */
  preserveAdminOnlyItems?: boolean;
}

interface ReleaseSetupResult {
  release: HubSetupReleaseRecord;
  /** Projected release metadata computed strictly from what the caller's role may see. */
  visibleRelease: {
    number: number;
    commitSha: string | null;
    hash: string;
    words: string;
    itemCount: number;
    at: string;
  };
  doc: SetupDoc;
  diff: SetupDiff;
  merged?: boolean;
  mergedFromRelease?: number;
  replayed?: boolean;
}

function releaseSetupUnlocked(ctx: HubContext, input: ReleaseSetupInput): ReleaseSetupResult {
  if (!isEditor(input.principal)) {
    throw new AppForbiddenError("Only editors or admins can change the company setup.");
  }
  const actorKey = input.authorUser?.id ?? "admin_key";
  const reqId = input.requestId?.trim() || undefined;
  const reqHash = reqId
    ? input.requestHashOverride ??
      sha256Hex(
        canonicalJson({
          op: input.rolledBackFrom ? "rollback" : "release",
          rolledBackFrom: input.rolledBackFrom ?? null,
          doc: input.doc ?? null,
          items: input.items ?? null,
          name: input.name ?? null,
          description: input.description ?? null,
          baseRelease: input.baseRelease ?? null,
          words: input.words?.trim() ?? "",
          confirmRemovals: Boolean(input.confirmRemovals),
        }),
      )
    : "";

  if (reqId) {
    const replay = checkIdempotencyReplay<Omit<ReleaseSetupResult, "replayed">>(
      ctx,
      "setup.release",
      actorKey,
      reqId,
      reqHash,
    );
    if (replay.hit) return { ...replay.payload, replayed: true };
  }

  const repoPath = setupRepoPath(ctx);
  ensureHookedBareRepo(repoPath);
  reconcileSetupRepoUnlocked(ctx);

  const { release: prevMeta, doc: prevDoc } = getCurrentSetupDoc(ctx);
  const callerIsAdmin = isAdmin(input.principal);
  const callerRole: HubUserRole = callerIsAdmin ? "admin" : "editor";
  const callerProj = projectSetupHistoryForRole(ctx, callerRole);
  const callerLatest = callerProj.latest;
  const callerLatestNum = callerLatest?.number ?? 0;

  const rawDoc =
    input.doc !== undefined
      ? input.doc
      : input.items !== undefined
        ? {
            schemaVersion: 1,
            name: input.name ?? callerProj.currentDoc.name,
            description: input.description ?? callerProj.currentDoc.description,
            items: input.items,
          }
        : null;
  if (rawDoc === null) {
    throw new AppValidationError(["Provide `items` or `doc`."]);
  }
  const validated = validateSetupDoc(rawDoc);
  if (!validated.ok) throw new AppValidationError(validated.errors);

  const existingAdminItems = prevDoc.items.filter((i) => isAdminOnlySetupItem(i));
  const existingAdminKeys = new Set(existingAdminItems.map((i) => setupItemKey(i)));

  if (!callerIsAdmin) {
    for (const item of validated.doc.items) {
      if (isAdminOnlySetupItem(item) || existingAdminKeys.has(setupItemKey(item))) {
        throw new AppForbiddenError("Only admins can view or change admin-only setup items.");
      }
    }
  }

  let targetDoc = validated.doc;
  let merged = false;
  let mergedFromRelease: number | undefined;

  if (!input.rolledBackFrom) {
    if (callerLatest && callerLatestNum > 0) {
      if (input.baseRelease === undefined) {
        const visiblePrev = callerProj.currentDoc;
        throw new SetupMergeConflictError(
          callerLatestNum,
          null,
          [],
          visiblePrev,
          visiblePrev.items,
          `Company setup is currently at Release ${callerLatestNum}. Include baseRelease (the version you started from) so changes are never overwritten silently.`,
        );
      }
      if (input.baseRelease < 0 || input.baseRelease > callerLatestNum) {
        throw new AppValidationError([`Invalid baseRelease ${input.baseRelease} (current release is ${callerLatestNum}).`]);
      }
      if (input.baseRelease !== callerLatestNum) {
        const baseEntry = input.baseRelease === 0 ? null : callerProj.byNumber.get(input.baseRelease) ?? null;
        if (input.baseRelease > 0 && !baseEntry) {
          throw new AppValidationError([`Setup release ${input.baseRelease} was not found.`]);
        }
        if (!callerIsAdmin && baseEntry) {
          const rawBaseRow = ctx.store.getHubSetupReleaseWithDoc(baseEntry.dbNumber);
          if (rawBaseRow) {
            const rawBaseDoc = canonicalSetupDoc(SetupDocSchema.parse(JSON.parse(rawBaseRow.setupJson)));
            const baseAdminKeys = new Set(rawBaseDoc.items.filter((i) => isAdminOnlySetupItem(i)).map((i) => setupItemKey(i)));
            for (const item of validated.doc.items) {
              if (baseAdminKeys.has(setupItemKey(item))) {
                throw new AppForbiddenError("Only admins can view or change admin-only setup items.");
              }
            }
          }
        }
        const mergeBase = baseEntry ? baseEntry.doc : emptySetupDoc();
        const mergePrev = callerProj.currentDoc;
        const mergeRes = mergeSetupDocsThreeWay(
          callerProj.releases,
          input.baseRelease,
          callerLatest,
          mergeBase,
          validated.doc,
          mergePrev,
        );
        if (!mergeRes.ok) {
          throw new SetupMergeConflictError(
            callerLatestNum,
            input.baseRelease,
            mergeRes.clashes,
            mergePrev,
            mergeRes.mergedNonConflictingItems,
          );
        }
        targetDoc = mergeRes.doc;
        merged = true;
        mergedFromRelease = input.baseRelease;
      }
    } else if (input.baseRelease !== undefined && input.baseRelease !== 0) {
      throw new AppValidationError([`Invalid baseRelease ${input.baseRelease} (current release is 0).`]);
    }
  }

  if (!callerIsAdmin && input.preserveAdminOnlyItems && existingAdminItems.length > 0) {
    targetDoc = canonicalSetupDoc({
      ...targetDoc,
      items: [...targetDoc.items, ...existingAdminItems],
    });
  }

  // Never let company setup re-activate a recalled app or distribute an app that is still waiting for approval.
  assertSetupAppsAllowed(ctx, targetDoc);

  const fullDiff = diffSetupDocs(prevDoc, targetDoc);
  const visibleDiff = callerIsAdmin
    ? fullDiff
    : diffSetupDocs(callerProj.currentDoc, filterSetupVisibleToEditor(targetDoc));

  if (!callerIsAdmin && fullDiff.adminOnlyChanged) {
    throw new AppForbiddenError("Only admins can view or change admin-only setup items.");
  }
  if (!callerIsAdmin && fullDiff.lockedChanged) {
    throw new AppForbiddenError(
      fullDiff.lockedViolationReason ?? "Only admins can add, remove, or change locked fields in the company setup.",
    );
  }
  if (visibleDiff.removedCount > 0 && !input.confirmRemovals && !input.rolledBackFrom) {
    throw new SetupRemovalConfirmError(visibleDiff);
  }

  const parentOid = readRefOidFast(repoPath, "refs/heads/main");
  const nextNumber = (prevMeta?.number ?? 0) + 1;
  const at = nowIso();
  const authorId = input.authorUser?.id ?? null;
  const authorName = input.authorUser?.name ?? "Admin";
  const authorEmail = input.authorUser?.email ?? "admin@helm.local";
  const words =
    input.words?.trim() ||
    (input.rolledBackFrom
      ? `Rolled back company setup to release ${input.rolledBackFrom}`
      : summarizeSetupDiffWords(fullDiff, nextNumber));

  const prevChanges = parentOid
    ? (() => {
        const r = gitRun(repoPath, ["show", `${parentOid}:CHANGES.md`], { allowFail: true });
        return r.exitCode === 0 ? r.stdout : null;
      })()
    : null;

  const { files, canonical, setupJson, hash } = serializeSetupRepoFiles(targetDoc, {
    release: nextNumber,
    words,
    at,
    previousChangesMd: prevChanges,
  });

  const tag = `r${nextNumber}`;
  const commitSha = commitFilesFastImport(repoPath, {
    ref: "refs/heads/main",
    parentOid,
    files,
    authorName,
    authorEmail,
    message: buildSetupCommitMessage({
      subject: `Setup release ${nextNumber}: ${words}`,
      release: nextNumber,
      words,
      authorId,
      authorName,
      rolledBackFrom: input.rolledBackFrom,
    }),
    tag,
    sealKey: getCommitSealKey(ctx),
    sealScope: { kind: "setup" },
  });

  let result!: ReleaseSetupResult;
  try {
    ctx.store.raw.transaction(() => {
      const record = ctx.store.insertHubSetupRelease({
        number: nextNumber,
        commitSha,
        hash,
        words,
        authorId,
        authorName,
        itemCount: canonical.items.length,
        rolledBackFrom: input.rolledBackFrom ?? null,
        setupJson,
        at,
      });

      syncHubAppAudiencesWithSetup(ctx, prevDoc, canonical);

      const visibleDocAfter = callerIsAdmin ? canonical : filterSetupVisibleToEditor(canonical);
      const visibleAfter = callerIsAdmin
        ? {
            number: record.number,
            commitSha: record.commitSha,
            hash: record.hash,
            words: record.words,
            itemCount: record.itemCount,
            at: record.at,
          }
        : (() => {
            const projAfter = projectSetupHistoryForRole(ctx, "editor");
            const lat = projAfter.latest;
            return {
              number: lat?.number ?? callerLatestNum,
              commitSha: null,
              hash: hashSetupDoc(visibleDocAfter),
              words: lat?.words ?? words,
              itemCount: visibleDocAfter.items.length,
              at: lat?.at ?? at,
            };
          })();

      result = {
        release: record,
        visibleRelease: visibleAfter,
        doc: canonical,
        diff: visibleDiff,
        ...(merged ? { merged: true, mergedFromRelease } : {}),
      };
      if (reqId) {
        ctx.store.putIdempotencyRecord("setup.release", actorKey, reqId, 200, JSON.stringify(result), reqHash, at);
      }
    })();
  } catch (err) {
    revertSetupGitRef(repoPath, parentOid, tag);
    throw err;
  }
  return result;
}

export async function releaseSetupLocked(
  ctx: HubContext,
  input: ReleaseSetupInput,
): Promise<ReleaseSetupResult> {
  if (!isEditor(input.principal)) {
    throw new AppForbiddenError("Only editors or admins can change the company setup.");
  }
  return withRepoLock(ctx, "setup", async () => releaseSetupUnlocked(ctx, input));
}

function summarizeSetupDiffWords(diff: SetupDiff, releaseNumber: number): string {
  const parts: string[] = [];
  if (diff.added.length > 0) parts.push(`added ${diff.added.length}`);
  if (diff.changed.length > 0) parts.push(`updated ${diff.changed.length}`);
  if (diff.removed.length > 0) parts.push(`removed ${diff.removed.length}`);
  return parts.length > 0 ? `Company setup release ${releaseNumber}: ${parts.join(", ")}.` : `Company setup release ${releaseNumber}.`;
}

/** "Give this to everybody" — strips all literal secrets and releases the added/updated setup item. */
export async function giveSetupItemLocked(
  ctx: HubContext,
  input: {
    item: SetupItem;
    requestId?: string;
    words?: string;
    principal: Principal;
    authorUser: HubUser | null;
  },
): Promise<{
  release: HubSetupReleaseRecord;
  visibleRelease: { number: number; commitSha: string | null; hash: string; words: string };
  item: SetupItem;
  strippedSecrets: string[];
  doc: SetupDoc;
  replayed?: boolean;
}> {
  if (!isEditor(input.principal)) {
    throw new AppForbiddenError("Only editors or admins can change the company setup.");
  }
  const { item: sanitized, stripped } = stripSetupItemSecrets(input.item);
  const parsed = SetupItemSchema.safeParse(sanitized);
  if (!parsed.success) {
    throw new AppValidationError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const actorKey = input.authorUser?.id ?? "admin_key";
  const reqId = input.requestId?.trim() || undefined;
  const reqHash = reqId
    ? sha256Hex(
        canonicalJson({
          op: "give",
          item: input.item,
          words: input.words?.trim() ?? "",
        }),
      )
    : "";

  return withRepoLock(ctx, "setup", async () => {
    if (reqId) {
      const replay = checkIdempotencyReplay<{
        release: HubSetupReleaseRecord;
        visibleRelease: { number: number; commitSha: string | null; hash: string; words: string };
        item: SetupItem;
        strippedSecrets: string[];
        doc: SetupDoc;
      }>(ctx, "setup.give", actorKey, reqId, reqHash);
      if (replay.hit) return { ...replay.payload, replayed: true };
    }

    const repoPath = setupRepoPath(ctx);
    ensureHookedBareRepo(repoPath);
    reconcileSetupRepoUnlocked(ctx);

    const { release: prevMeta, doc: prevDoc } = getCurrentSetupDoc(ctx);
    const key = setupItemKey(parsed.data);
    const existingItem = prevDoc.items.find((i) => setupItemKey(i) === key);
    if (!isAdmin(input.principal) && (isAdminOnlySetupItem(parsed.data) || (existingItem && isAdminOnlySetupItem(existingItem)))) {
      throw new AppForbiddenError("Only admins can view or change admin-only setup items.");
    }
    const nextItems = prevDoc.items.filter((i) => setupItemKey(i) !== key);
    nextItems.push(parsed.data);
    const nextDoc = canonicalSetupDoc({ ...prevDoc, items: nextItems });
    assertSetupAppsAllowed(ctx, nextDoc);
    const diff = diffSetupDocs(prevDoc, nextDoc);

    if (!isAdmin(input.principal) && diff.lockedChanged) {
      throw new AppForbiddenError(
        diff.lockedViolationReason ?? "Only admins can set or change locked fields in the company setup.",
      );
    }

    const validated = validateSetupDoc(nextDoc);
    if (!validated.ok) throw new AppValidationError(validated.errors);

    const parentOid = readRefOidFast(repoPath, "refs/heads/main");
    const nextNumber = (prevMeta?.number ?? 0) + 1;
    const at = nowIso();
    const authorId = input.authorUser?.id ?? null;
    const authorName = input.authorUser?.name ?? "Admin";
    const authorEmail = input.authorUser?.email ?? "admin@helm.local";
    const words = input.words?.trim() || `Added "${parsed.data.label}" to company setup.`;
    const prevChanges = parentOid
      ? (() => {
          const r = gitRun(repoPath, ["show", `${parentOid}:CHANGES.md`], { allowFail: true });
          return r.exitCode === 0 ? r.stdout : null;
        })()
      : null;

    const { files, canonical, setupJson, hash } = serializeSetupRepoFiles(validated.doc, {
      release: nextNumber,
      words,
      at,
      previousChangesMd: prevChanges,
    });

    const tag = `r${nextNumber}`;
    const commitSha = commitFilesFastImport(repoPath, {
      ref: "refs/heads/main",
      parentOid,
      files,
      authorName,
      authorEmail,
      message: buildSetupCommitMessage({
        subject: `Setup release ${nextNumber}: ${words}`,
        release: nextNumber,
        words,
        authorId,
        authorName,
      }),
      tag,
      sealKey: getCommitSealKey(ctx),
      sealScope: { kind: "setup" },
    });

    let result!: {
      release: HubSetupReleaseRecord;
      visibleRelease: { number: number; commitSha: string | null; hash: string; words: string };
      item: SetupItem;
      strippedSecrets: string[];
      doc: SetupDoc;
    };
    try {
      ctx.store.raw.transaction(() => {
        const record = ctx.store.insertHubSetupRelease({
          number: nextNumber,
          commitSha,
          hash,
          words,
          authorId,
          authorName,
          itemCount: canonical.items.length,
          setupJson,
          at,
        });

        syncHubAppAudiencesWithSetup(ctx, prevDoc, canonical);

        const callerIsAdmin = isAdmin(input.principal);
        const visibleDocAfter = callerIsAdmin ? canonical : filterSetupVisibleToEditor(canonical);
        const visibleRelease = callerIsAdmin
          ? { number: record.number, commitSha: record.commitSha, hash: record.hash, words: record.words }
          : (() => {
              const projAfter = projectSetupHistoryForRole(ctx, "editor");
              const lat = projAfter.latest;
              return {
                number: lat?.number ?? 0,
                commitSha: null,
                hash: hashSetupDoc(visibleDocAfter),
                words: lat?.words ?? words,
              };
            })();

        result = { release: record, visibleRelease, item: parsed.data, strippedSecrets: stripped, doc: canonical };
        if (reqId) {
          ctx.store.putIdempotencyRecord("setup.give", actorKey, reqId, 201, JSON.stringify(result), reqHash, at);
        }
      })();
    } catch (err) {
      revertSetupGitRef(repoPath, parentOid, tag);
      throw err;
    }
    return result;
  });
}

/** Refuse putting a recalled or unapproved (waiting) app into Company Setup. */
function assertSetupAppsAllowed(ctx: HubContext, doc: SetupDoc): void {
  const issues: string[] = [];
  for (const item of doc.items) {
    if (item.kind !== "app") continue;
    const hubAppId = typeof item.data.hubAppId === "string" && item.data.hubAppId ? item.data.hubAppId : item.id;
    const app = ctx.store.getHubApp(hubAppId);
    if (!app) continue;
    if (app.recalled) {
      issues.push(`App "${app.name}" was recalled by an admin. Bring it back before adding it to company setup.`);
    } else if (app.state === "waiting") {
      issues.push(`App "${app.name}" is still waiting for admin approval and cannot be given to everybody yet.`);
    }
  }
  if (issues.length > 0) throw new AppValidationError(issues);
}

/** Keep `hub_apps.audience` in lockstep with Company Setup so there is one truth, not two lists. */
function syncHubAppAudiencesWithSetup(ctx: HubContext, prevDoc: SetupDoc, nextDoc: SetupDoc): void {
  const nextByApp = new Map<string, SetupItem>();
  for (const item of nextDoc.items) {
    if (item.kind === "app") {
      const hubAppId = typeof item.data.hubAppId === "string" && item.data.hubAppId ? item.data.hubAppId : item.id;
      nextByApp.set(hubAppId, item);
    }
  }
  const prevByApp = new Map<string, SetupItem>();
  for (const item of prevDoc.items) {
    if (item.kind === "app") {
      const hubAppId = typeof item.data.hubAppId === "string" && item.data.hubAppId ? item.data.hubAppId : item.id;
      prevByApp.set(hubAppId, item);
    }
  }
  for (const [hubAppId, item] of nextByApp) {
    const app = ctx.store.getHubApp(hubAppId);
    if (!app || app.recalled || app.state !== "live") continue;
    const desired = item.who === "everybody" ? "everybody" : "opt_in";
    if (app.audience !== desired) ctx.store.updateHubAppAudience(hubAppId, desired);
  }
  for (const hubAppId of prevByApp.keys()) {
    if (nextByApp.has(hubAppId)) continue;
    const app = ctx.store.getHubApp(hubAppId);
    if (app && !app.recalled && app.state === "live" && app.audience === "everybody") {
      ctx.store.updateHubAppAudience(hubAppId, "opt_in");
    }
  }
}

/**
 * Hub-internal Company Setup bookkeeper for app lifecycle mutations (share, approve,
 * withdraw, recall, rollback).
 *
 * Acquires the `"setup"` repo lock (called inside `"app:<id>"` in strict `app:*` -> `setup`
 * order), touches ONLY the single app entry for `input.hubAppId`, preserves every other
 * item (including admin-only, locked, and `must` items) untouched, commits the setup git
 * snapshot, and runs the caller's single SQLite transaction combining both app and setup DB
 * writes. Any failure reverts the setup git ref and propagates — nothing is swallowed.
 */
export function createHubAppSetupBookkeeper(ctx: HubContext): HubAppSetupBookkeeper {
  return async (input, runInTransaction) => {
    await withRepoLock(ctx, "setup", async () => {
      const repoPath = setupRepoPath(ctx);
      ensureHookedBareRepo(repoPath);
      reconcileSetupRepoUnlocked(ctx);

      const { release: prevMeta, doc: prevDoc } = getCurrentSetupDoc(ctx);
      const matchesApp = (i: SetupItem): boolean =>
        i.kind === "app" && (i.id === input.hubAppId || i.data.hubAppId === input.hubAppId);

      let nextItems: SetupItem[];
      let words: string;
      if (input.action === "upsert") {
        const existing = prevDoc.items.find(matchesApp);
        const nextData: Record<string, unknown> = { ...(existing?.data ?? {}), hubAppId: input.hubAppId };
        if (input.about) nextData.about = input.about;
        else delete nextData.about;
        if (input.icon) nextData.icon = input.icon;
        else delete nextData.icon;

        const nextItem: SetupItem = {
          kind: "app",
          id: existing?.id ?? input.hubAppId,
          label: input.name,
          who: "everybody",
          must: existing?.must ?? false,
          locked: existing?.locked ?? [],
          data: nextData,
        };
        if (existing && canonicalJson(existing) === canonicalJson(nextItem)) {
          runInTransaction(() => {});
          return;
        }
        nextItems = [...prevDoc.items.filter((i) => !matchesApp(i)), nextItem];
        words = input.words?.trim() || (existing ? `Updated "${input.name}" in company setup.` : `Added "${input.name}" for everybody.`);
      } else {
        const matching = prevDoc.items.filter(matchesApp);
        if (matching.length === 0) {
          runInTransaction(() => {});
          return;
        }
        nextItems = prevDoc.items.filter((i) => !matchesApp(i));
        words = input.words?.trim() || `Removed "${matching[0]!.label}" from company setup.`;
      }

      const nextDoc = canonicalSetupDoc({ ...prevDoc, items: nextItems });
      const parentOid = readRefOidFast(repoPath, "refs/heads/main");
      const nextNumber = (prevMeta?.number ?? 0) + 1;
      const at = nowIso();
      const authorId = input.authorUser?.id ?? null;
      const authorName = input.authorUser?.name ?? "Helm Hub";
      const authorEmail = input.authorUser?.email ?? "hub@helm.local";
      const prevChanges = parentOid
        ? (() => {
            const r = gitRun(repoPath, ["show", `${parentOid}:CHANGES.md`], { allowFail: true });
            return r.exitCode === 0 ? r.stdout : null;
          })()
        : null;

      const { files, canonical, setupJson, hash } = serializeSetupRepoFiles(nextDoc, {
        release: nextNumber,
        words,
        at,
        previousChangesMd: prevChanges,
      });

      const tag = `r${nextNumber}`;
      const commitSha = commitFilesFastImport(repoPath, {
        ref: "refs/heads/main",
        parentOid,
        files,
        authorName,
        authorEmail,
        message: buildSetupCommitMessage({
          subject: `Setup release ${nextNumber}: ${words}`,
          release: nextNumber,
          words,
          authorId,
          authorName,
        }),
        tag,
        sealKey: getCommitSealKey(ctx),
        sealScope: { kind: "setup" },
      });

      try {
        runInTransaction(() => {
          ctx.store.insertHubSetupRelease({
            number: nextNumber,
            commitSha,
            hash,
            words,
            authorId,
            authorName,
            itemCount: canonical.items.length,
            setupJson,
            at,
          });
        });
      } catch (err) {
        revertSetupGitRef(repoPath, parentOid, tag);
        throw err;
      }
    });
  };
}

/** One-click rollback to any prior release (commits a new fast-forward release restoring that snapshot). */
export async function rollbackSetupLocked(
  ctx: HubContext,
  input: {
    targetRelease: number;
    requestId?: string;
    words?: string;
    principal: Principal;
    authorUser: HubUser | null;
  },
): Promise<ReleaseSetupResult & { rolledBackTo: number }> {
  if (!isEditor(input.principal)) {
    throw new AppForbiddenError("Only editors or admins can change the company setup.");
  }
  const actorKey = input.authorUser?.id ?? "admin_key";
  const reqId = input.requestId?.trim() || undefined;
  const reqHash = reqId
    ? sha256Hex(
        canonicalJson({
          op: "rollback",
          targetRelease: input.targetRelease,
          words: input.words?.trim() ?? "",
        }),
      )
    : undefined;

  return withRepoLock(ctx, "setup", async () => {
    if (reqId && reqHash) {
      const replay = checkIdempotencyReplay<Omit<ReleaseSetupResult, "replayed">>(
        ctx,
        "setup.release",
        actorKey,
        reqId,
        reqHash,
      );
      if (replay.hit) return { ...replay.payload, replayed: true, rolledBackTo: input.targetRelease };
    }
    const repoPath = setupRepoPath(ctx);
    ensureHookedBareRepo(repoPath);
    reconcileSetupRepoUnlocked(ctx);

    const callerIsAdmin = isAdmin(input.principal);
    if (callerIsAdmin) {
      const target = ctx.store.getHubSetupReleaseWithDoc(input.targetRelease);
      if (!target) throw new AppNotFoundError(`Company setup release ${input.targetRelease} was not found.`);
      const targetDoc = canonicalSetupDoc(SetupDocSchema.parse(JSON.parse(target.setupJson)));
      const res = releaseSetupUnlocked(ctx, {
        doc: targetDoc,
        requestId: reqId,
        requestHashOverride: reqHash,
        words: input.words?.trim() || `Rolled back company setup to release ${input.targetRelease}.`,
        confirmRemovals: true,
        principal: input.principal,
        authorUser: input.authorUser,
        rolledBackFrom: input.targetRelease,
      });
      return { ...res, rolledBackTo: input.targetRelease };
    }

    const editorProj = projectSetupHistoryForRole(ctx, "editor");
    const targetEntry = editorProj.byNumber.get(input.targetRelease);
    if (!targetEntry) throw new AppNotFoundError(`Company setup release ${input.targetRelease} was not found.`);
    const res = releaseSetupUnlocked(ctx, {
      doc: targetEntry.doc,
      requestId: reqId,
      requestHashOverride: reqHash,
      words: input.words?.trim() || `Rolled back company setup to release ${input.targetRelease}.`,
      confirmRemovals: true,
      principal: input.principal,
      authorUser: input.authorUser,
      rolledBackFrom: targetEntry.dbNumber,
      preserveAdminOnlyItems: true,
    });
    return { ...res, rolledBackTo: input.targetRelease };
  });
}

// ---------------------------------------------------------------------------
// Crash-safe Git -> SQLite reconciliation for `/git/setup.git`
// ---------------------------------------------------------------------------

/**
 * Read-back equality verification for `/git/setup.git`: confirms Git (`refs/heads/main`,
 * tag `r<N>`, `setup.json`, Hub seal when sealed, zero stray refs/locks) matches SQLite.
 */
export function verifySetupRepoReadBack(
  ctx: HubContext,
  opts: { expectedHash?: string; requireSeal?: boolean } = {},
): { mainOid: string; release: number; hash: string; sealed: boolean } {
  const repoPath = setupRepoPath(ctx);
  const locks = listGitLockFiles(repoPath);
  if (locks.length > 0) {
    throw new Error(`Company setup repository still has leftover git lock file(s): ${locks.join(", ")}`);
  }
  const strayRefs = listStrayInternalRefs(repoPath);
  if (strayRefs.length > 0) {
    throw new Error(`Company setup repository still has stray internal ref(s): ${strayRefs.join(", ")}`);
  }
  const mainOid = readRefOidFast(repoPath, "refs/heads/main");
  if (!mainOid) {
    throw new Error("Company setup repository has no refs/heads/main commit.");
  }
  const inspected = inspectSetupCommit(repoPath, mainOid);
  if (!inspected.ok) {
    throw new Error(`Company setup commit ${mainOid.slice(0, 12)} failed inspection: ${inspected.errors.join("; ")}`);
  }
  if (opts.expectedHash && inspected.hash !== opts.expectedHash) {
    throw new Error(
      `Company setup read-back hash mismatch (expected ${opts.expectedHash.slice(0, 12)}, got ${inspected.hash.slice(0, 12)}).`,
    );
  }
  const latest = ctx.store.getLatestHubSetupReleaseMeta();
  if (!latest) {
    throw new Error(`Company setup commit ${mainOid.slice(0, 12)} is in git but missing from the database.`);
  }
  const full = ctx.store.getHubSetupReleaseWithDoc(latest.number);
  if (!full || latest.commitSha !== mainOid || latest.hash !== inspected.hash || full.setupJson !== inspected.setupJson) {
    throw new Error(`Company setup release r${latest.number} in the database does not match git HEAD (${mainOid.slice(0, 12)}).`);
  }
  const tagOid = readRefOidFast(repoPath, `refs/tags/r${latest.number}`);
  if (tagOid !== mainOid) {
    throw new Error(`Company setup tag r${latest.number} is missing or does not match HEAD.`);
  }
  const sealKey = getCommitSealKey(ctx);
  const meta = parseCommitMetadata(repoPath, mainOid, sealKey, { kind: "setup" });
  if (opts.requireSeal && !meta.sealed) {
    throw new Error(`Company setup commit ${mainOid.slice(0, 12)} failed Hub seal verification.`);
  }
  return { mainOid, release: latest.number, hash: inspected.hash, sealed: meta.sealed };
}

export function reconcileSetupRepoUnlocked(
  ctx: HubContext,
  fallbackActor?: { authorId: string | null; authorName: string },
): HubSetupReleaseRecord[] {
  const repoPath = setupRepoPath(ctx);
  if (!existsSync(repoPath)) return [];
  const cleanup = cleanStaleGitRepoArtifacts(repoPath, { log: ctx.log });
  if (!existsSync(join(repoPath, "HEAD"))) return [];
  const mainOid = readRefOidFast(repoPath, "refs/heads/main");
  if (!mainOid) return [];

  const latest = ctx.store.getLatestHubSetupReleaseMeta();
  const latestFull = latest ? ctx.store.getHubSetupReleaseWithDoc(latest.number) : null;
  const latestTagOid = latest ? readRefOidFast(repoPath, `refs/tags/r${latest.number}`) : null;
  const hadStaleArtifacts =
    cleanup.removedLocks.length > 0 || cleanup.removedTempRefs.length > 0 || cleanup.removedTempFiles.length > 0;
  if (latest && latestFull && latest.commitSha === mainOid && latestTagOid === mainOid) {
    if (hadStaleArtifacts) verifySetupRepoReadBack(ctx);
    return [];
  }

  const revArgs =
    latest?.commitSha &&
    latestFull &&
    gitRun(repoPath, ["merge-base", "--is-ancestor", latest.commitSha, mainOid], { allowFail: true }).exitCode === 0
      ? ["rev-list", "--reverse", "--first-parent", `${latest.commitSha}..${mainOid}`]
      : ["rev-list", "--reverse", "--first-parent", mainOid];
  const commits = gitRun(repoPath, revArgs)
    .stdout.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (commits.length === 0) commits.push(mainOid);

  const tagRes = gitRun(repoPath, ["for-each-ref", "--format=%(objectname) %(refname:short)", "refs/tags"], { allowFail: true });
  const tagMap = new Map<string, number>();
  if (tagRes.exitCode === 0) {
    for (const line of tagRes.stdout.split("\n")) {
      const sp = line.indexOf(" ");
      if (sp <= 0) continue;
      const m = /^r(\d+)$/.exec(line.slice(sp + 1).trim());
      if (m?.[1]) tagMap.set(line.slice(0, sp).trim(), Number.parseInt(m[1], 10));
    }
  }

  const sealKey = fallbackActor ? undefined : getCommitSealKey(ctx);
  let nextNum = latest?.number ?? 0;
  const indexed: HubSetupReleaseRecord[] = [];

  for (const commitSha of commits) {
    const already = ctx.store.getHubSetupReleaseByCommit(commitSha);
    const alreadyFull = already ? ctx.store.getHubSetupReleaseWithDoc(already.number) : null;
    if (already && alreadyFull) {
      nextNum = Math.max(nextNum, already.number);
      if (readRefOidFast(repoPath, `refs/tags/r${already.number}`) !== commitSha) {
        gitRun(repoPath, ["update-ref", `refs/tags/r${already.number}`, commitSha]);
      }
      continue;
    }
    const inspected = inspectSetupCommit(repoPath, commitSha);
    if (!inspected.ok) {
      if (commitSha === mainOid) {
        throw new Error(`Company setup HEAD commit ${commitSha} failed inspection: ${inspected.errors.join("; ")}`);
      }
      ctx.log(`reconcile skipped invalid setup commit ${commitSha}: ${inspected.errors.join("; ")}`);
      continue;
    }
    const meta = parseCommitMetadata(repoPath, commitSha, sealKey, { kind: "setup" });
    const trustedTrailers = !fallbackActor && meta.sealed ? meta.trailers : { subject: meta.subject };
    const taggedNum = !fallbackActor ? tagMap.get(commitSha) : undefined;
    const number = already?.number ?? taggedNum ?? Math.max(nextNum + 1, trustedTrailers.release ?? 0);
    nextNum = Math.max(nextNum, number);
    if (readRefOidFast(repoPath, `refs/tags/r${number}`) !== commitSha) {
      gitRun(repoPath, ["update-ref", `refs/tags/r${number}`, commitSha]);
      tagMap.set(commitSha, number);
    }

    const rolledBackFrom = trustedTrailers.rolledBackFrom ?? null;

    const record = ctx.store.insertHubSetupRelease({
      number,
      commitSha,
      hash: inspected.hash,
      words: trustedTrailers.words ?? (meta.subject || `Setup release ${number}`),
      authorId: fallbackActor ? fallbackActor.authorId : (trustedTrailers.authorId ?? null),
      authorName: fallbackActor ? fallbackActor.authorName : (trustedTrailers.authorName ?? meta.authorName ?? "Editor"),
      itemCount: inspected.doc.items.length,
      rolledBackFrom,
      setupJson: inspected.setupJson,
      at: meta.at,
    });
    indexed.push(record);
  }

  verifySetupRepoReadBack(ctx);
  return indexed;
}

// ---------------------------------------------------------------------------
// One-time migration of legacy `master_template` + `org/shared.git`
// ---------------------------------------------------------------------------

interface LegacyAutomationManifest {
  id: string;
  name: string;
  description?: string;
  kind?: "headless" | "ui";
  uiMode?: "structured" | "sandbox";
  entryFile?: string;
  uiEntryFile?: string;
  requiredMcps?: string[];
  mcpServers?: string[];
}

const LEGACY_MIGRATION_WORDS = "Migrated from Master Template and shared repository.";

function deterministicLegacyStudioId<T extends string>(prefix: "app" | "pg" | "qry" | "cmp", seed: string): T {
  return `${prefix}_${sha256Hex(`helm-legacy-ui:${prefix}:${seed}`).slice(0, 20)}` as T;
}

const MAX_LEGACY_HUB_SCRIPT_BYTES = 190_000;

function isSafeLegacyRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0") || relPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(relPath)) return false;
  return !relPath.split(/[\\/]+/).some((s) => s === "..");
}

function buildMigratedUiAppDoc(
  manifest: LegacyAutomationManifest,
  files: Record<string, string>,
): { ok: true; doc: AppDoc } | { ok: false; reason: string } {
  const entryFile = manifest.entryFile ?? "index.ts";
  if (!isSafeLegacyRelPath(entryFile)) {
    return { ok: false, reason: `Refused unsafe script entry path "${entryFile}".` };
  }
  const fileAt = (path: string) => files[path.split(/[\\/]+/).filter((s) => s && s !== ".").join("/")];
  const scriptSrc = fileAt(entryFile);
  if (typeof scriptSrc !== "string" || !scriptSrc.trim()) {
    return { ok: false, reason: `Missing script entry file "${entryFile}".` };
  }
  if (Buffer.byteLength(scriptSrc, "utf8") > MAX_LEGACY_HUB_SCRIPT_BYTES) {
    return { ok: false, reason: `Script entry file "${entryFile}" exceeds the ${MAX_LEGACY_HUB_SCRIPT_BYTES}-byte limit.` };
  }
  const scriptSecretIssues = scanRawTextForSecrets(scriptSrc, entryFile);
  if (scriptSecretIssues.length > 0) {
    return { ok: false, reason: scriptSecretIssues[0]! };
  }

  const doc = createBlankApp({
    id: deterministicLegacyStudioId<AppId>("app", manifest.id),
    name: (manifest.name || manifest.id).slice(0, 120),
    description: (manifest.description || `Migrated from shared app "${manifest.id}".`).slice(0, 500),
  });
  const oldHomeId = doc.homePageId as PageId;
  const homePageId = deterministicLegacyStudioId<PageId>("pg", manifest.id);
  const oldHome = doc.pages[oldHomeId]!;
  delete doc.pages[oldHomeId];
  doc.homePageId = homePageId;
  doc.pages[homePageId] = { ...oldHome };
  const page = doc.pages[homePageId]!;

  // Declare connection slots for every MCP server referenced in the legacy manifest (`requiredMcps` and `mcpServers`).
  doc.connections ??= {};
  const rawSlots = [...new Set([...(manifest.requiredMcps ?? []), ...(manifest.mcpServers ?? [])])];
  for (const rawSlot of rawSlots) {
    const slot = rawSlot.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 48);
    if (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(slot)) {
      doc.connections[slot] = {
        name: rawSlot.trim(),
        template: slot,
        why: `Used by ${manifest.name || manifest.id}.`,
      };
    }
  }

  const qid = deterministicLegacyStudioId<QueryId>("qry", manifest.id);
  doc.queries[qid] = {
    kind: "script",
    pageId: homePageId,
    automationId: manifest.id,
    code: scriptSrc.slice(0, 190_000),
    entryFile,
  };

  const uiHtmlName = manifest.uiEntryFile ?? "ui.html";
  if (manifest.uiEntryFile !== undefined && !isSafeLegacyRelPath(manifest.uiEntryFile)) {
    return { ok: false, reason: `Refused unsafe UI entry path "${manifest.uiEntryFile}".` };
  }
  const uiHtml = manifest.uiMode === "sandbox" ? fileAt(uiHtmlName) : undefined;
  if (uiHtml !== undefined) {
    if (Buffer.byteLength(uiHtml, "utf8") > MAX_LEGACY_HUB_SCRIPT_BYTES) {
      return { ok: false, reason: `UI entry file "${uiHtmlName}" exceeds the ${MAX_LEGACY_HUB_SCRIPT_BYTES}-byte limit.` };
    }
    const htmlSecretIssues = scanRawTextForSecrets(uiHtml, uiHtmlName);
    if (htmlSecretIssues.length > 0) {
      return { ok: false, reason: htmlSecretIssues[0]! };
    }
    const cid = deterministicLegacyStudioId<ComponentId>("cmp", manifest.id);
    const trimmedHtml = uiHtml.slice(0, 190_000);
    doc.components[cid] = {
      type: "code",
      title: (manifest.name || manifest.id).slice(0, 120),
      html: trimmedHtml.endsWith("\n") ? trimmedHtml.slice(0, -1) : trimmedHtml,
      sources: { initialData: qid },
      fallback: (manifest.description || `Migrated view for ${manifest.name || manifest.id}.`).slice(0, 2000),
    };
    page.components.push(cid);
  } else {
    // Structured UI page: render live blocks from the script's render(ctx) / onAction(action, payload, ctx).
    const cid = deterministicLegacyStudioId<ComponentId>("cmp", manifest.id);
    doc.components[cid] = {
      type: "blocks",
      title: (manifest.name || manifest.id).slice(0, 120),
      query: qid,
      emptyText: (manifest.description || `Open "${manifest.name || manifest.id}" to see live data.`).slice(0, 200),
    };
    page.components.push(cid);
  }

  const canonical = canonicalAppDoc(doc);
  const check = staticCheckApp(canonical);
  if (!check.ok) {
    return { ok: false, reason: `App validation failed: ${check.issues.map((i) => i.message).join("; ")}` };
  }
  return { ok: true, doc: canonical };
}

/**
 * One-time migration of legacy `master_template` (in `hub_settings`) and
 * `<reposDir>/org/shared.git` into `/git/setup.git` and `/git/apps/<id>.git`.
 *
 * Non-destructive and crash-safe: every start retries until every migrated app
 * and the Company Setup release are read back from both Git and SQLite with
 * verified seals and matching content hashes, and ONLY then writes
 * `hub_settings[apps_legacy_migrated_v1] = { verified: true, ... }`.
 */
export function migrateLegacyTemplateAndSharedRepo(ctx: HubContext): {
  migrated: boolean;
  templateItems: number;
  sharedApps: string[];
  sharedAutomations: string[];
  unconverted: { id: string; name: string; reason: string }[];
} {
  const existingFlag = ctx.store.getSetting<{ verified?: boolean }>(SETUP_MIGRATION_SETTING_KEY)?.value;
  if (existingFlag?.verified === true) {
    return { migrated: false, templateItems: 0, sharedApps: [], sharedAutomations: [], unconverted: [] };
  }

  // If a non-migrated Company Setup already exists (created directly via API), mark done and don't clobber.
  const latestSetup = ctx.store.getLatestHubSetupReleaseMeta();
  if (latestSetup && latestSetup.words !== LEGACY_MIGRATION_WORDS) {
    ctx.store.setSetting(SETUP_MIGRATION_SETTING_KEY, { verified: true, at: nowIso(), skipped: "already_initialized" });
    return { migrated: false, templateItems: 0, sharedApps: [], sharedAutomations: [], unconverted: [] };
  }

  const items: SetupItem[] = [];
  const seenKeys = new Set<string>();
  const unconverted: { id: string; name: string; reason: string }[] = [];
  const addItem = (item: SetupItem) => {
    const { item: clean } = stripSetupItemSecrets(item);
    const key = setupItemKey(clean);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    items.push(clean);
  };

  let setupName = "Company Setup";
  let setupDescription = "";
  const pinnedIds = new Set<string>();

  // 1. Convert `master_template` if present.
  const rawTemplate = ctx.store.getSetting<unknown>(LEGACY_MASTER_TEMPLATE_KEY)?.value;
  if (rawTemplate) {
    const parsed = HubMasterTemplateSchema.safeParse(rawTemplate);
    if (parsed.success) {
      const tpl = parsed.data;
      setupName = tpl.name || setupName;
      setupDescription = tpl.description ?? "";
      for (const id of tpl.pinnedSharedAutomations ?? []) pinnedIds.add(id);

      for (const w of tpl.webApps) {
        addItem({ kind: "site", id: w.id, label: w.name, who: "everybody", must: false, locked: [], data: w as Record<string, unknown> });
      }
      for (const m of tpl.mcpServers) {
        addItem({ kind: "connection", id: m.id, label: m.name, who: "everybody", must: false, locked: [], data: m as Record<string, unknown> });
      }
      for (const h of tpl.recommendedHarnesses) {
        addItem({ kind: "harness", id: h.id, label: h.name, who: "everybody", must: Boolean(h.required), locked: [], data: h as Record<string, unknown> });
      }
      for (const f of tpl.memory.facts) {
        addItem({ kind: "fact", id: f.id, label: f.content.slice(0, 80), who: "everybody", must: false, locked: [], data: f as Record<string, unknown> });
      }
      for (const b of tpl.memory.workingBlocks) {
        if (b.title.startsWith("guide:")) {
          const slug = b.title.slice("guide:".length).trim() || b.id;
          addItem({
            kind: "skill",
            id: b.id,
            label: slug,
            who: "everybody",
            must: false,
            locked: [],
            data: { id: b.id, slug, title: b.title, content: b.content },
          });
        } else {
          addItem({
            kind: "fact",
            id: `note:${b.id}`,
            label: b.title,
            who: "everybody",
            must: false,
            locked: [],
            data: { id: b.id, title: b.title, content: b.content, isNote: true },
          });
        }
      }
      for (const hb of tpl.habits) {
        addItem({ kind: "habit", id: hb.id, label: hb.text.slice(0, 80), who: "everybody", must: false, locked: [], data: hb as Record<string, unknown> });
      }
      if (
        tpl.dictation.defaultProvider ||
        tpl.dictation.defaultPolishProvider ||
        tpl.dictation.defaultPolishModel ||
        tpl.dictation.proxyViaHub !== undefined
      ) {
        addItem({
          kind: "dictation_config",
          id: "default",
          label: "Dictation settings",
          who: "everybody",
          must: false,
          locked: [],
          data: {
            ...(tpl.dictation.defaultProvider ? { defaultProvider: tpl.dictation.defaultProvider } : {}),
            ...(tpl.dictation.defaultPolishProvider ? { defaultPolishProvider: tpl.dictation.defaultPolishProvider } : {}),
            ...(tpl.dictation.defaultPolishModel ? { defaultPolishModel: tpl.dictation.defaultPolishModel } : {}),
            ...(tpl.dictation.proxyViaHub !== undefined ? { proxyViaHub: tpl.dictation.proxyViaHub } : {}),
          },
        });
      }
      for (const word of tpl.dictation.dictionaryWords) {
        const wid = word.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || sha256Hex(word).slice(0, 12);
        addItem({ kind: "dictation_word", id: wid, label: word, who: "everybody", must: false, locked: [], data: { word } });
      }
      for (const sn of tpl.dictation.snippets) {
        const sid = sn.trigger.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || sha256Hex(sn.trigger).slice(0, 12);
        addItem({ kind: "dictation_snippet", id: sid, label: sn.trigger, who: "everybody", must: false, locked: [], data: sn as Record<string, unknown> });
      }
      for (const step of tpl.onboardingSteps) {
        addItem({ kind: "first_step", id: step.id, label: step.title, who: "everybody", must: false, locked: [], data: step as Record<string, unknown> });
      }
    } else {
      ctx.log(`legacy master_template could not be parsed during migration: ${parsed.error.message}`);
      unconverted.push({
        id: LEGACY_MASTER_TEMPLATE_KEY,
        name: "Legacy Master Template",
        reason: parsed.error.message,
      });
    }
  }

  const templateItemCount = items.length;
  const sharedApps: string[] = [];
  const expectedMigratedApps: { hubAppId: string; expectedHash: string; checkHash: boolean }[] = [];
  const sharedAutomations: string[] = [];

  // 2. Inspect `<reposDir>/org/shared.git` if it has commits.
  const sharedRepo = legacyOrgRepoPath(ctx);
  if (existsSync(join(sharedRepo, "HEAD"))) {
    cleanStaleGitRepoArtifacts(sharedRepo, { log: ctx.log });
    const headOid = readRefOidFast(sharedRepo, "refs/heads/main") ?? readRefOidFast(sharedRepo, "HEAD");
    if (headOid) {
      const entries = listCommitTree(sharedRepo, headOid);
      const manifestEntries = entries.filter((e) => e.path === "automation.json" || e.path.endsWith("/automation.json"));
      const blobs = readBlobsBatch(sharedRepo, entries.map((e) => e.oid));

      for (const me of manifestEntries) {
        const dirPrefix = me.path === "automation.json" ? "" : me.path.slice(0, me.path.length - "automation.json".length);
        let manifest: LegacyAutomationManifest;
        try {
          manifest = JSON.parse(blobs.get(me.oid) ?? "") as LegacyAutomationManifest;
        } catch (e) {
          unconverted.push({
            id: dirPrefix.replace(/\/$/, "") || me.path,
            name: dirPrefix.replace(/\/$/, "") || me.path,
            reason: `Could not read manifest in org/shared.git (${e instanceof Error ? e.message : String(e)})`,
          });
          continue;
        }
        if (!manifest || typeof manifest.id !== "string" || !manifest.id.trim()) {
          unconverted.push({
            id: dirPrefix.replace(/\/$/, "") || me.path,
            name: dirPrefix.replace(/\/$/, "") || me.path,
            reason: "Missing automation id in org/shared.git manifest",
          });
          continue;
        }

        const dirFiles: Record<string, string> = {};
        for (const e of entries) {
          if (e.mode === "120000" || e.mode === "160000" || e.type !== "blob") continue;
          if (!e.path.startsWith(dirPrefix)) continue;
          const rel = e.path.slice(dirPrefix.length);
          if (!rel) continue;
          const content = blobs.get(e.oid);
          if (content !== undefined) dirFiles[rel] = content;
        }

        if (manifest.kind === "ui") {
          const hubAppId = slugifyAppId(manifest.id);
          const built = buildMigratedUiAppDoc(manifest, dirFiles);
          if (!built.ok) {
            unconverted.push({
              id: manifest.id,
              name: manifest.name || manifest.id,
              reason: built.reason,
            });
            continue;
          }
          const appDoc = built.doc;
          const expectedHash = hashAppDoc(appDoc);
          const repoPath = appRepoPath(ctx, hubAppId);
          ensureHookedBareRepo(repoPath);

          const existingMain = readRefOidFast(repoPath, "refs/heads/main");
          if (existingMain) {
            // Reconcile any commit written right before an earlier kill.
            reconcileAppRepoUnlocked(ctx, hubAppId);
          }

          const existingApp = ctx.store.getHubApp(hubAppId);
          let createdOrMigratedHere = false;
          if (!existingApp || !existingMain) {
            const at = nowIso();
            const audience = pinnedIds.has(manifest.id) ? "everybody" : "opt_in";
            const about = manifest.description || `Migrated from shared repository (${manifest.id}).`;
            const words = "Migrated from legacy shared repository.";
            const { files, docJson, hash } = serializeAppRepoFiles(appDoc, {
              about,
              release: 1,
              words,
              at,
            });
            const commitSha = commitFilesFastImport(repoPath, {
              ref: "refs/heads/main",
              files,
              authorName: "Helm Hub",
              authorEmail: "hub@helm.local",
              message: buildAppCommitMessage({
                subject: `Release 1: ${words}`,
                release: 1,
                words,
                authorName: "Helm Hub",
                approvedBy: "Helm Hub migration",
                audience,
                about,
              }),
              tag: "r1",
              sealKey: getCommitSealKey(ctx),
              sealScope: { kind: "app", appId: hubAppId },
            });
            try {
              ctx.store.raw.transaction(() => {
                ctx.store.upsertHubApp({
                  id: hubAppId,
                  name: manifest.name || manifest.id,
                  about,
                  icon: "",
                  ownerId: null,
                  ownerName: "Company",
                  audience,
                  state: "live",
                  recalled: false,
                  stateReason: "",
                  release: 1,
                  latestCommit: commitSha,
                  latestHash: hash,
                  at,
                });
                ctx.store.insertHubAppRelease({
                  appId: hubAppId,
                  number: 1,
                  commitSha,
                  hash,
                  words,
                  authorId: null,
                  authorName: "Helm Hub",
                  approvedBy: "Helm Hub migration",
                  docJson,
                  at,
                });
              })();
            } catch (err) {
              gitRun(repoPath, ["update-ref", "--stdin"], {
                input: "delete refs/heads/main\ndelete refs/tags/r1\n",
                allowFail: true,
              });
              throw err;
            }
            createdOrMigratedHere = true;
          }
          sharedApps.push(hubAppId);
          const isMigratedOrigin =
            createdOrMigratedHere || (existingApp?.ownerName === "Company" && existingApp.release === 1);
          expectedMigratedApps.push({ hubAppId, expectedHash, checkHash: isMigratedOrigin });
          addItem({
            kind: "app",
            id: hubAppId,
            label: manifest.name || manifest.id,
            who: "everybody",
            must: false,
            locked: [],
            data: { hubAppId, pinned: pinnedIds.has(manifest.id), migratedFrom: "org/shared.git" },
          });
        } else {
          // Headless automation -> setup item of kind `automation`
          const safeFiles: Record<string, string> = {};
          for (const [fname, ftext] of Object.entries(dirFiles)) {
            if (!fname.includes("/") && scanRawTextForSecrets(ftext, fname).length === 0) safeFiles[fname] = ftext;
          }
          sharedAutomations.push(manifest.id);
          addItem({
            kind: "automation",
            id: manifest.id,
            label: manifest.name || manifest.id,
            who: "everybody",
            must: false,
            locked: [],
            data: {
              id: manifest.id,
              name: manifest.name || manifest.id,
              description: manifest.description ?? "",
              kind: "headless",
              entryFile: manifest.entryFile ?? "index.ts",
              pinned: pinnedIds.has(manifest.id),
              files: safeFiles,
              migratedFrom: "org/shared.git",
            },
          });
        }
      }
    }
  }

  // Add any remaining pinnedSharedAutomations that were not found in org/shared.git
  for (const pid of pinnedIds) {
    if (!seenKeys.has(`app:${slugifyAppId(pid)}`) && !seenKeys.has(`automation:${pid}`)) {
      addItem({
        kind: "automation",
        id: pid,
        label: pid,
        who: "everybody",
        must: false,
        locked: [],
        data: { id: pid, pinned: true, migratedFrom: "master_template" },
      });
    }
  }

  if (items.length === 0 && sharedApps.length === 0 && sharedAutomations.length === 0) {
    if (unconverted.length > 0) {
      ctx.store.setSetting(SETUP_MIGRATION_SETTING_KEY, {
        verified: true,
        at: nowIso(),
        templateItems: 0,
        sharedApps: [],
        sharedAutomations: [],
        unconverted,
      });
    }
    return { migrated: false, templateItems: 0, sharedApps: [], sharedAutomations: [], unconverted };
  }

  const migratedDoc: SetupDoc = canonicalSetupDoc({
    schemaVersion: 1,
    name: setupName,
    description: setupDescription,
    items,
  });
  const expectedSetupHash = hashSetupDoc(migratedDoc);
  const sRepoPath = setupRepoPath(ctx);
  ensureHookedBareRepo(sRepoPath);
  const existingSetupMain = readRefOidFast(sRepoPath, "refs/heads/main");
  if (existingSetupMain) {
    reconcileSetupRepoUnlocked(ctx);
  }

  if (!ctx.store.getLatestHubSetupReleaseMeta()) {
    const at = nowIso();
    const { files, canonical, setupJson, hash } = serializeSetupRepoFiles(migratedDoc, {
      release: 1,
      words: LEGACY_MIGRATION_WORDS,
      at,
    });
    const commitSha = commitFilesFastImport(sRepoPath, {
      ref: "refs/heads/main",
      files,
      authorName: "Helm Hub",
      authorEmail: "hub@helm.local",
      message: buildSetupCommitMessage({
        subject: `Setup release 1: ${LEGACY_MIGRATION_WORDS}`,
        release: 1,
        words: LEGACY_MIGRATION_WORDS,
        authorId: null,
        authorName: "Helm Hub",
      }),
      tag: "r1",
      sealKey: getCommitSealKey(ctx),
      sealScope: { kind: "setup" },
    });
    try {
      ctx.store.insertHubSetupRelease({
        number: 1,
        commitSha,
        hash,
        words: LEGACY_MIGRATION_WORDS,
        authorId: null,
        authorName: "Helm Hub",
        itemCount: canonical.items.length,
        setupJson,
        at,
      });
    } catch (err) {
      revertSetupGitRef(sRepoPath, null, "r1");
      throw err;
    }
  }

  // Read-back equality check: migration is finished ONLY when every migrated app and
  // Company Setup read back identically from Git and SQLite with valid Hub seals.
  for (const appCheck of expectedMigratedApps) {
    verifyAppRepoReadBack(ctx, appCheck.hubAppId, {
      ...(appCheck.checkHash ? { expectedHash: appCheck.expectedHash } : {}),
      requireSeal: appCheck.checkHash,
    });
  }
  verifySetupRepoReadBack(ctx, { expectedHash: expectedSetupHash, requireSeal: true });

  ctx.store.raw.transaction(() => {
    ctx.store.setSetting(SETUP_MIGRATION_SETTING_KEY, {
      verified: true,
      at: nowIso(),
      templateItems: templateItemCount,
      sharedApps,
      sharedAutomations,
      unconverted,
    });
    ctx.store.addAudit({
      actorId: null,
      actor: "Helm Hub",
      action: "Migrated legacy Master Template and org/shared.git into Company Setup and Apps",
      userId: null,
      user: null,
      detail: `${items.length} setup item(s), ${sharedApps.length} shared app(s), ${sharedAutomations.length} automation(s)${unconverted.length ? `, ${unconverted.length} unconverted` : ""}`,
    });
  })();

  return { migrated: true, templateItems: templateItemCount, sharedApps, sharedAutomations, unconverted };
}

// Re-export error types for route handlers
export { AppConflictError, AppForbiddenError, AppNotFoundError, AppValidationError };
