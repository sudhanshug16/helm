/**
 * Node / Bun file adapter for {@link RotatingDiagLog}. Deliberately not
 * re-exported from `@helm/protocol` (the browser bundle must stay `fs`-free):
 * import it as `@helm/protocol/diag-log-node` from helmd or Electron main.
 */
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { RotatingDiagLog, type DiagLogFs, type RotatingDiagLogOptions } from "./diag-log";

export const nodeDiagLogFs: DiagLogFs = {
  mkdirp: (dir) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); },
  append: (path, data) => { appendFileSync(path, data, { encoding: "utf8", mode: 0o600 }); },
  size: (path) => {
    try { return statSync(path).size; } catch { return 0; }
  },
  rename: (from, to) => { renameSync(from, to); },
  readTail: (path, maxBytes) => {
    let fd: number;
    try { fd = openSync(path, "r"); } catch { return ""; }
    try {
      const size = fstatSync(fd).size;
      const length = Math.max(0, Math.min(size, maxBytes));
      if (!length) return "";
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, size - length);
      return buffer.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
    }
  },
};

/** `<dir>/<name>.jsonl` + `<dir>/<name>.prev.jsonl`, each capped (5 MB by default). */
export function openDiagLog(dir: string, name: string, opts: Omit<RotatingDiagLogOptions, "dir" | "file" | "prevFile" | "fs"> = {}): RotatingDiagLog {
  return new RotatingDiagLog({ ...opts, dir, file: join(dir, `${name}.jsonl`), prevFile: join(dir, `${name}.prev.jsonl`), fs: nodeDiagLogFs });
}
