import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const REF = /^(env|secret):([\w./-]+)$/;
/** `${secret:name}` / `${env:VAR}` placeholders embedded in a larger value (e.g. `Bearer ${secret:token}`). */
const EMBEDDED_REF = /\$\{((?:env|secret):[\w./-]+)\}/g;

/**
 * Local, per-pod secret store (`<dataDir>/secrets.json`, mode 0600). Values
 * never enter the replicated op log, RPC responses, or logs — only references
 * (`env:VAR` / `secret:name`) travel.
 */
export class SecretStore {
  private cache?: Record<string, string>;

  constructor(
    private readonly file: string | undefined,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  private load(): Record<string, string> {
    if (this.cache) return this.cache;
    if (!this.file || !existsSync(this.file)) return (this.cache = {});
    try {
      this.cache = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, string>;
    } catch {
      this.cache = {};
    }
    return this.cache;
  }

  set(name: string, value: string): void {
    this.setMany([[name, value]]);
  }

  setMany(entries: readonly (readonly [string, string])[]): void {
    for (const [name] of entries) {
      if (!/^[\w./-]+$/.test(name)) throw new Error("invalid secret name");
    }
    const all = { ...this.load(), ...Object.fromEntries(entries) };
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(all, null, 2), { mode: 0o600, flag: "wx" });
        renameSync(temporary, this.file);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    this.cache = all;
  }

  delete(name: string): void {
    const all = { ...this.load() };
    delete all[name];
    this.cache = all;
    if (this.file) writeFileSync(this.file, JSON.stringify(all, null, 2), { mode: 0o600 });
  }

  /** Whether a stored (non-empty) secret exists under `name`. */
  has(name: string): boolean {
    const all = this.load();
    return Object.hasOwn(all, name) && !!all[name];
  }

  names(): string[] {
    return Object.keys(this.load()).sort();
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
    return kind === "env" ? this.env[name] || undefined : (Object.hasOwn(this.load(), name) ? this.load()[name] : undefined);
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
