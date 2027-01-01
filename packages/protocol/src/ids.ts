import { z } from "zod";

/**
 * Prefixed, lexicographically sortable IDs: `<prefix>_<ULID>`.
 *
 * ULIDs are 26 Crockford base32 chars (48-bit ms timestamp + 80 bits of
 * randomness), so IDs sort by creation time and are safe to generate on any
 * pod without coordination.
 */

export const ID_PREFIXES = {
  task: "task",
  thread: "thr",
  message: "msg",
  agent: "agt",
  run: "run",
  event: "evt",
  memory: "mem",
  block: "blk",
  pod: "pod",
  browserAction: "brw",
  op: "op",
  breadcrumb: "crumb",
  connector: "conn",
  rule: "rule",
  command: "cmd",
  project: "prj",
  matter: "mtr",
  matterEvent: "mev",
  matterEdge: "medg",
  skill: "skl",
  habit: "hab",
  threadLink: "lnk",
  hubWebhook: "whs",
  trigger: "trg",
  chatUi: "ui",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdKind];
export type PrefixedId<P extends IdPrefix = IdPrefix> = `${P}_${string}`;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;

let lastTime = -1;
let lastRandom: number[] = [];

function randomChars(n: number): number[] {
  // React Native has no `crypto`. Ids must be unique, not secret.
  if (!globalThis.crypto?.getRandomValues) return Array.from({ length: n }, () => Math.floor(Math.random() * 32));
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b & 31);
}

/** When an id was made, in ms. */
export const idTime = (id: string): number =>
  [...id.slice(id.lastIndexOf("_") + 1).slice(0, 10)].reduce((ms, char) => ms * 32 + CROCKFORD.indexOf(char), 0);

/**
 * Monotonic ULID: strictly increasing across calls in this process. If `now`
 * is the same as or earlier than the previous call (same ms or clock skew),
 * the previous timestamp is reused and its randomness incremented.
 */
export function ulid(now: number = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError(`invalid ULID time: ${now}`);
  let random: number[];
  if (now <= lastTime && lastRandom.length === 16) {
    // Same (or skewed-back) ms: increment previous randomness to stay monotonic.
    random = [...lastRandom];
    let i = 15;
    while (i >= 0 && random[i] === 31) random[i--] = 0;
    if (i < 0) throw new Error("ULID randomness overflow within one millisecond");
    random[i] = (random[i] ?? 0) + 1;
    now = lastTime;
  } else {
    random = randomChars(16);
  }
  lastTime = now;
  lastRandom = random;

  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time + random.map((c) => CROCKFORD[c]).join("");
}

/** Decode the millisecond timestamp embedded in a ULID or prefixed ID. */
export function ulidTime(idOrUlid: string): number {
  const u = idOrUlid.slice(idOrUlid.lastIndexOf("_") + 1);
  if (!ULID_REGEX.test(u)) throw new Error(`not a ULID: ${idOrUlid}`);
  let t = 0;
  for (const ch of u.slice(0, 10)) t = t * 32 + CROCKFORD.indexOf(ch);
  return t;
}

export function newId<K extends IdKind>(kind: K, now?: number): PrefixedId<(typeof ID_PREFIXES)[K]> {
  return `${ID_PREFIXES[kind]}_${ulid(now)}` as PrefixedId<(typeof ID_PREFIXES)[K]>;
}

/**
 * Deterministic prefixed id for `key` (same key → same id on every pod), e.g. for migrated rows
 * committed as seed ops so independently migrating pods converge. Sorts by `timeMs` when given.
 */
export function deterministicId<K extends IdKind>(kind: K, key: string, timeMs = 0): PrefixedId<(typeof ID_PREFIXES)[K]> {
  // FNV-1a-based 80-bit pseudo-random tail from the key (4 rounds of 32 bits, 16 Crockford chars).
  const chars: string[] = [];
  for (let round = 0; chars.length < 16; round++) {
    let h = 0x811c9dc5 ^ round;
    const text = `${round}:${key}`;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h >>>= 0;
    for (let j = 0; j < 6 && chars.length < 16; j++) {
      chars.push(CROCKFORD[h & 31] as string);
      h >>>= 5;
    }
  }
  let time = "";
  let t = Math.max(0, Math.floor(timeMs));
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return `${ID_PREFIXES[kind]}_${time}${chars.join("")}` as PrefixedId<(typeof ID_PREFIXES)[K]>;
}

export function idSchema<P extends IdPrefix>(prefix: P) {
  return z.templateLiteral([z.literal(`${prefix}_`), z.string().regex(ULID_REGEX)]);
}

export function isIdOf<K extends IdKind>(kind: K, value: unknown): value is PrefixedId<(typeof ID_PREFIXES)[K]> {
  return typeof value === "string" && idSchema(ID_PREFIXES[kind]).safeParse(value).success;
}

export const TaskId = idSchema("task");
export const ThreadId = idSchema("thr");
export const MessageId = idSchema("msg");
export const AgentId = idSchema("agt");
export const RunId = idSchema("run");
export const EventId = idSchema("evt");
export const PodId = idSchema("pod");
export const BrowserActionId = idSchema("brw");
export const OpId = idSchema("op");
export const BreadcrumbId = idSchema("crumb");
export const ConnectorId = idSchema("conn");
export const RuleId = idSchema("rule");
export const CommandId = idSchema("cmd");
export const ProjectId = idSchema("prj");
export const MatterId = idSchema("mtr");
export const MatterEventId = idSchema("mev");
export const MatterEdgeId = idSchema("medg");
export const ThreadLinkId = idSchema("lnk");
export const HubWebhookId = idSchema("whs");
export const TriggerId = idSchema("trg");
export const ChatUiId = idSchema("ui");

export type TaskId = z.infer<typeof TaskId>;
export type ThreadId = z.infer<typeof ThreadId>;
export type MessageId = z.infer<typeof MessageId>;
export type AgentId = z.infer<typeof AgentId>;
export type RunId = z.infer<typeof RunId>;
export type EventId = z.infer<typeof EventId>;
export type PodId = z.infer<typeof PodId>;
export type BrowserActionId = z.infer<typeof BrowserActionId>;
export type OpId = z.infer<typeof OpId>;
export type BreadcrumbId = z.infer<typeof BreadcrumbId>;
export type ConnectorId = z.infer<typeof ConnectorId>;
export type RuleId = z.infer<typeof RuleId>;
export type CommandId = z.infer<typeof CommandId>;
export type ProjectId = z.infer<typeof ProjectId>;
export type MatterId = z.infer<typeof MatterId>;
export type MatterEventId = z.infer<typeof MatterEventId>;
export type MatterEdgeId = z.infer<typeof MatterEdgeId>;
export type ThreadLinkId = z.infer<typeof ThreadLinkId>;
export type HubWebhookId = z.infer<typeof HubWebhookId>;
export type TriggerId = z.infer<typeof TriggerId>;
export type ChatUiId = z.infer<typeof ChatUiId>;

/** Holds a turn that no computer has yet, at epoch 1. Never a computer: not in lists, not online, never the target of a move. */
export const NOBODY = "pod_00000000000000000000000000" as PodId;

/** The trigger for Slack that every Helm starts with. Not `…01`: the chat with that tail is Helm's main chat, not this trigger's own. */
export const SLACK_TRIGGER_ID = "trg_00000000000000000000000011" as TriggerId;
/** For channels where only messages that name @helm wake it. Made once, from the routing rules of earlier versions. */
export const SLACK_MENTIONS_TRIGGER_ID = "trg_00000000000000000000000012" as TriggerId;

/* ------------------------------------------------------------------------ */
/* Human-readable task keys: T-1, T-2, ...                                  */
/* ------------------------------------------------------------------------ */

export const TASK_KEY_REGEX = /^T-[1-9]\d*$/;
export const TaskKey = z.templateLiteral([z.literal("T-"), z.string().regex(/^[1-9]\d*$/)]);
export type TaskKey = z.infer<typeof TaskKey>;

export function formatTaskKey(seq: number): TaskKey {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new RangeError(`task key sequence must be >= 1, got ${seq}`);
  return `T-${seq}`;
}

export function parseTaskKey(key: string): number {
  if (!TASK_KEY_REGEX.test(key)) throw new Error(`invalid task key: ${key}`);
  return Number(key.slice(2));
}
