import type { HelmCore, MatterAssociationSpec } from "@helm/core";
import { MatterEntityType, type InboundEvent, type Matter, type Thread, type ThreadMessage } from "@helm/protocol";
import { z } from "zod";
import type { CompleteInput, CompleteResult } from "../agents/runtime";
import { errorMessage, type Logger } from "../util/log";

/**
 * Background Memory Writer: turns finished foreground conversations and inbound events into
 * Matters (unified memory), without ever interrupting the user.
 *
 *   1. Deterministic noise filter ($0): empty / trivial chatter ("ok", "thanks", heartbeats) is ignored.
 *   2. Bounded candidate selector: at most 10 existing Matters (thread / project / task associations
 *      first, then search hits, then recency), frozen with their `lockVersion`.
 *   3. Fast planner via `AgentRuntime.complete({ purpose: "memory_writer", model: "fast" })`.
 *   4. `validateMemoryPlan` rejects hallucinated ids / illegal ops; `applyMemoryPlan` writes every
 *      operation in one SQLite transaction after re-checking each frozen `lockVersion`.
 *
 * Invalid plans are dropped (cursor advances); a stale `lockVersion` writes nothing and leaves the
 * cursor so the batch is retried with fresh candidates on the thread's next settle.
 */

export const MEMORY_WRITER_MAX_CANDIDATES = 10;
export const MEMORY_WRITER_SETTLE_MS = 30_000;
/** Maximum wait before flushing an active thread / event queue even if messages keep arriving (5 min). */
export const MEMORY_WRITER_MAX_WAIT_MS = 5 * 60_000;
/** Messages per thread batch (processed oldest-first so none are skipped). */
export const MEMORY_WRITER_MAX_ITEMS = 40;
const ITEM_CHARS = 1500;
const EVIDENCE_CHARS = 6000;

/* --------------------------------- plan --------------------------------- */

const PlanAssociation = z.object({
  entityType: z.string(),
  entityId: z.string(),
  state: z.enum(["confirmed", "tentative"]).default("tentative"),
});

const PlanLink = z.object({
  matterId: z.string(),
  kind: z.enum(["same_matter", "related"]),
  justification: z.string().max(500).default(""),
});

const PlanOperation = z.object({
  action: z.enum(["create", "append"]),
  /** Required for `append`: one of the candidate ids. */
  matterId: z.string().optional(),
  /** Required for `create`; optional retitle on `append`. */
  title: z.string().max(200).optional(),
  /** Required for `create`; optional re-summary on `append`. */
  summary: z.string().max(500).optional(),
  /** 1-based item numbers whose text is this operation's evidence. */
  items: z.array(z.number().int()).min(1).max(MEMORY_WRITER_MAX_ITEMS),
  justification: z.string().max(500).default(""),
  associations: z.array(PlanAssociation).max(8).default([]),
  links: z.array(PlanLink).max(5).default([]),
});

export const MemoryWriterPlanSchema = z.object({
  decision: z.enum(["ignore", "remember"]),
  reason: z.string().max(500).default(""),
  operations: z.array(PlanOperation).max(5).default([]),
});
export type MemoryWriterPlan = z.infer<typeof MemoryWriterPlanSchema>;

/** One piece of source material in a batch (a thread message or an inbound event). */
export interface WriterItem {
  kind: "thread_message" | "event";
  /** Message / event id (evidence `sourceKey`). */
  id: string;
  author: string;
  authorType?: string;
  text: string;
  occurredAt: string;
}

export interface WriterBatch {
  items: WriterItem[];
  thread?: Thread;
  /** Deterministic associations of every Matter this batch touches (thread / project / task / source). */
  sourceFacts: MatterAssociationSpec[];
}

/** Matters the planner may touch, frozen at read time. */
export type FrozenReadSet = Map<string, { lockVersion: number; matter: Matter }>;

/* ------------------------------ noise filter ----------------------------- */

const TRIVIAL =
  /^(?:ok(?:ay)?|k+|kk|sure|yes|yep|yeah|no|nope|nah|thanks?(?: you)?(?: so much)?|thx|ty|tysm|cool|nice|great|awesome|perfect|got it|gotcha|sounds good|lgtm|done|lol+|haha+|hah|lmao|hm+|hmm+|ack|noted|np|no problem|you'?re welcome|welcome|hi|hello|hey|bye|good (?:morning|night)|heartbeat|ping|pong|test)$/i;

/** True for content with nothing worth remembering: empty, emoji / punctuation only, or a pure ack. */
export function isNoise(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  const words = t.replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
  if (!words) return true;
  return TRIVIAL.test(words) || /^\[?heartbeat\]?\b/i.test(t);
}

/** Step 1: drop trivial items; a batch with nothing left is ignored without any model call. */
export function filterNoise(items: WriterItem[]): WriterItem[] {
  return items.filter((i) => !isNoise(i.text));
}

/* ---------------------------- candidate selector -------------------------- */

/** Step 2: at most `limit` candidate Matters: associated with the thread / project / task first, then search hits, then recency. */
export async function selectCandidates(core: HelmCore, batch: WriterBatch, limit = MEMORY_WRITER_MAX_CANDIDATES): Promise<FrozenReadSet> {
  const out: FrozenReadSet = new Map();
  const add = (ms: Matter[]) => {
    for (const m of ms) {
      if (out.size >= limit) return;
      if (!out.has(m.id) && !m.archivedAt) out.set(m.id, { lockVersion: m.lockVersion, matter: m });
    }
  };
  for (const fact of batch.sourceFacts) {
    if (out.size >= limit) break;
    add(core.matters.list({ entityType: fact.entityType, entityId: fact.entityId, limit }).items);
  }
  if (out.size < limit) {
    const query = batch.items.map((i) => i.text).join(" ").slice(0, 400);
    if (query.trim()) add(await core.matters.search({ query, limit, headEvents: 0, tailEvents: 0 }));
  }
  if (out.size < limit) add(core.matters.recent(limit));
  return out;
}

/* -------------------------------- validator ------------------------------- */

export type PlanValidation = { ok: true; plan: MemoryWriterPlan } | { ok: false; errors: string[] };

const KNOWN_ENTITIES: Record<string, (core: HelmCore, id: string) => boolean> = {
  project: (core, id) => !!core.getProject(id),
  thread: (core, id) => !!core.getThread(id),
  task: (core, id) => !!core.tasks.get(id),
  role: (core, id) => !!core.getRole(id),
};

/** Step 4a: reject hallucinated ids and illegal operations. Never mutates anything. */
export function validateMemoryPlan(core: HelmCore, plan: MemoryWriterPlan, readSet: FrozenReadSet, itemCount: number): PlanValidation {
  const errors: string[] = [];
  if (plan.decision === "ignore") {
    if (plan.operations.length) errors.push("decision ignore must not carry operations");
    return errors.length ? { ok: false, errors } : { ok: true, plan };
  }
  if (!plan.operations.length) errors.push("decision remember needs at least one operation");
  const appended = new Set<string>();
  plan.operations.forEach((op, n) => {
    const at = `operations[${n}]`;
    if (op.action === "create") {
      if (op.matterId) errors.push(`${at}: create must not name a matterId`);
      if (!op.title?.trim()) errors.push(`${at}: create needs a title`);
      if (!op.summary?.trim()) errors.push(`${at}: create needs a summary`);
    } else {
      if (!op.matterId) errors.push(`${at}: append needs a matterId`);
      else if (!readSet.has(op.matterId)) errors.push(`${at}: unknown candidate ${op.matterId}`);
      else if (appended.has(op.matterId)) errors.push(`${at}: ${op.matterId} appended twice`);
      if (op.matterId) appended.add(op.matterId);
      if (op.title !== undefined && !op.title.trim()) errors.push(`${at}: empty title`);
    }
    const seen = new Set<number>();
    for (const item of op.items) {
      if (item < 1 || item > itemCount) errors.push(`${at}: item ${item} out of range 1..${itemCount}`);
      if (seen.has(item)) errors.push(`${at}: item ${item} repeated`);
      seen.add(item);
    }
    for (const a of op.associations) {
      if (!MatterEntityType.safeParse(a.entityType).success) errors.push(`${at}: bad entityType ${JSON.stringify(a.entityType)}`);
      else if (!a.entityId.trim()) errors.push(`${at}: empty entityId`);
      else {
        const known = KNOWN_ENTITIES[a.entityType];
        if (known && !known(core, a.entityId)) errors.push(`${at}: unknown ${a.entityType} ${a.entityId}`);
      }
    }
    for (const l of op.links) {
      if (!readSet.has(l.matterId)) errors.push(`${at}: link to unknown candidate ${l.matterId}`);
      else if (l.matterId === op.matterId) errors.push(`${at}: a matter cannot link to itself`);
    }
  });
  return errors.length ? { ok: false, errors } : { ok: true, plan };
}

/* --------------------------------- applier -------------------------------- */

export class StalePlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StalePlanError";
  }
}

const evidenceBody = (items: WriterItem[]): string =>
  items
    .map((i) => `${i.author}${i.authorType ? ` (${i.authorType})` : ""}: ${i.text.length > ITEM_CHARS ? `${i.text.slice(0, ITEM_CHARS - 1)}…` : i.text}`)
    .join("\n\n")
    .slice(0, EVIDENCE_CHARS);

const isOwnerAuthor = (i: Pick<WriterItem, "authorType">): boolean =>
  i.authorType === "owner" || Boolean(i.authorType?.startsWith("owner,"));

const SLACK_USER_ID_RE = /^[UW][A-Z0-9]{6,}$/;
const SLACK_MENTION_RE = /<@([UW][A-Z0-9]{6,})(?:\|[^>]*)?>/g;

/** Step 4b: apply a validated plan atomically (one transaction, one `memoryRev` bump). Every append
 * re-checks the candidate's frozen `lockVersion`; any mismatch rolls everything back (`StalePlanError`).
 */
export function applyMemoryPlan(core: HelmCore, plan: MemoryWriterPlan, readSet: FrozenReadSet, batch: WriterBatch): { created: string[]; appended: string[] } {
  const created: string[] = [];
  const appended: string[] = [];
  if (plan.decision !== "remember") return { created, appended };
  try {
    core.matters.batch(() => {
      for (const op of plan.operations) {
        const items = op.items.map((n) => batch.items[n - 1] as WriterItem);
        const kind = items[0]?.kind ?? "thread_message";
        const occurredAt = items.reduce((max, i) => (i.occurredAt > max ? i.occurredAt : max), items[0]?.occurredAt ?? "");
        const evidence = {
          sourceKind: kind,
          sourceKey: items.map((i) => i.id).join(","),
          body: evidenceBody(items),
          occurredAt: occurredAt || undefined,
          justification: op.justification,
          metadata: { ids: items.map((i) => i.id), ...(batch.thread ? { threadId: batch.thread.id } : {}) },
        };
        // Never let an LLM mis-tag `person:owner` on a memory built solely from non-owner events.
        const hasOwnerSource = items.some(isOwnerAuthor);
        const associations: MatterAssociationSpec[] = [
          ...batch.sourceFacts.map((a) => ({ ...a, state: "confirmed" as const, origin: "source_fact" as const })),
          ...op.associations
            .filter((a) => !(a.entityType === "person" && a.entityId.trim().toLowerCase() === "owner" && !hasOwnerSource && items.every((i) => i.kind === "event")))
            .map((a) => ({ entityType: a.entityType, entityId: a.entityId.trim(), state: a.state, origin: "model_inference" as const })),
        ];
        let id: string;
        if (op.action === "create") {
          id = core.matters.create({ title: op.title ?? "", summary: op.summary, evidence, associations }).id;
          created.push(id);
        } else {
          const frozen = readSet.get(op.matterId as string);
          const current = core.matters.getMatter(op.matterId as string);
          if (!frozen || !current || current.lockVersion !== frozen.lockVersion || current.archivedAt) {
            throw new StalePlanError(`matter ${op.matterId} changed since it was read (lockVersion ${frozen?.lockVersion} → ${current?.lockVersion ?? "gone"})`);
          }
          id = core.matters.append({
            matterId: current.id,
            expectedLockVersion: frozen.lockVersion,
            evidence,
            ...(op.title?.trim() ? { title: op.title } : {}),
            ...(op.summary?.trim() ? { summary: op.summary } : {}),
            associations,
          }).id;
          appended.push(id);
        }
        for (const l of op.links) core.matters.link({ fromMatterId: id, toMatterId: l.matterId, kind: l.kind, justification: l.justification });
      }
    });
  } catch (e) {
    if ((e as { code?: string }).code === "conflict") throw new StalePlanError(errorMessage(e));
    throw e;
  }
  return { created, appended };
}

/* --------------------------------- prompt --------------------------------- */

export const MEMORY_WRITER_SYSTEM = [
  "You are Helm's background memory writer. You read a short batch of conversation messages or inbound events and decide whether anything in it is worth remembering long-term, then file it into Matters.",
  "A Matter is one remembered thing: a decision, a preference, a person or relationship, a commitment / deadline, an ongoing situation or project fact. Each has a concise title (<= 80 chars) and a one-line summary (<= 200 chars) that will be shown to every agent.",
  "Remember only durable, reusable information: explicit preferences and rules, decisions and their reasons, facts about people / customers / systems, commitments with dates, recurring problems. Ignore small talk, acknowledgements, transient single-day status or one-off meeting absences, tool chatter, and anything already fully captured by a candidate.",
  "Attribution: ONLY items labeled (owner) or (owner, …) are written by the owner. Items labeled (team_member) or (teammate, NOT owner, …) are written by someone else — NEVER attribute their words, actions, or first-person pronouns ('I', 'my', 'I'm', 'we') to the owner or tag them with person:owner. Attribute them to that item's author (or 'a teammate' / their ID if unresolved).",
  "Prefer `append` to an existing candidate Matter when the batch is about the same thing (update its title / summary only if the new evidence changes them); `create` only for genuinely new Matters. Never invent matter ids: use only candidate ids given to you.",
  "Associations: add `project`, `task`, `thread`, `role` associations only with ids given to you; use `person`, `customer`, `system`, `topic` etc. with a short lowercase id (e.g. person:alice-chen). Use state `confirmed` only when the batch states the link explicitly, else `tentative`.",
  "Links: `same_matter` when a candidate is clearly a duplicate of the Matter you write, `related` for a meaningful connection.",
  "Reply with JSON only: {\"decision\":\"ignore\"|\"remember\",\"reason\":string,\"operations\":[{\"action\":\"create\"|\"append\",\"matterId\"?:string,\"title\"?:string,\"summary\"?:string,\"items\":[item numbers],\"justification\":string,\"associations\":[{\"entityType\":string,\"entityId\":string,\"state\":\"confirmed\"|\"tentative\"}],\"links\":[{\"matterId\":string,\"kind\":\"same_matter\"|\"related\",\"justification\":string}]}]}. With decision ignore, operations must be empty.",
].join("\n");

export function memoryWriterPrompt(batch: WriterBatch, readSet: FrozenReadSet): string {
  const ctx: string[] = [];
  if (batch.thread) ctx.push(`Thread: ${batch.thread.id}${batch.thread.title ? ` "${batch.thread.title}"` : ""}`);
  for (const f of batch.sourceFacts) if (f.entityType !== "thread") ctx.push(`${f.entityType}: ${f.entityId}`);
  const candidates = [...readSet.values()].map(({ matter: m }) => {
    const assoc = m.associations.map((a) => `${a.entityType}:${a.entityId}${a.state === "tentative" ? "?" : ""}`).join(", ");
    return `- ${m.id}: ${m.title} — ${m.summary}${assoc ? ` [${assoc}]` : ""}`;
  });
  const items = batch.items.map((i, n) => `[${n + 1}] ${i.occurredAt} ${i.author}${i.authorType ? ` (${i.authorType})` : ""}: ${i.text.length > ITEM_CHARS ? `${i.text.slice(0, ITEM_CHARS - 1)}…` : i.text}`);
  return [
    "## Context",
    ...(ctx.length ? ctx : ["(none)"]),
    "",
    `## Candidate Matters (the only ids you may append to or link)`,
    ...(candidates.length ? candidates : ["(none)"]),
    "",
    "## Batch",
    ...items,
  ].join("\n");
}

/* --------------------------------- writer --------------------------------- */

export interface MemoryWriterOptions {
  core: HelmCore;
  /** `AgentRuntime.complete`: the only way the writer talks to a model. */
  complete: <T>(input: CompleteInput<T>) => Promise<CompleteResult<T>>;
  logger: Logger;
  /** Best-effort Slack user ID → display name lookup so inbound Slack events attribute real names. */
  resolveSlackUsers?: (ids: readonly string[], teamId?: string) => Promise<Map<string, string>>;
  /** Per-thread debounce after the last finished run / event (default 30s). */
  settleMs?: number;
  /** Maximum wait before flushing an active chat / queue even while messages keep arriving (default 5m). */
  maxWaitMs?: number;
}

export type WriterOutcome =
  | { status: "empty" | "noise" | "ignored" | "invalid" | "stale" | "unavailable" | "failed"; detail?: string }
  | { status: "applied"; created: string[]; appended: string[] };

const EVENTS_KEY = "\u0000events";

export class MemoryWriter {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly maxWaitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Map<string, Promise<WriterOutcome>>();
  private readonly pendingEvents = new Map<string, InboundEvent>();
  private readonly abort = new AbortController();
  private readonly settleMs: number;
  private readonly maxWaitMs: number;
  private unsubscribe?: () => void;
  private stopped = false;

  constructor(private readonly opts: MemoryWriterOptions) {
    this.settleMs = opts.settleMs ?? MEMORY_WRITER_SETTLE_MS;
    this.maxWaitMs = opts.maxWaitMs ?? MEMORY_WRITER_MAX_WAIT_MS;
  }

  /** Listen for finished local foreground runs, owner messages (max-wait throttle), and locally ingested events. */
  start(): void {
    this.unsubscribe = this.opts.core.subscribe((e, remote) => {
      if (remote || this.stopped) return;
      if (e.type === "run.finished" && (e.run.status === "completed" || e.run.status === "cancelled")) {
        const thread = this.opts.core.getThread(e.run.threadId);
        if (thread && thread.kind !== "system_internal") this.schedule(thread.id);
      } else if (e.type === "message.created" && e.message.authorType === "owner") {
        const thread = this.opts.core.getThread(e.message.threadId);
        if (thread && thread.kind !== "system_internal") this.ensureMaxWait(thread.id);
      } else if (e.type === "event.received" && e.event.status !== "filtered" && e.event.source !== "internal") {
        this.pendingEvents.set(e.event.id, e.event);
        this.schedule(EVENTS_KEY);
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    for (const t of this.timers.values()) clearTimeout(t);
    for (const t of this.maxWaitTimers.values()) clearTimeout(t);
    this.timers.clear();
    this.maxWaitTimers.clear();
    this.abort.abort(new Error("memory writer stopped"));
  }

  private clearTimers(key: string): void {
    const t = this.timers.get(key);
    if (t) (clearTimeout(t), this.timers.delete(key));
    const mw = this.maxWaitTimers.get(key);
    if (mw) (clearTimeout(mw), this.maxWaitTimers.delete(key));
  }

  /** Start the max-wait throttle timer if not already running (never resets an active window). */
  private ensureMaxWait(key: string): void {
    if (this.stopped || this.maxWaitMs <= 0 || this.maxWaitTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.clearTimers(key);
      void this.run(key);
    }, this.maxWaitMs);
    (timer as { unref?: () => void }).unref?.();
    this.maxWaitTimers.set(key, timer);
  }

  /** (Re)start the trailing settle timer for a thread (or the event queue) and ensure the max-wait throttle is armed. */
  schedule(key: string): void {
    if (this.stopped) return;
    const prev = this.timers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.clearTimers(key);
      void this.run(key);
    }, this.settleMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(key, timer);
    this.ensureMaxWait(key);
  }

  /** Keys with a pending settle or max-wait timer (tests / diagnostics). */
  pending(): string[] {
    const keys = new Set<string>([...this.timers.keys(), ...this.maxWaitTimers.keys()]);
    return [...keys].map((k) => (k === EVENTS_KEY ? "events" : k));
  }

  /** Process a thread now (skipping its settle / max-wait timers). */
  flushThread(threadId: string): Promise<WriterOutcome> {
    this.clearTimers(threadId);
    return this.run(threadId);
  }

  /** Process queued inbound events now. */
  flushEvents(): Promise<WriterOutcome> {
    this.clearTimers(EVENTS_KEY);
    return this.run(EVENTS_KEY);
  }

  private run(key: string): Promise<WriterOutcome> {
    const running = this.inflight.get(key);
    if (running) {
      // A pass is already running: process again once it finishes (new messages may have arrived).
      return running.then(() => this.run(key));
    }
    const p = (key === EVENTS_KEY ? this.processEvents() : this.processThread(key))
      .catch((e): WriterOutcome => {
        this.opts.logger.warn("memory writer pass failed", { area: "memory_writer", key, error: errorMessage(e) });
        return { status: "failed", detail: errorMessage(e) };
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /* ------------------------------- cursors ------------------------------- */

  cursor(threadId: string): { lastMessageId: string; lastProcessedAt: string } | undefined {
    const r = this.opts.core.db.get<{ last_message_id: string; last_processed_at: string }>(
      "SELECT last_message_id, last_processed_at FROM memory_writer_cursors WHERE thread_id = ?",
      threadId,
    );
    return r ? { lastMessageId: r.last_message_id, lastProcessedAt: r.last_processed_at } : undefined;
  }

  private advance(threadId: string, lastMessageId: string): void {
    this.opts.core.db.run(
      `INSERT INTO memory_writer_cursors (thread_id, last_message_id, last_processed_at) VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET last_message_id = excluded.last_message_id, last_processed_at = excluded.last_processed_at`,
      threadId,
      lastMessageId,
      this.opts.core.clock().toISOString(),
    );
  }

  /* ------------------------------- passes -------------------------------- */

  private async processThread(threadId: string): Promise<WriterOutcome> {
    const { core } = this.opts;
    const thread = core.getThread(threadId);
    if (!thread || thread.kind === "system_internal") return { status: "empty" };
    const transcript = core.threads.transcript(threadId);
    const cursor = this.cursor(threadId);
    let fresh: ThreadMessage[] = transcript;
    if (cursor) {
      const at = transcript.findIndex((m) => m.id === cursor.lastMessageId);
      fresh = at >= 0 ? transcript.slice(at + 1) : transcript.filter((m) => m.id > cursor.lastMessageId);
    }
    const chunk = fresh.slice(0, MEMORY_WRITER_MAX_ITEMS);
    const last = chunk[chunk.length - 1];
    if (!last) return { status: "empty" };
    const items: WriterItem[] = chunk.map((m) => ({
      kind: "thread_message",
      id: m.id,
      author: m.authorName || m.authorId,
      authorType: m.authorType,
      text: m.content,
      occurredAt: m.createdAt,
    }));
    const sourceFacts: MatterAssociationSpec[] = [{ entityType: "thread", entityId: thread.id }];
    const projectId = thread.handoff?.projectId ?? (thread.taskId ? core.tasks.get(thread.taskId)?.projectId : undefined);
    if (projectId) sourceFacts.push({ entityType: "project", entityId: projectId });
    if (thread.taskId) sourceFacts.push({ entityType: "task", entityId: thread.taskId });
    const outcome = await this.plan({ items, thread, sourceFacts }, `thread ${threadId}`);
    // Retry stale / unavailable batches on the next settle; everything else advances past this chunk.
    if (outcome.status !== "stale" && outcome.status !== "unavailable" && outcome.status !== "failed") {
      this.advance(threadId, last.id);
      if (fresh.length > MEMORY_WRITER_MAX_ITEMS) this.schedule(threadId);
    }
    return outcome;
  }

  private async resolveSlackEventNames(events: readonly InboundEvent[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!this.opts.resolveSlackUsers) return out;
    const byTeam = new Map<string, Set<string>>();
    for (const e of events) {
      if (e.source !== "slack") continue;
      const team = typeof e.payload?.team === "string" && e.payload.team.trim() ? e.payload.team.trim() : "";
      const bucket = byTeam.get(team) ?? new Set<string>();
      if (e.actorId && SLACK_USER_ID_RE.test(e.actorId) && (!e.actorName || e.actorName === e.actorId || SLACK_USER_ID_RE.test(e.actorName))) {
        bucket.add(e.actorId);
      }
      for (const m of e.summary.matchAll(SLACK_MENTION_RE)) if (m[1]) bucket.add(m[1]);
      if (bucket.size) byTeam.set(team, bucket);
    }
    for (const [team, ids] of byTeam) {
      try {
        const resolved = await this.opts.resolveSlackUsers([...ids], team || undefined);
        for (const [id, name] of resolved) out.set(id, name);
      } catch {
        // Best-effort only: fall back to raw IDs with explicit non-owner attribution.
      }
    }
    return out;
  }

  private async processEvents(): Promise<WriterOutcome> {
    const { core } = this.opts;
    const events = [...this.pendingEvents.values()].filter((e) => !core.matters.hasEvidence("event", e.id)).slice(-MEMORY_WRITER_MAX_ITEMS);
    this.pendingEvents.clear();
    if (!events.length) return { status: "empty" };
    const slackNames = await this.resolveSlackEventNames(events);
    const items: WriterItem[] = events.map((e) => {
      const resolvedAuthor = e.source === "slack" && e.actorId ? slackNames.get(e.actorId) : undefined;
      const author = resolvedAuthor || e.actorName || e.actorId || e.source;
      const text = e.source === "slack" && slackNames.size
        ? e.summary.replace(SLACK_MENTION_RE, (full, id: string) => {
            const name = slackNames.get(id);
            return name ? `@${name}` : full;
          })
        : e.summary;
      const roleTag = e.isOwner ? "owner" : "teammate, NOT owner";
      const where = `${e.source}${e.channelOrRepo ? ` ${e.channelOrRepo}` : ""}`;
      return {
        kind: "event",
        id: e.id,
        author,
        authorType: `${roleTag}, ${where}`,
        text,
        occurredAt: e.receivedAt,
      };
    });
    const outcome = await this.plan({ items, sourceFacts: [] }, "events");
    if (outcome.status === "stale" || outcome.status === "unavailable") for (const e of events) this.pendingEvents.set(e.id, e);
    return outcome;
  }

  private async plan(batch: WriterBatch, label: string): Promise<WriterOutcome> {
    const { core, logger } = this.opts;
    const meaningful = filterNoise(batch.items);
    if (!meaningful.length) {
      logger.debug("memory writer: batch is noise", { area: "memory_writer", label, items: batch.items.length });
      return { status: "noise" };
    }
    const filtered: WriterBatch = { ...batch, items: meaningful };
    const readSet = await selectCandidates(core, filtered);
    let plan: MemoryWriterPlan;
    try {
      const res = await this.opts.complete({
        purpose: "memory_writer",
        system: MEMORY_WRITER_SYSTEM,
        user: memoryWriterPrompt(filtered, readSet),
        schema: MemoryWriterPlanSchema,
        model: "fast",
        signal: this.abort.signal,
      });
      plan = res.json as MemoryWriterPlan;
    } catch (e) {
      const reason = (e as { reason?: string }).reason;
      if (reason === "unavailable") {
        logger.debug("memory writer: no internal model available", { area: "memory_writer", label });
        return { status: "unavailable" };
      }
      if (reason === "malformed" || reason === "tool_use") {
        logger.info("memory writer: invalid planner output; nothing written", { area: "memory_writer", label, error: errorMessage(e).slice(0, 300) });
        return { status: "invalid", detail: errorMessage(e) };
      }
      logger.info("memory writer: planner failed; nothing written", { area: "memory_writer", label, reason, error: errorMessage(e).slice(0, 300) });
      return { status: "failed", detail: errorMessage(e) };
    }
    const checked = validateMemoryPlan(core, plan, readSet, filtered.items.length);
    if (!checked.ok) {
      logger.info("memory writer: plan rejected; nothing written", { area: "memory_writer", label, errors: checked.errors.slice(0, 10) });
      return { status: "invalid", detail: checked.errors.join("; ") };
    }
    if (plan.decision === "ignore") return { status: "ignored", detail: plan.reason };
    try {
      const applied = applyMemoryPlan(core, plan, readSet, filtered);
      logger.info("memory writer: applied", { area: "memory_writer", label, created: applied.created.length, appended: applied.appended.length });
      return { status: "applied", ...applied };
    } catch (e) {
      if (e instanceof StalePlanError) {
        logger.info("memory writer: stale candidate; nothing written", { area: "memory_writer", label, error: e.message });
        return { status: "stale", detail: e.message };
      }
      logger.info("memory writer: apply failed; nothing written", { area: "memory_writer", label, error: errorMessage(e) });
      return { status: "invalid", detail: errorMessage(e) };
    }
  }
}
