/**
 * Token-efficient Slack helpers (inspired by stablyai/agent-slack): JSON
 * compaction, target / canvas parsing, compact message shapes, outbound
 * Markdown → mrkdwn, and canvas HTML → Markdown. Pure, no I/O.
 */

type Raw = Record<string, unknown>;

const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Recursively drop `null`, `undefined`, `""`, `[]` and `{}`. */
export function compactJson<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (v === null || v === undefined || v === "") return undefined;
    if (Array.isArray(v)) {
      const items = v.map(walk).filter((item) => item !== undefined);
      return items.length ? items : undefined;
    }
    if (isRecord(v)) {
      const out: Raw = {};
      for (const [key, item] of Object.entries(v)) {
        const next = walk(item);
        if (next !== undefined) out[key] = next;
      }
      return Object.keys(out).length ? out : undefined;
    }
    return v;
  };
  return (walk(value) ?? (Array.isArray(value) ? [] : isRecord(value) ? {} : value)) as T;
}

/* ------------------------------ targets ------------------------------ */

export type SlackTarget =
  | { kind: "message"; channel: string; ts: string; threadTs?: string; domain?: string; teamId?: string }
  | { kind: "channel"; channel: string; threadTs?: string; domain?: string; teamId?: string }
  | { kind: "channel_name"; name: string }
  | { kind: "user"; userId: string }
  | { kind: "user_handle"; handle: string };

const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;
const USER_ID = /^[UW][A-Z0-9]{6,}$/;
const TS = /^\d{9,11}\.\d{1,7}$/;

/** `p1700000000123456` → `1700000000.123456`. */
export function permalinkTs(segment: string): string | undefined {
  const m = /^p(\d{10})(\d{6})$/.exec(segment);
  return m ? `${m[1]}.${m[2]}` : undefined;
}

const domainOf = (host: string) => {
  const m = /^([a-z0-9-]+)(?:\.enterprise)?\.slack\.com$/i.exec(host);
  return m && m[1] !== "app" ? m[1]!.toLowerCase() : undefined;
};

/**
 * Parse a Slack target: message / thread / channel URLs (`<domain>.slack.com/archives/C…/p…?thread_ts=…&cid=…`,
 * `app.slack.com/client/T…/C…[/thread/C…-ts]`), raw channel ids (C/G/D…), `#channel`, `<#C…|name>`,
 * user ids (U/W…), `<@U…>`, `@handle`, or an email address.
 */
export function parseSlackTarget(target: string): SlackTarget {
  const input = target.trim();
  if (!input) throw new Error("Slack target is empty");
  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new Error(`Invalid Slack URL: ${input}`);
    }
    if (!/(^|\.)slack\.com$/i.test(url.hostname)) throw new Error(`Not a Slack URL: ${url.hostname}`);
    const domain = domainOf(url.hostname);
    const parts = url.pathname.split("/").filter(Boolean);
    const cid = url.searchParams.get("cid") ?? undefined;
    const threadTsParam = url.searchParams.get("thread_ts") ?? undefined;
    const threadTs = threadTsParam && TS.test(threadTsParam) ? threadTsParam : undefined;
    if (parts[0] === "archives" && parts[1]) {
      const channel = cid && CHANNEL_ID.test(cid) ? cid : parts[1];
      const ts = parts[2] ? permalinkTs(parts[2]) : undefined;
      if (ts) return { kind: "message", channel, ts, ...(threadTs ? { threadTs } : {}), ...(domain ? { domain } : {}) };
      return { kind: "channel", channel, ...(threadTs ? { threadTs } : {}), ...(domain ? { domain } : {}) };
    }
    if (parts[0] === "client" && parts[1] && parts[2]) {
      const teamId = parts[1];
      const channel = parts[2];
      // app.slack.com/client/T…/C…/thread/C…-1700000000.000100
      if (parts[3] === "thread" && parts[4]) {
        const m = /^([CGD][A-Z0-9]+)-(\d+\.\d+)$/.exec(parts[4]);
        if (m) return { kind: "message", channel: m[1]!, ts: m[2]!, threadTs: m[2]!, teamId };
      }
      const ts = parts[3] ? permalinkTs(parts[3]) : undefined;
      if (ts) return { kind: "message", channel, ts, ...(threadTs ? { threadTs } : {}), teamId };
      if (!CHANNEL_ID.test(channel) && !USER_ID.test(channel)) throw new Error(`No conversation in Slack URL: ${input}`);
      return USER_ID.test(channel) ? { kind: "user", userId: channel } : { kind: "channel", channel, teamId };
    }
    throw new Error(`Unsupported Slack URL (expected /archives/… or /client/…): ${input}`);
  }
  let m = /^<#([CGD][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(input);
  if (m) return { kind: "channel", channel: m[1]! };
  m = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(input);
  if (m) return { kind: "user", userId: m[1]! };
  if (CHANNEL_ID.test(input)) return { kind: "channel", channel: input };
  if (USER_ID.test(input)) return { kind: "user", userId: input };
  if (input.startsWith("#")) {
    const name = input.slice(1).trim().toLowerCase();
    if (!name) throw new Error("Channel name is empty");
    return { kind: "channel_name", name };
  }
  if (input.startsWith("@")) {
    const handle = input.slice(1).trim();
    if (!handle) throw new Error("User handle is empty");
    return { kind: "user_handle", handle };
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) return { kind: "user_handle", handle: input };
  if (/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(input)) return { kind: "channel_name", name: input.toLowerCase() };
  throw new Error(`Unrecognized Slack target "${input}" (use a URL, #channel, @user, or a C…/D…/U… id)`);
}

/** Canvas id from `https://<domain>.slack.com/docs/T…/F…`, `/canvas/F…`, or a raw `F…` id. */
export function parseSlackCanvasId(target: string): string {
  const input = target.trim();
  if (/^F[A-Z0-9]{6,}$/.test(input)) return input;
  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new Error(`Invalid canvas URL: ${input}`);
    }
    if (!/(^|\.)slack\.com$/i.test(url.hostname)) throw new Error(`Not a Slack URL: ${url.hostname}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const at = parts.findIndex((p) => p === "docs" || p === "canvas" || p === "canvases" || p === "files");
    const id = at >= 0 ? parts.slice(at + 1).find((p) => /^F[A-Z0-9]{6,}$/.test(p)) : undefined;
    if (id) return id;
  }
  throw new Error(`Unrecognized Slack canvas "${input}" (use a canvas URL or an F… id)`);
}

/* ------------------------------ messages ------------------------------ */

export interface CompactSlackFile {
  id: string;
  name?: string;
  title?: string;
  mimeType?: string;
  sizeBytes?: number;
  path?: string;
  textPreview?: string;
}

export interface CompactSlackMessage {
  ts: string;
  threadTs?: string;
  replyCount?: number;
  user?: string;
  userId?: string;
  text: string;
  reactions?: { name: string; count: number }[];
  files?: CompactSlackFile[];
  edited?: boolean;
  subtype?: string;
}

/** Resolve user ids to names: a map, or a lookup function. */
export type SlackUserNames = Map<string, string> | ((id: string) => string | undefined);

const nameOf = (users: SlackUserNames, id: string) => (typeof users === "function" ? users(id) : users.get(id));

/** Slack's `<@U…>`, `<#C…|name>`, `<url|label>` markup → readable text. */
export function readableSlackText(text: string, users: SlackUserNames): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_m, id: string, label?: string) => `@${nameOf(users, id) ?? label ?? id}`)
    .replace(/<#([CGD][A-Z0-9]+)\|([^>]*)>/g, (_m, id: string, name: string) => `#${name || id}`)
    .replace(/<#([CGD][A-Z0-9]+)>/g, (_m, id: string) => `#${id}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, "$1")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** User ids a message mentions or is authored by. */
export function messageUserIds(msg: Raw): string[] {
  const ids = new Set<string>();
  const user = str(msg.user);
  if (user) ids.add(user);
  for (const m of String(msg.text ?? "").matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(m[1]!);
  for (const r of Array.isArray(msg.reactions) ? msg.reactions : []) {
    for (const u of isRecord(r) && Array.isArray(r.users) ? r.users : []) if (typeof u === "string") ids.add(u);
  }
  return [...ids];
}

export function compactFile(file: Raw): CompactSlackFile | undefined {
  const id = str(file.id);
  if (!id) return undefined;
  return compactJson({
    id,
    name: str(file.name),
    title: str(file.title) !== str(file.name) ? str(file.title) : undefined,
    mimeType: str(file.mimetype),
    sizeBytes: num(file.size),
  });
}

/** Minimal, high-signal message shape with resolved author / mention names. */
export function formatCompactMessage(msg: Raw, users: SlackUserNames): CompactSlackMessage {
  const ts = String(msg.ts ?? "");
  const userId = str(msg.user);
  const threadTs = str(msg.thread_ts);
  const profile = isRecord(msg.user_profile) ? msg.user_profile : undefined;
  const author = (userId && nameOf(users, userId)) ?? str(profile?.display_name) ?? str(profile?.real_name) ?? str(msg.username)
    ?? (isRecord(msg.bot_profile) ? str(msg.bot_profile.name) : undefined);
  const subtype = str(msg.subtype);
  return compactJson({
    ts,
    threadTs: threadTs && threadTs !== ts ? threadTs : undefined,
    replyCount: num(msg.reply_count) || undefined,
    user: author,
    userId,
    text: readableSlackText(String(msg.text ?? ""), users) || attachmentText(msg),
    reactions: (Array.isArray(msg.reactions) ? msg.reactions : []).filter(isRecord)
      .map((r) => ({ name: String(r.name ?? ""), count: num(r.count) ?? 0 })),
    files: (Array.isArray(msg.files) ? msg.files : []).filter(isRecord).map(compactFile).filter((f): f is CompactSlackFile => !!f),
    edited: isRecord(msg.edited) || undefined,
    subtype: subtype && subtype !== "thread_broadcast" ? subtype : undefined,
  }) as CompactSlackMessage;
}

function attachmentText(msg: Raw): string {
  const parts: string[] = [];
  for (const a of Array.isArray(msg.attachments) ? msg.attachments : []) {
    if (!isRecord(a)) continue;
    const text = str(a.text) ?? str(a.fallback) ?? str(a.title);
    if (text) parts.push(text);
  }
  return parts.join("\n").slice(0, 4000);
}

/* ------------------------------ outbound ------------------------------ */

/** Simple Markdown → Slack mrkdwn: bold, strikethrough, links, headings and bullet lists. Code spans stay untouched. */
export function toSlackMrkdwn(markdown: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    let next = line;
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(next);
    if (heading) next = `*${heading[1]!.replace(/\*\*/g, "")}*`;
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(next);
    if (bullet && !heading) next = `${bullet[1]!.replace(/ {2}/g, "    ")}• ${bullet[2]}`;
    next = next.split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part : part
      .replace(/\*\*(.+?)\*\*/g, "*$1*")
      .replace(/__(.+?)__/g, "*$1*")
      .replace(/~~(.+?)~~/g, "~$1~")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>"))).join("");
    out.push(next);
  }
  return out.join("\n");
}

/** Rich-text block wrapping plain text (Slack drafts store `blocks`). */
export function textToRichTextBlocks(text: string): unknown[] {
  return [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] }];
}

/** Plain text from Slack `blocks` (rich_text / section), for drafts and bot posts. */
export function blocksToText(blocks: unknown): string {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isRecord(node)) return;
    if (node.type === "text" && typeof node.text === "string") out.push(node.text);
    else if (node.type === "link") out.push(str(node.text) ?? str(node.url) ?? "");
    else if (node.type === "user" && typeof node.user_id === "string") out.push(`<@${node.user_id}>`);
    else if (node.type === "channel" && typeof node.channel_id === "string") out.push(`<#${node.channel_id}>`);
    else if (node.type === "emoji" && typeof node.name === "string") out.push(`:${node.name}:`);
    else if (isRecord(node.text) && typeof node.text.text === "string") out.push(node.text.text);
    if (Array.isArray(node.elements)) {
      walk(node.elements);
      if (node.type === "rich_text_section" || node.type === "rich_text_list" || node.type === "rich_text_preformatted") out.push("\n");
    }
  };
  walk(blocks);
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/* ------------------------------ canvases ------------------------------ */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

/** Canvas / Quip HTML → readable Markdown (headings, lists, checklists, links, code, emphasis). */
export function htmlToMarkdown(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title)[^>]*>[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, body: string) => `\n\`\`\`\n${decode(body.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))}\n\`\`\`\n`);
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, body: string) => `\n\n${"#".repeat(Number(level))} ${body.replace(/<[^>]+>/g, "").trim()}\n\n`);
  s = s.replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, body: string) => {
    const label = body.replace(/<[^>]+>/g, "").trim();
    return label && label !== href ? `[${label}](${href})` : href;
  });
  s = s.replace(/<(strong|b)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi, "**$3**")
    .replace(/<(em|i)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi, "_$3_")
    .replace(/<(del|s|strike)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi, "~~$3~~")
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");
  // Checklist items (Quip uses class="checked" / "parent checked" on <li>).
  s = s.replace(/<li([^>]*)>/gi, (_m, attrs: string) => {
    const checklist = /checklist|check/i.test(attrs);
    return checklist ? (/\bchecked\b/i.test(attrs) ? "\n- [x] " : "\n- [ ] ") : "\n- ";
  });
  s = s.replace(/<\/li>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|ul|ol|blockquote|table|tr)>/gi, "\n")
    .replace(/<(td|th)[^>]*>/gi, " | ")
    .replace(/<blockquote[^>]*>/gi, "\n> ")
    .replace(/<hr[^>]*>/gi, "\n---\n")
    .replace(/<[^>]+>/g, "");
  return decode(s)
    .split("\n").map((line) => line.replace(/[ \t]+$/g, "")).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Turn a filename into a safe single path segment. */
export function safeFileSegment(value: string, max = 120): string {
  const cleaned = value.normalize("NFKC").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, max);
  return cleaned || "file";
}
