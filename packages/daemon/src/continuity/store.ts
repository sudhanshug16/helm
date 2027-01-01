import { checkpointAfter, mergeCheckpoint, RunCheckpoint } from "@helm/protocol";
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateJson } from "../config";
import { markProcesses, type ProcessMark } from "./processes";
import { KNOWN_LATE_MS, type KnownWitness } from "./witnesses";

const LOST_KEPT_MS = 7 * 24 * 3_600_000;
/** Times that change with every beat are written this often. The rest of KNOWN_LATE_MS is for a beat after the last look. */
const WITNESS_TIMES_MS = KNOWN_LATE_MS / 2;

/**
 * What this pod's runs did, on its own disk, so that a restart goes on with them. One file for each run, readable by
 * the owner only: a checkpoint, and then a line for each time something changed. A run that went on elsewhere leaves
 * its last text in `lost/` for a week: it is never shown as an answer.
 */
export class CheckpointStore {
  private readonly saved = new Map<string, { of: RunCheckpoint; whole: number; added: number }>();
  private pids = "";
  private witnesses?: string;

  /** Without `dir` nothing is kept (a pod in memory). */
  constructor(private readonly dir?: string) {
    if (dir) mkdirSync(join(dir, "lost"), { recursive: true, mode: 0o700 });
  }

  save(checkpoint: RunCheckpoint): void {
    const { dir } = this;
    const { runId, epoch, rev } = checkpoint;
    const last = this.saved.get(runId);
    if (!dir || (last?.of.epoch === epoch && last.of.rev === rev)) return;
    const file = this.file(runId);
    if (last?.of.epoch === epoch && last.of.rev > 0 && last.of.rev >= checkpoint.base && last.added < Math.max(last.whole, 10_000)) {
      const line = `${JSON.stringify(checkpointAfter(checkpoint, last.of.rev))}\n`;
      appendFileSync(file, line);
      this.saved.set(runId, { of: checkpoint, whole: last.whole, added: last.added + line.length });
      return;
    }
    const line = `${JSON.stringify(checkpoint)}\n`;
    const tmp = `${file}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, line, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    this.saved.set(runId, { of: checkpoint, whole: line.length, added: 0 });
  }

  load(runId: string): RunCheckpoint | undefined {
    if (!this.dir) return undefined;
    let out: RunCheckpoint | undefined;
    try {
      for (const line of readFileSync(this.file(runId), "utf8").split("\n")) if (line) out = mergeCheckpoint(out, RunCheckpoint.parse(JSON.parse(line))) ?? out;
    } catch {
      // none, or the last line was cut off by the crash
    }
    return out;
  }

  drop(runId: string): void {
    this.saved.delete(runId);
    if (this.dir) rmSync(this.file(runId), { force: true });
  }

  lost(checkpoint: RunCheckpoint): void {
    this.save(checkpoint);
    this.saved.delete(checkpoint.runId);
    if (this.dir) renameSync(this.file(checkpoint.runId), join(this.dir, "lost", `${checkpoint.runId}-${checkpoint.epoch}.jsonl`));
  }

  /** Drop the files of runs that are not `active` any more, what a crash left half written, and old lost ones. */
  sweep(active: ReadonlySet<string>): void {
    if (!this.dir) return;
    for (const name of readdirSync(this.dir)) {
      const [, id, rest] = /^(run_[^.]+)\.(.+)$/.exec(name) ?? [];
      if (id && (rest !== "jsonl" || !active.has(id))) rmSync(join(this.dir, name), { force: true });
      if (id && !active.has(id)) this.saved.delete(id);
    }
    for (const name of readdirSync(join(this.dir, "lost"))) {
      const file = join(this.dir, "lost", name);
      if (Date.now() - statSync(file).mtimeMs > LOST_KEPT_MS) rmSync(file, { force: true });
    }
  }

  /** Remember what runs for this helmd, which outlives one that is killed. */
  saveProcesses(pids: readonly number[]): void {
    const key = [...pids].sort().join();
    if (!this.dir || this.pids === key) return;
    this.pids = key;
    writePrivateJson(join(this.dir, "processes.json"), markProcesses(pids));
  }

  leftProcesses(): ProcessMark[] {
    return this.read<ProcessMark[]>("processes.json") ?? [];
  }

  /** Remember who could let somebody else go on with this pod's runs. */
  saveWitnesses(known: Record<string, KnownWitness>): void {
    const rough = (at: number) => Math.floor(at / WITNESS_TIMES_MS);
    const key = JSON.stringify(Object.entries(known).map(([id, w]) => [id, {
      ...w, okAt: rough(w.okAt), lists: w.lists.map((l, i) => (i < w.lists.length - 1 ? l : { ...l, at: rough(l.at) })),
    }]));
    if (!this.dir || this.witnesses === key) return;
    this.witnesses = key;
    writePrivateJson(join(this.dir, "witnesses.json"), known);
  }

  knownWitnesses(): Record<string, KnownWitness> {
    return this.read<Record<string, KnownWitness>>("witnesses.json") ?? {};
  }

  private read<T>(name: string): T | undefined {
    if (!this.dir) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.dir, name), "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  private file(runId: string): string {
    return join(this.dir!, `${runId}.jsonl`);
  }
}
