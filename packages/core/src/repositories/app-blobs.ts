import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/** Inline threshold for `app_versions.doc_json`: documents larger than 16 KB live in the blob store by `doc_hash`. */
export const APP_INLINE_DOC_BYTES = 16 * 1024;

const HASH_RE = /^[0-9a-f]{64}$/;

/** Content-addressed store for large canonical AppDoc JSON payloads, keyed by SHA-256 hex digest. */
export interface AppBlobStore {
  put(hash: string, content: string): void;
  get(hash: string): string | undefined;
  has(hash: string): boolean;
  delete(hash: string): boolean;
  listHashes(): string[];
}

function assertHash(hash: string): void {
  if (!HASH_RE.test(hash)) throw new Error(`Invalid blob hash: ${hash}`);
}

/** In-memory blob store (used by `:memory:` SQLite databases in tests). */
export class MemoryAppBlobStore implements AppBlobStore {
  private readonly map = new Map<string, string>();

  put(hash: string, content: string): void {
    assertHash(hash);
    this.map.set(hash, content);
  }

  get(hash: string): string | undefined {
    return HASH_RE.test(hash) ? this.map.get(hash) : undefined;
  }

  has(hash: string): boolean {
    return HASH_RE.test(hash) && this.map.has(hash);
  }

  delete(hash: string): boolean {
    return HASH_RE.test(hash) ? this.map.delete(hash) : false;
  }

  listHashes(): string[] {
    return [...this.map.keys()].sort();
  }
}

/** Filesystem content-addressed blob store (`<dir>/<hash>.json`, mode 0600, atomic temp + rename). */
export class FileAppBlobStore implements AppBlobStore {
  constructor(readonly dir: string) {}

  put(hash: string, content: string): void {
    assertHash(hash);
    const target = join(this.dir, `${hash}.json`);
    if (existsSync(target)) return; // content-addressed: immutable once written
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  get(hash: string): string | undefined {
    if (!HASH_RE.test(hash)) return undefined;
    const target = join(this.dir, `${hash}.json`);
    if (!existsSync(target)) return undefined;
    try {
      return readFileSync(target, "utf8");
    } catch {
      return undefined;
    }
  }

  has(hash: string): boolean {
    return HASH_RE.test(hash) && existsSync(join(this.dir, `${hash}.json`));
  }

  delete(hash: string): boolean {
    if (!HASH_RE.test(hash)) return false;
    const target = join(this.dir, `${hash}.json`);
    if (!existsSync(target)) return false;
    rmSync(target, { force: true });
    return true;
  }

  listHashes(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json") && HASH_RE.test(f.slice(0, -5)))
      .map((f) => f.slice(0, -5))
      .sort();
  }
}
