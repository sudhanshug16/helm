import { getLocalMeta, setLocalMeta, touchesOldMemory, type HelmCore, type OldEpisode } from "@helm/core";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, type Logger } from "../util/log";

export const EPISODES_FILE = "old-memory-episodes.md";
/** Wait this long after the last synced row, so a sync that is still running is not copied halfway. */
const SETTLE_MS = 5_000;
const WRITTEN_META = "old_memory_episodes_written";

const INTRO = `# Episodes from Helm's old memory

Helm remembers in Memory now and no longer shows these notes and documents. They are all here, by date. Times are UTC.
Helm never rewrites this file. Episodes that still arrive from an older Helm on another computer are added at the end.
`;

/**
 * Keeps what an older Helm on this or another computer stored in its old memory: facts and blocks go to Matters
 * (`HelmCore.carryOverMemory`), episodes to a Markdown file in the data folder. At each start and after each sync that brought any.
 */
export class OldMemoryKeeper {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly unsubscribe: () => void;
  private episodeProblem?: string;

  constructor(private readonly opts: { core: HelmCore; dataDir?: string; logger: Logger; settleMs?: number }) {
    this.keepEpisodes();
    this.report();
    this.unsubscribe = opts.core.oplog.subscribe((op, origin) => {
      if (origin !== "remote" || !(touchesOldMemory(op) || op.payload.table === "memory_episodes")) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.run(), opts.settleMs ?? SETTLE_MS);
      this.timer.unref?.();
    });
  }

  /** What could not be kept, in the words of the error. */
  get problems(): string[] {
    return [this.opts.core.memoryProblem, this.episodeProblem].filter((x) => x !== undefined);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.unsubscribe();
  }

  private run(): void {
    this.opts.core.carryOverMemory();
    this.keepEpisodes();
    this.report();
  }

  private report(): void {
    for (const error of this.problems) this.opts.logger.error("old memory could not be copied; it stays as it was and the next start tries again", { error });
  }

  private keepEpisodes(): void {
    const { core, dataDir } = this.opts;
    if (!dataDir) return;
    try {
      const mark = core.oldMemory.episodeMark();
      const file = join(dataDir, EPISODES_FILE);
      if (!mark || (existsSync(file) && getLocalMeta(core, WRITTEN_META) === mark)) return;
      addEpisodes(core, file);
      setLocalMeta(core, WRITTEN_META, mark);
      this.episodeProblem = undefined;
    } catch (e) {
      this.episodeProblem = `${EPISODES_FILE}: ${errorMessage(e)}`;
    }
  }
}

const marker = (id: string): string => `<!-- episode ${encodeURIComponent(id)} -->`;

/** Add the episodes that are not in the file yet. The file changes completely or not at all. */
function addEpisodes(core: HelmCore, file: string): void {
  const existing = existsSync(file);
  const written = existing ? episodesIn(file) : new Set<string>();
  const temporary = `${file}.tmp`;
  rmSync(temporary, { force: true });
  let added = 0;
  try {
    if (existing) copyFileSync(file, temporary);
    const fd = openSync(temporary, existing ? "a" : "wx", 0o600);
    try {
      chmodSync(temporary, 0o600);
      const write = (text: string) => {
        const bytes = Buffer.from(text, "utf8");
        for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at);
      };
      if (!existing) write(INTRO);
      let day: string | undefined;
      core.oldMemory.eachEpisode((episode) => {
        if (written.has(marker(episode.id))) return;
        const [date, time] = when(episode.occurred_at);
        if (date !== day) write(`\n## ${(day = date)}\n`);
        write(section(episode, time));
        added++;
      });
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (added) renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function when(occurredAt: string): [date: string, time: string] {
  const at = Date.parse(occurredAt);
  if (Number.isNaN(at)) return ["Unknown date", oneLine(occurredAt)];
  const [date, time] = new Date(at).toISOString().split("T") as [string, string];
  return [date, time.slice(0, 5)];
}

function section(e: OldEpisode, time: string): string {
  const place = (label: string, name: string | null, id: string | null) => (id ? [`- ${label}: ${oneLine(`${name ?? ""} (${id})`)}`] : []);
  return [
    "",
    marker(e.id),
    `### ${[time, oneLine(e.kind), oneLine(e.actor)].filter(Boolean).join(" · ")}`,
    "",
    ...place("Project", e.project, e.project_id),
    ...place("Task", e.task, e.task_id),
    ...place("Chat", e.thread, e.thread_id),
    `- Stored: ${oneLine(e.created_at)}`,
    ...(e.metadata_json && e.metadata_json !== "{}" ? [`- Details: ${oneLine(e.metadata_json)}`] : []),
    "",
    // Quoted, so headings and comments in it are never taken for ours.
    ...e.content.split(/\r\n|\r|\n/).map((line) => (line ? `> ${line}` : ">")),
    "",
  ].join("\n");
}

/** The markers in the file, read piece by piece: it can be larger than a string may be. */
function episodesIn(file: string): Set<string> {
  const found = new Set<string>();
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1 << 20);
    let rest = "";
    const collect = (text: string) => {
      for (const m of text.matchAll(/^(<!-- episode \S+ -->)\r?$/gm)) found.add(m[1]!);
    };
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      const text = rest + buffer.toString("latin1", 0, n);
      const end = text.lastIndexOf("\n") + 1;
      collect(text.slice(0, end));
      // Only the start of a line matters, and a marker is short.
      rest = text.slice(end).slice(0, 1000);
    }
    collect(rest);
  } finally {
    closeSync(fd);
  }
  return found;
}
