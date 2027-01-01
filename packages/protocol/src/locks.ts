import { canonicalJson } from "./canonical";
import type { SetupItemKind } from "./merge";

/**
 * Single canonical lock engine shared by Hub dashboard, Hub setup/app checks,
 * 3-way merge (`merge()` / `apply()`), undo/go-back, and local editing on the
 * computer.
 *
 * Pure TypeScript with zero `node:` imports so browsers, React Native, Core,
 * Daemon, and Hub all enforce identical lock rules.
 */

export const LOCK_WILDCARDS: ReadonlySet<string> = new Set(["*", "all"]);

export interface LockOptionSpec {
  id: string;
  label: string;
}

/** Canonical lock options offered per company setup item kind (also used by Hub dashboard). */
export const LOCK_OPTIONS_BY_KIND: Readonly<Record<SetupItemKind, readonly LockOptionSpec[]>> = {
  app: [
    { id: "confirm", label: "Confirmation prompts" },
    { id: "connections", label: "Connections" },
    { id: "actions", label: "Action buttons" },
    { id: "*", label: "Whole app (no changes)" },
  ],
  connection: [
    { id: "url", label: "Address" },
    { id: "auth", label: "Sign-in method" },
    { id: "*", label: "Whole connection" },
  ],
  site: [
    { id: "url", label: "Web address" },
    { id: "*", label: "Whole site" },
  ],
  skill: [
    { id: "body", label: "Instructions" },
    { id: "*", label: "Whole skill" },
  ],
  fact: [{ id: "*", label: "Whole fact" }],
  habit: [{ id: "*", label: "Whole habit" }],
  dictation_word: [{ id: "*", label: "Spelling" }],
  dictation_snippet: [{ id: "*", label: "Whole shortcut" }],
  dictation_config: [{ id: "*", label: "Voice setting" }],
  schedule: [
    { id: "cadence", label: "Timing" },
    { id: "*", label: "Whole schedule" },
  ],
  automation: [{ id: "*", label: "Whole automation" }],
  harness: [{ id: "*", label: "Whole tool" }],
  first_step: [{ id: "*", label: "Whole step" }],
};

const CONNECTION_AUTH_FIELDS = ["auth", "oauth", "headers", "env", "needsSignIn", "requiredSecrets", "command", "args"] as const;
const SCHEDULE_CADENCE_FIELDS = ["cadence", "cron", "schedule", "interval", "when", "timezone"] as const;
const SKILL_BODY_FIELDS = ["body", "content"] as const;
const APP_CONFIRM_CONTAINERS = ["actions", "components", "pages"] as const;

export interface LockCheckOptions {
  itemKind?: SetupItemKind;
}

export interface LockedChange {
  /** Normalized field path that was locked (or `"*"` for whole item, `"must"`, `"locked"`). */
  path: string;
  kind: "value" | "locked_list" | "must" | "removed";
  before?: unknown;
  after?: unknown;
  message: string;
}

export interface SetupItemLockState {
  must?: boolean;
  locked?: readonly string[];
  data?: unknown;
  label?: string;
  who?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const eq = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

function cleanPath(path: string): string {
  return path.trim().replace(/^\.+|\.+$/g, "");
}

function stripDataPrefix(path: string): string {
  return path.startsWith("data.") ? path.slice("data.".length) : path;
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || (prefix !== "" && path.startsWith(`${prefix}.`));
}

function isDescendantTarget(path: string, target: string): boolean {
  return path === "" || target.startsWith(`${path}.`);
}

function itemKeyOf(item: unknown): string | undefined {
  if (!isObj(item)) return undefined;
  if (typeof item.id === "string" && item.id) return item.id;
  if (typeof item.trigger === "string" && item.trigger) return item.trigger;
  if (typeof item.key === "string" && item.key) return item.key;
  return undefined;
}

function isIdKeyedArray(arr: readonly unknown[]): boolean {
  if (arr.length === 0) return false;
  const seen = new Set<string>();
  for (const x of arr) {
    const k = itemKeyOf(x);
    if (!k || seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

/** Normalize a lock list/set into trimmed, deduplicated lock entries. */
export function normalizeLocks(locks?: readonly string[] | ReadonlySet<string>): ReadonlySet<string> {
  if (!locks) return new Set();
  const out = new Set<string>();
  for (const raw of locks) {
    const cleaned = cleanPath(String(raw ?? ""));
    if (cleaned) out.add(cleaned);
  }
  return out;
}

/** True when `locks` contains a whole-item wildcard (`"*"` or `"all"`). */
export function isWildcardLock(locks?: readonly string[] | ReadonlySet<string>): boolean {
  const set = locks instanceof Set ? locks : normalizeLocks(locks);
  for (const entry of set) {
    const stripped = stripDataPrefix(entry);
    if (LOCK_WILDCARDS.has(entry) || LOCK_WILDCARDS.has(stripped)) return true;
  }
  return false;
}

/**
 * Single source of truth for whether `path` is locked under `locks`.
 *
 * Supports:
 * - Wildcards: `"*"` and `"all"` lock every path (including root `""`).
 * - Exact & ancestor paths: locking `"a.b"` locks `"a.b"` and `"a.b.c"`.
 * - `"data."` prefix equivalence: locking `"data.url"` or `"url"` matches both.
 * - Semantic locks from Hub dashboard:
 *   - `"confirm"` locks any confirmation rule (`confirm`, `*.confirm`, `*.confirm.*`).
 *   - `"auth"` (connections) locks auth/sign-in fields (`auth`, `oauth`, `headers`, `env`, `needsSignIn`, `requiredSecrets`, `command`, `args`).
 *   - `"cadence"` (schedules) locks timing fields (`cadence`, `cron`, `schedule`, `interval`, `when`, `timezone`).
 *   - `"body"` (skills) locks both `body` and `content`.
 */
export function isPathLocked(
  locks: readonly string[] | ReadonlySet<string> | undefined,
  path: string,
  opts: LockCheckOptions = {},
): boolean {
  const set = normalizeLocks(locks);
  if (set.size === 0) return false;

  const p = cleanPath(path);
  const pNoData = stripDataPrefix(p);

  for (const rawLock of set) {
    const lNoData = stripDataPrefix(rawLock);
    if (LOCK_WILDCARDS.has(rawLock) || LOCK_WILDCARDS.has(lNoData)) return true;

    // Exact or ancestor lock (with or without leading `data.`)
    if (p !== "" && (matchesPrefix(p, rawLock) || matchesPrefix(pNoData, lNoData))) {
      return true;
    }

    // Semantic locks
    if (lNoData === "confirm" && (!opts.itemKind || opts.itemKind === "app")) {
      if (pNoData === "confirm" || pNoData.endsWith(".confirm") || pNoData.includes(".confirm.")) {
        return true;
      }
    }
    if (lNoData === "auth" && (!opts.itemKind || opts.itemKind === "connection")) {
      if (CONNECTION_AUTH_FIELDS.some((f) => matchesPrefix(pNoData, f))) return true;
    }
    if (lNoData === "cadence" && (!opts.itemKind || opts.itemKind === "schedule")) {
      if (SCHEDULE_CADENCE_FIELDS.some((f) => matchesPrefix(pNoData, f))) return true;
    }
    if (lNoData === "body" && opts.itemKind === "skill") {
      if (SKILL_BODY_FIELDS.some((f) => matchesPrefix(pNoData, f))) return true;
    }
  }

  return false;
}

/**
 * True if `path` itself is locked OR any descendant under `path` may be locked.
 * Used by `merge()`, `findLockedChanges()`, and `enforceLocks()` so they never
 * short-circuit a parent object when a child path is locked.
 */
export function hasLockedDescendant(
  locks: readonly string[] | ReadonlySet<string> | undefined,
  path: string,
  opts: LockCheckOptions = {},
): boolean {
  const set = normalizeLocks(locks);
  if (set.size === 0) return false;

  const p = cleanPath(path);
  if (p === "") return true;
  if (isPathLocked(set, p, opts)) return true;

  const pNoData = stripDataPrefix(p);

  for (const rawLock of set) {
    const lNoData = stripDataPrefix(rawLock);
    if (LOCK_WILDCARDS.has(rawLock) || LOCK_WILDCARDS.has(lNoData)) return true;
    if (isDescendantTarget(p, rawLock) || isDescendantTarget(pNoData, lNoData)) return true;

    if (lNoData === "confirm" && (!opts.itemKind || opts.itemKind === "app")) {
      if (
        pNoData === "data" ||
        APP_CONFIRM_CONTAINERS.some((c) => matchesPrefix(pNoData, c) || isDescendantTarget(pNoData, c))
      ) {
        return true;
      }
    }
    if (lNoData === "auth" && (!opts.itemKind || opts.itemKind === "connection")) {
      if (pNoData === "data" || CONNECTION_AUTH_FIELDS.some((f) => isDescendantTarget(pNoData, f))) {
        return true;
      }
    }
    if (lNoData === "cadence" && (!opts.itemKind || opts.itemKind === "schedule")) {
      if (pNoData === "data" || SCHEDULE_CADENCE_FIELDS.some((f) => isDescendantTarget(pNoData, f))) {
        return true;
      }
    }
    if (lNoData === "body" && opts.itemKind === "skill") {
      if (pNoData === "data" || SKILL_BODY_FIELDS.some((f) => isDescendantTarget(pNoData, f))) {
        return true;
      }
    }
  }

  return false;
}

function humanizeLockedPath(path: string): string {
  if (!path || LOCK_WILDCARDS.has(path)) return "this item";
  const cleaned = stripDataPrefix(path);
  if (cleaned === "url") return "the address";
  if (cleaned === "confirm" || cleaned.endsWith(".confirm") || cleaned.includes(".confirm.")) return "confirmation prompts";
  if (cleaned === "connections" || cleaned.startsWith("connections.")) return "connections";
  if (cleaned === "actions" || cleaned.startsWith("actions.")) return "action buttons";
  if (cleaned === "body" || cleaned === "content") return "the instructions";
  if (cleaned === "must") return "the required setting";
  if (cleaned === "locked") return "locked settings";
  const last = cleaned.split(".").at(-1) ?? cleaned;
  return last.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
}

/**
 * Find every locked field that changed between `before` and `after`.
 * Compares canonical JSON values recursively and respects wildcards, child paths,
 * `"data."` prefixes, and semantic locks.
 */
export function findLockedChanges(
  locks: readonly string[] | ReadonlySet<string> | undefined,
  before: unknown,
  after: unknown,
  opts: LockCheckOptions = {},
): LockedChange[] {
  const set = normalizeLocks(locks);
  if (set.size === 0 || eq(before, after)) return [];

  const out: LockedChange[] = [];

  const walk = (a: unknown, b: unknown, path: string): void => {
    if (eq(a, b)) return;
    if (isPathLocked(set, path, opts)) {
      const displayPath = path || "*";
      out.push({
        path: displayPath,
        kind: "value",
        before: a,
        after: b,
        message: `Your company keeps ${humanizeLockedPath(displayPath)} locked.`,
      });
      return;
    }
    if (!hasLockedDescendant(set, path, opts)) return;

    if (isObj(a) || isObj(b)) {
      const objA = isObj(a) ? a : {};
      const objB = isObj(b) ? b : {};
      const keys = [...new Set([...Object.keys(objA), ...Object.keys(objB)])].sort();
      for (const k of keys) {
        const sub = path ? `${path}.${k}` : k;
        walk(objA[k], objB[k], sub);
      }
      return;
    }

    if (Array.isArray(a) || Array.isArray(b)) {
      const arrA = Array.isArray(a) ? a : [];
      const arrB = Array.isArray(b) ? b : [];
      if (
        (arrA.length === 0 || isIdKeyedArray(arrA)) &&
        (arrB.length === 0 || isIdKeyedArray(arrB)) &&
        (arrA.length > 0 || arrB.length > 0)
      ) {
        const mapA = new Map(arrA.map((x) => [itemKeyOf(x)!, x]));
        const mapB = new Map(arrB.map((x) => [itemKeyOf(x)!, x]));
        const ids = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
        for (const id of ids) {
          const sub = path ? `${path}.${id}` : id;
          walk(mapA.get(id), mapB.get(id), sub);
        }
        return;
      }
      const len = Math.max(arrA.length, arrB.length);
      for (let i = 0; i < len; i++) {
        const sub = path ? `${path}.${i}` : String(i);
        walk(arrA[i], arrB[i], sub);
      }
    }
  };

  walk(before, after, "");
  return out;
}

/**
 * Canonical lock check for company setup items (used by Hub `diffSetupDocs` /
 * `PUT /api/setup` / `/git/setup.git` pre-receive and computer setup checks).
 *
 * Detects:
 * - Adding or removing an item that has `locked` fields or `must: true`
 * - Changing an item's `locked` list or `must` flag
 * - Changing the value of any locked field (including `"*"`, child paths, and semantic locks)
 */
export function checkSetupItemLocks(
  prev: SetupItemLockState | undefined,
  next: SetupItemLockState | undefined,
  opts: LockCheckOptions = {},
): { violated: boolean; changes: LockedChange[] } {
  const changes: LockedChange[] = [];

  if (!prev && next) {
    const nextLocks = normalizeLocks(next.locked);
    if (nextLocks.size > 0) {
      changes.push({
        path: "locked",
        kind: "locked_list",
        after: [...nextLocks].sort(),
        message: "Only admins can add items with locked settings.",
      });
    }
    if (next.must) {
      changes.push({
        path: "must",
        kind: "must",
        after: true,
        message: "Only admins can mark an item as required.",
      });
    }
    return { violated: changes.length > 0, changes };
  }

  if (prev && !next) {
    const prevLocks = normalizeLocks(prev.locked);
    if (prevLocks.size > 0 || prev.must) {
      changes.push({
        path: "*",
        kind: "removed",
        before: prev.data,
        message: prev.must
          ? "Only admins can remove a required company item."
          : "Only admins can remove an item with locked settings.",
      });
    }
    return { violated: changes.length > 0, changes };
  }

  if (!prev || !next) return { violated: false, changes: [] };

  const prevLocks = normalizeLocks(prev.locked);
  const nextLocks = normalizeLocks(next.locked);

  if (canonicalJson([...prevLocks].sort()) !== canonicalJson([...nextLocks].sort())) {
    changes.push({
      path: "locked",
      kind: "locked_list",
      before: [...prevLocks].sort(),
      after: [...nextLocks].sort(),
      message: "Only admins can add, remove, or change locked settings.",
    });
  }

  if (Boolean(prev.must) !== Boolean(next.must)) {
    changes.push({
      path: "must",
      kind: "must",
      before: Boolean(prev.must),
      after: Boolean(next.must),
      message: "Only admins can change whether a company item is required.",
    });
  }

  if (prevLocks.size > 0) {
    changes.push(...findLockedChanges(prevLocks, prev.data, next.data, opts));
    if (isWildcardLock(prevLocks)) {
      if (prev.label !== undefined && next.label !== undefined && prev.label !== next.label) {
        changes.push({
          path: "label",
          kind: "value",
          before: prev.label,
          after: next.label,
          message: "Your company keeps this item locked.",
        });
      }
      if (prev.who !== undefined && next.who !== undefined && !eq(prev.who, next.who)) {
        changes.push({
          path: "who",
          kind: "value",
          before: prev.who,
          after: next.who,
          message: "Your company keeps who gets this item locked.",
        });
      }
    }
  }

  return { violated: changes.length > 0, changes };
}

/**
 * Enforce `locks` on `candidate` against `authoritative` (the company's value).
 * Any locked path whose value differs in `candidate` is restored to `authoritative`,
 * returning both the enforced result and the list of reverted changes.
 */
export function enforceLocks<T>(
  authoritative: T,
  candidate: T,
  locks: readonly string[] | ReadonlySet<string> | undefined,
  opts: LockCheckOptions = {},
): { result: T; reverted: LockedChange[] } {
  const set = normalizeLocks(locks);
  if (set.size === 0 || eq(authoritative, candidate)) {
    return { result: structuredClone(candidate), reverted: [] };
  }

  const reverted: LockedChange[] = [];

  const enforce = (auth: unknown, cand: unknown, path: string): unknown => {
    if (eq(auth, cand)) return structuredClone(cand);

    if (isPathLocked(set, path, opts)) {
      const displayPath = path || "*";
      reverted.push({
        path: displayPath,
        kind: "value",
        before: cand,
        after: auth,
        message: `Your company keeps ${humanizeLockedPath(displayPath)} locked.`,
      });
      return structuredClone(auth);
    }

    if (!hasLockedDescendant(set, path, opts)) {
      return structuredClone(cand);
    }

    if (isObj(auth) && isObj(cand)) {
      const out: Record<string, unknown> = {};
      const keys = [...new Set([...Object.keys(auth), ...Object.keys(cand)])].sort();
      for (const k of keys) {
        const sub = path ? `${path}.${k}` : k;
        const aV = auth[k];
        const cV = cand[k];
        if (eq(aV, cV)) {
          if (cV !== undefined) out[k] = structuredClone(cV);
          continue;
        }
        const nextVal = enforce(aV, cV, sub);
        if (nextVal !== undefined) out[k] = nextVal;
      }
      return out;
    }

    if (Array.isArray(auth) && Array.isArray(cand)) {
      if (
        (auth.length === 0 || isIdKeyedArray(auth)) &&
        (cand.length === 0 || isIdKeyedArray(cand)) &&
        (auth.length > 0 || cand.length > 0)
      ) {
        const authById = new Map(auth.map((x) => [itemKeyOf(x)!, x]));
        const out: unknown[] = [];
        const seen = new Set<string>();
        for (const item of cand) {
          const id = itemKeyOf(item)!;
          seen.add(id);
          const sub = path ? `${path}.${id}` : id;
          const nextVal = enforce(authById.get(id), item, sub);
          if (nextVal !== undefined) out.push(nextVal);
        }
        // Restore any deleted item that was locked or contained locked descendants.
        for (const item of auth) {
          const id = itemKeyOf(item)!;
          if (seen.has(id)) continue;
          const sub = path ? `${path}.${id}` : id;
          if (isPathLocked(set, sub, opts) || hasLockedDescendant(set, sub, opts)) {
            const restored = enforce(item, undefined, sub);
            if (restored !== undefined) out.push(restored);
          }
        }
        return out;
      }
      const len = Math.max(auth.length, cand.length);
      const out: unknown[] = [];
      for (let i = 0; i < len; i++) {
        const sub = path ? `${path}.${i}` : String(i);
        const nextVal = enforce(auth[i], cand[i], sub);
        if (nextVal !== undefined) out.push(nextVal);
      }
      return out;
    }

    // Mismatched shape (e.g. candidate deleted or replaced an object that holds locked descendants).
    const descChanges = findLockedChanges(set, auth, cand, opts);
    if (descChanges.length > 0) {
      for (const ch of descChanges) {
        reverted.push({
          ...ch,
          before: ch.after,
          after: ch.before,
        });
      }
      return structuredClone(auth);
    }
    return structuredClone(cand);
  };

  const result = enforce(authoritative, candidate, "") as T;
  return { result, reverted };
}

/**
 * Plain-English one-sentence notice telling the person once that a company-locked
 * change was not kept.
 */
export function describeLockedNotice(changes: readonly LockedChange[], itemLabel?: string): string {
  if (changes.length === 0) return "";
  const hasWhole = changes.some((c) => LOCK_WILDCARDS.has(c.path) || c.kind === "removed");
  const subject = itemLabel ? `"${itemLabel}"` : "this item";
  if (hasWhole) {
    return `Your company keeps ${subject} locked, so your change wasn't kept.`;
  }
  const fields = [...new Set(changes.map((c) => humanizeLockedPath(c.path)))];
  if (fields.length === 1) {
    return `Your company keeps ${fields[0]} on ${subject} locked, so the company setting stayed.`;
  }
  return `Your company keeps ${fields.slice(0, 2).join(" and ")} on ${subject} locked, so the company settings stayed.`;
}

/**
 * Plain-English notice shown when going back to an earlier version while one or
 * more locked fields remain at the company's newest released value.
 */
export function describeLockedStayNotice(changes: readonly LockedChange[]): string {
  if (changes.length === 0) return "";
  const hasAddress = changes.some((c) => {
    const p = stripDataPrefix(c.path);
    return p === "url" || p.endsWith(".url") || p === "connections" || p.startsWith("connections.");
  });
  const hasConfirm = changes.some((c) => {
    const p = stripDataPrefix(c.path);
    return p === "confirm" || p.endsWith(".confirm") || p.includes(".confirm.");
  });
  if (hasAddress && !hasConfirm && changes.length === 1) {
    return "The address stays as the company set it.";
  }
  if (hasAddress && hasConfirm) {
    return "The address and confirmation prompts stay as the company set them.";
  }
  if (hasAddress) {
    return "The address stays as the company set it.";
  }
  if (hasConfirm) {
    return "Confirmation prompts stay as the company set them.";
  }
  const hasWhole = changes.some((c) => LOCK_WILDCARDS.has(c.path));
  if (hasWhole) {
    return "Locked company settings stay as the company set them.";
  }
  const first = humanizeLockedPath(changes[0]!.path);
  const label = first.charAt(0).toUpperCase() + first.slice(1);
  return `${label} stays as the company set it.`;
}
