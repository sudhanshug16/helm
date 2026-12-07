import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const REF = /^(env|secret):([\w./-]+)$/;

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
    if (!/^[\w./-]+$/.test(name)) throw new Error("invalid secret name");
    const all = { ...this.load(), [name]: value };
    this.cache = all;
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(this.file, JSON.stringify(all, null, 2), { mode: 0o600 });
      try {
        chmodSync(this.file, 0o600);
      } catch {
        // best effort
      }
    }
  }

  delete(name: string): void {
    const all = { ...this.load() };
    delete all[name];
    this.cache = all;
    if (this.file) writeFileSync(this.file, JSON.stringify(all, null, 2), { mode: 0o600 });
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
    return kind === "env" ? this.env[name] || undefined : this.load()[name];
  }

  /** Resolve a reference, or pass through a value that is not a reference (config read from env at startup). */
  resolveMaybe(value: string | undefined): string | undefined {
    if (!value) return undefined;
    return REF.test(value) ? this.resolveRef(value) : value;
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
