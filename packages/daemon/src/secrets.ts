import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errorMessage, type Logger } from "./util/log";

const REF = /^(env|secret):([\w./-]+)$/;
/** `${secret:name}` / `${env:VAR}` placeholders embedded in a larger value (e.g. `Bearer ${secret:token}`). */
const EMBEDDED_REF = /\$\{((?:env|secret):[\w./-]+)\}/g;
const NAME = /^[\w./-]+$/;

/**
 * Values that belong to this computer alone: the owner's whole Slack account (`slack/session.ts`). They are never sent to
 * or taken from other computers or Helm Hub, and no reference reaches them: a reference may come from an agent, which
 * could name a server of its own for the value to go to. Only the `LocalOnly` methods of {@link SecretStore} read or write them.
 */
const LOCAL_ONLY: ReadonlySet<string> = new Set(["slack.browser_session"]);
/** Never sent to or taken from another computer. Besides those above: this computer's own key to Helm Hub, so that each has its own and one can be signed out. */
const NOT_SYNCED: ReadonlySet<string> = new Set([...LOCAL_ONLY, "hub_api_key"]);

/** Per-key last-writer-wins metadata (`<file>.meta.json`); `deleted` marks a tombstone. */
export interface SecretMeta {
  updatedAt: number;
  deleted?: boolean;
  /** Kept only on this computer: never exported to mesh peers or Hub, and remote sync will not overwrite it. */
  localOnly?: boolean;
}

/** One key of a mesh secret-sync exchange. Only ever sent encrypted between mesh peers. */
export interface SecretSyncEntry {
  value?: string;
  updatedAt: number;
  deleted?: boolean;
}
export type SecretSyncState = Record<string, SecretSyncEntry>;

/** Atomically replace `file` (0600, temp + rename). */
function writePrivateAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Local, per-pod secret store (`<dataDir>/secrets.json`, mode 0600). Values
 * never enter the replicated op log, RPC responses, or logs — only references
 * (`env:VAR` / `secret:name`) travel. Mesh peers exchange values directly,
 * AES-256-GCM encrypted, over `POST /api/mesh/secrets` (see `mesh/secrets-sync.ts`),
 * reconciled per key by last-writer-wins on the metadata kept beside the file.
 */
export class SecretStore {
  private cache?: Record<string, string>;
  private metaCache?: Record<string, SecretMeta>;
  /** Set while the file exists but is unusable and could not be moved aside: reads see no secrets, writes are refused. */
  private blocked?: string;
  private readonly listeners = new Set<(changed: ReadonlySet<string>) => void>();

  constructor(
    private readonly file: string | undefined,
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly logger?: Logger,
  ) {}

  /** Subscribe to any persisted change in stored secrets (`set`, `setMany`, `setLocalOnly`, `delete`, `mergeSyncState`). */
  subscribe(listener: (changed: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private get metaFile(): string | undefined {
    return this.file ? `${this.file}.meta.json` : undefined;
  }

  private load(): Record<string, string> {
    if (this.cache) return this.cache;
    if (!this.file) return (this.cache = {});
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.blocked = undefined;
        return (this.cache = {});
      }
      // The contents may be fine (permissions, I/O): leave the file alone and retry on the next access.
      return this.block(`cannot read ${this.file}: ${errorMessage(e)}`);
    }
    const parsed = parseSecrets(text);
    if (!parsed) {
      const aside = `${this.file}.corrupt-${Date.now()}`;
      try {
        renameSync(this.file, aside);
        chmodSync(aside, 0o600);
      } catch (e) {
        if (existsSync(this.file)) return this.block(`${this.file} is damaged and could not be moved aside: ${errorMessage(e)}`);
      }
      this.logger?.error("secrets file is damaged; kept a copy and started with no secrets", { file: this.file, copy: aside });
    }
    this.blocked = undefined;
    return (this.cache = parsed ?? {});
  }

  /** Not cached, so access recovers once the file is usable again. */
  private block(reason: string): Record<string, string> {
    if (this.blocked !== reason) this.logger?.error("secrets are unavailable", { error: reason });
    this.blocked = reason;
    return {};
  }

  /**
   * LWW metadata. Keys stored before metadata existed get the file's mtime
   * (or 1), so any fresh edit on another pod wins over them.
   */
  private meta(): Record<string, SecretMeta> {
    if (this.metaCache) return this.metaCache;
    let meta: Record<string, SecretMeta> = {};
    const file = this.metaFile;
    if (file && existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        for (const [name, m] of Object.entries(raw ?? {})) {
          const entry = m as Partial<SecretMeta> | null;
          if (!NAME.test(name) || !entry || typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt)) continue;
          meta[name] = {
            updatedAt: entry.updatedAt,
            ...(entry.deleted ? { deleted: true } : {}),
            ...(entry.localOnly ? { localOnly: true } : {}),
          };
        }
      } catch {
        meta = {};
      }
    }
    let fallback = 1;
    if (this.file && existsSync(this.file)) {
      try {
        fallback = Math.max(1, Math.floor(statSync(this.file).mtimeMs));
      } catch {
        fallback = 1;
      }
    }
    const all = this.load();
    for (const name of Object.keys(all)) {
      const m = meta[name];
      if (!m || m.deleted) meta[name] = { updatedAt: m?.updatedAt ?? fallback };
    }
    if (!this.blocked) this.metaCache = meta;
    return meta;
  }

  private persist(all: Record<string, string>, meta: Record<string, SecretMeta>, changed?: ReadonlySet<string>): void {
    if (this.file) {
      writePrivateAtomic(this.file, JSON.stringify(all, null, 2));
      writePrivateAtomic(this.metaFile!, JSON.stringify(meta, null, 2));
    }
    this.cache = all;
    this.metaCache = meta;
    if (changed && changed.size > 0) {
      for (const listener of [...this.listeners]) {
        try {
          listener(changed);
        } catch {
          // listener errors never affect secret persistence
        }
      }
    }
  }

  /** The stored values, or an error when they cannot be read: writing on top of a failed read would drop the rest. */
  private loadForWrite(): Record<string, string> {
    const all = this.load();
    if (this.blocked) throw new Error(`secrets were not saved: ${this.blocked}`);
    return { ...all };
  }

  set(name: string, value: string, opts?: { localOnly?: boolean }): void {
    this.setMany([[name, value]], opts);
  }

  setMany(entries: readonly (readonly [string, string])[], opts?: { localOnly?: boolean }): void {
    for (const [name] of entries) {
      if (!NAME.test(name) || LOCAL_ONLY.has(name)) throw new Error("invalid secret name");
    }
    this.write(entries, opts);
  }

  /** Stores one of the {@link LOCAL_ONLY} values, for the code that owns it. */
  setLocalOnly(name: string, value: string): void {
    if (!LOCAL_ONLY.has(name)) throw new Error("invalid secret name");
    this.write([[name, value]], { localOnly: true });
  }

  private write(entries: readonly (readonly [string, string])[], opts?: { localOnly?: boolean }): void {
    const all = { ...this.loadForWrite(), ...Object.fromEntries(entries) };
    const meta = { ...this.meta() };
    const now = Date.now();
    for (const [name] of entries) {
      const keepLocalOnly = opts?.localOnly !== undefined ? opts.localOnly : Boolean(meta[name]?.localOnly);
      meta[name] = {
        updatedAt: Math.max(now, (meta[name]?.updatedAt ?? 0) + 1),
        ...(keepLocalOnly ? { localOnly: true } : {}),
      };
    }
    this.persist(all, meta, new Set(entries.map(([name]) => name)));
  }

  /** True when `name` is marked "only on this computer" (built-in or user-selected). */
  isLocalOnly(name: string): boolean {
    if (LOCAL_ONLY.has(name)) return true;
    return Boolean(this.meta()[name]?.localOnly);
  }

  /** True when a paired phone may not overwrite this secret or change its local-only mark. */
  isProtectedFromPhone(name: string): boolean {
    return NOT_SYNCED.has(name) || this.isLocalOnly(name);
  }

  delete(name: string): void {
    const all = this.loadForWrite();
    delete all[name];
    const meta = { ...this.meta() };
    // Tombstone, so deleting a secret on one pod removes it from mesh peers too.
    meta[name] = { updatedAt: Math.max(Date.now(), (meta[name]?.updatedAt ?? 0) + 1), deleted: true };
    this.persist(all, meta, new Set([name]));
  }

  /**
   * Full LWW state (values + tombstones) for an encrypted mesh exchange.
   * Never return this from an RPC, log it, or write it to the op log.
   */
  exportSyncState(): SecretSyncState {
    const all = this.load();
    const out: SecretSyncState = {};
    for (const [name, m] of Object.entries(this.meta())) {
      if (NOT_SYNCED.has(name) || m.localOnly) continue;
      if (m.deleted) out[name] = { updatedAt: m.updatedAt, deleted: true };
      else if (Object.hasOwn(all, name)) out[name] = { value: all[name], updatedAt: m.updatedAt };
    }
    return out;
  }

  /**
   * Merge a peer's state: per key, the strictly newer `updatedAt` wins; on a
   * tie a live value beats a tombstone, then the lexicographically greater
   * value wins (deterministic on both sides). Persists only when something changed.
   */
  mergeSyncState(incoming: unknown): { applied: number; deleted: number } {
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return { applied: 0, deleted: 0 };
    const all = this.loadForWrite();
    const meta = { ...this.meta() };
    let applied = 0;
    let deleted = 0;
    const changed = new Set<string>();
    for (const [name, raw] of Object.entries(incoming as Record<string, unknown>)) {
      if (!NAME.test(name) || NOT_SYNCED.has(name) || !raw || typeof raw !== "object") continue;
      const entry = raw as Partial<SecretSyncEntry>;
      if (typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt) || entry.updatedAt <= 0) continue;
      const isDelete = entry.deleted === true;
      if (!isDelete && (typeof entry.value !== "string" || !entry.value)) continue;
      const local = meta[name];
      if (local?.localOnly) continue;
      if (local && !incomingWins(local, all[name], entry.updatedAt, isDelete, entry.value)) continue;
      if (isDelete) {
        if (Object.hasOwn(all, name)) deleted++;
        delete all[name];
        meta[name] = { updatedAt: entry.updatedAt, deleted: true };
      } else {
        all[name] = entry.value as string;
        meta[name] = { updatedAt: entry.updatedAt };
        applied++;
      }
      changed.add(name);
    }
    if (changed.size > 0) this.persist(all, meta, changed);
    return { applied, deleted };
  }

  /** Whether a stored (non-empty) secret exists under `name`. */
  has(name: string): boolean {
    const all = this.load();
    return Object.hasOwn(all, name) && !!all[name];
  }

  names(): string[] {
    return Object.keys(this.load()).sort();
  }

  /** Names of stored secrets marked local-only (kept only on this computer, never synced). */
  localOnlyNames(): string[] {
    const all = this.load();
    const meta = this.meta();
    return Object.keys(all).filter((name) => NOT_SYNCED.has(name) || meta[name]?.localOnly === true).sort();
  }

  /** True when `value` is an `env:` / `secret:` reference. */
  static isRef(value: unknown): value is string {
    return typeof value === "string" && REF.test(value);
  }

  /** Resolve `env:VAR` / `secret:name`. Returns undefined when unset. Throws on raw values. */
  resolveRef(ref: string | undefined): string | undefined {
    if (!ref) return undefined;
    const m = REF.exec(ref);
    if (!m) throw new Error("credentials must be referenced as env:VAR or secret:name");
    const [, kind, name] = m as unknown as [string, "env" | "secret", string];
    if (kind === "secret" && LOCAL_ONLY.has(name)) return undefined;
    return kind === "env" ? this.env[name] || undefined : (Object.hasOwn(this.load(), name) ? this.load()[name] : undefined);
  }

  /** One of the {@link LOCAL_ONLY} values, for the code that owns it. Never pass a name that came from anywhere else. */
  readLocalOnly(name: string): string | undefined {
    const all = this.load();
    return LOCAL_ONLY.has(name) && Object.hasOwn(all, name) ? all[name] : undefined;
  }

  /** True when `value` embeds at least one `${secret:name}` / `${env:VAR}` placeholder. */
  static hasEmbeddedRef(value: unknown): value is string {
    return typeof value === "string" && new RegExp(EMBEDDED_REF.source).test(value);
  }

  /**
   * Resolve a reference, or pass through a value that is not a reference (config read from env at startup).
   * Embedded placeholders (`Bearer ${secret:token}`) are substituted; any unset placeholder makes the whole value unset.
   */
  resolveMaybe(value: string | undefined): string | undefined {
    if (!value) return undefined;
    if (REF.test(value)) return this.resolveRef(value);
    if (!SecretStore.hasEmbeddedRef(value)) return value;
    let missing = false;
    const out = value.replace(EMBEDDED_REF, (_m, ref: string) => {
      const resolved = this.resolveRef(ref);
      if (resolved === undefined) missing = true;
      return resolved ?? "";
    });
    return missing ? undefined : out;
  }

  /** Resolve every reference-valued string in a flat record (e.g. MCP server env / headers). */
  resolveRecord(rec: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec ?? {})) {
      const resolved = this.resolveMaybe(v);
      if (resolved !== undefined) out[k] = resolved;
    }
    return out;
  }
}

/** The stored name -> value map, or undefined when the text is not one. */
function parseSecrets(text: string): Record<string, string> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
}

/** Strict LWW with a deterministic tie-break (live beats tombstone, then greater value). Equal states never "win". */
function incomingWins(local: SecretMeta, localValue: string | undefined, updatedAt: number, isDelete: boolean, value: string | undefined): boolean {
  if (updatedAt !== local.updatedAt) return updatedAt > local.updatedAt;
  const localDeleted = !!local.deleted || localValue === undefined;
  if (isDelete) return false;
  if (localDeleted) return true;
  return (value ?? "") > (localValue ?? "");
}
