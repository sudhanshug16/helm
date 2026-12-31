import { RunCheckpoint } from "@helm/protocol";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writePrivateJson } from "../config";
import { markProcesses, type ProcessMark } from "./processes";

const LOST_KEPT_MS = 7 * 24 * 3_600_000;

/**
 * What this pod's runs did, on its own disk, so that a restart goes on with them. One file for each run, readable by
 * the owner only. A run that went on elsewhere leaves its last text in `lost/` for a week: it is never shown as an answer.
 */
export class CheckpointStore {
  private readonly saved = new Map<string, string>();
  private pids = "";

  /** Without `dir` nothing is kept (a pod in memory). */
  constructor(private readonly dir?: string) {
    if (!dir) return;
    mkdirSync(join(dir, "lost"), { recursive: true, mode: 0o700 });
    for (const name of readdirSync(join(dir, "lost"))) {
      const file = join(dir, "lost", name);
      if (Date.now() - statSync(file).mtimeMs > LOST_KEPT_MS) rmSync(file, { force: true });
    }
  }

  save(checkpoint: RunCheckpoint): void {
    const state = `${checkpoint.epoch}:${checkpoint.rev}:${checkpoint.movable}`;
    if (!this.dir || this.saved.get(checkpoint.runId) === state) return;
    writePrivateJson(this.file(checkpoint.runId), checkpoint);
    this.saved.set(checkpoint.runId, state);
  }

  load(runId: string): RunCheckpoint | undefined {
    if (!this.dir) return undefined;
    try {
      return RunCheckpoint.parse(JSON.parse(readFileSync(this.file(runId), "utf8")));
    } catch {
      return undefined; // none, or cut off by the crash
    }
  }

  drop(runId: string): void {
    this.saved.delete(runId);
    if (this.dir) rmSync(this.file(runId), { force: true });
  }

  lost(checkpoint: RunCheckpoint): void {
    this.save(checkpoint);
    this.saved.delete(checkpoint.runId);
    if (this.dir) renameSync(this.file(checkpoint.runId), join(this.dir, "lost", `${checkpoint.runId}-${checkpoint.epoch}.json`));
  }

  /** Drop the files of runs that are not `active` any more. */
  sweep(active: ReadonlySet<string>): void {
    if (!this.dir) return;
    for (const name of readdirSync(this.dir)) {
      const id = /^(run_.+)\.json$/.exec(name)?.[1];
      if (id && !active.has(id)) this.drop(id);
    }
  }

  /** Remember the harness processes, which outlive a helmd that is killed. */
  saveProcesses(pids: readonly number[]): void {
    const key = [...pids].sort().join();
    if (!this.dir || this.pids === key) return;
    this.pids = key;
    writePrivateJson(join(this.dir, "processes.json"), markProcesses(pids));
  }

  leftProcesses(): ProcessMark[] {
    if (!this.dir) return [];
    try {
      return JSON.parse(readFileSync(join(this.dir, "processes.json"), "utf8")) as ProcessMark[];
    } catch {
      return [];
    }
  }

  private file(runId: string): string {
    return join(this.dir!, `${runId}.json`);
  }
}
