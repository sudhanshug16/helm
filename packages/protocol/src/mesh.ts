import { z } from "zod";
import { JsonObject, Timestamp } from "./common";
import { BrowserActionId, CommandId, OpId, PodId, RunId } from "./ids";

/* ------------------------------------------------------------------------ */
/* Pods                                                                     */
/* ------------------------------------------------------------------------ */

export const BrowserCapability = z.enum(["chrome_extension", "managed_playwright"]);
export type BrowserCapability = z.infer<typeof BrowserCapability>;

export const PodCapabilities = z.object({
  browsers: z.array(BrowserCapability).default([]),
  hasAndroidControl: z.boolean().default(false),
  hasT3: z.boolean().default(false),
  os: z.enum(["macos", "linux", "windows", "android", "ios"]),
  arch: z.enum(["x64", "arm64"]),
  labels: z.array(z.string()).default([]),
});
export type PodCapabilities = z.infer<typeof PodCapabilities>;

export const PodStatus = z.enum(["online", "degraded", "offline"]);
export type PodStatus = z.infer<typeof PodStatus>;

export const PodNode = z.object({
  id: PodId,
  name: z.string().min(1),
  tailscaleIp: z.union([z.ipv4(), z.ipv6()]).optional(),
  baseUrl: z.url(),
  capabilities: PodCapabilities,
  status: PodStatus,
  /** Holds the anchor lease: sequencing authority for the op log & owner of connectors. */
  isAnchor: z.boolean().default(false),
  lastHeartbeatAt: Timestamp,
  version: z.string(),
});
export type PodNode = z.infer<typeof PodNode>;

/* ------------------------------------------------------------------------ */
/* Mesh pairing                                                             */
/* ------------------------------------------------------------------------ */

export const DEFAULT_POD_PORT = 4242;

/**
 * Normalize a pod address to its origin: `100.75.158.99` → `http://100.75.158.99:4242`.
 * Accepts bare hosts / host:port / IPv6 and http(s) URLs; rejects credentials,
 * paths, query strings and other schemes.
 */
export function normalizePodUrl(value: string): string {
  const entered = value.trim();
  if (!entered) throw new Error("Enter a pod address such as http://100.75.158.99:4242.");
  const hasScheme = entered.includes("://");
  const bareIpv6 = !hasScheme && /^[a-f0-9:]+$/i.test(entered) && entered.indexOf(":") !== entered.lastIndexOf(":");
  const address = bareIpv6 ? `[${entered}]` : entered;
  const authority = address.replace(/\/$/, "");
  const hasPort = authority.startsWith("[") ? authority.includes("]:") : authority.includes(":");
  let url: URL;
  try {
    url = new URL(hasScheme ? address : `http://${address}`);
  } catch {
    throw new Error(`Not a valid pod address: ${entered}`);
  }
  if (!hasScheme && !hasPort) url.port = String(DEFAULT_POD_PORT);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use a pod origin such as http://100.75.158.99:4242 (http or https, no path).");
  }
  return url.origin;
}

export const MESH_JOIN_PREFIX = "helm-mesh:";

/** What a join code carries: where the inviting pod lives and the mesh's shared secret. */
export const MeshJoinPayload = z.object({
  url: z.string().min(1),
  meshToken: z.string().min(8),
  podName: z.string().optional(),
});
export type MeshJoinPayload = z.infer<typeof MeshJoinPayload>;

function toBase64Url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

/** `helm-mesh:<base64url(JSON({ url, meshToken, podName }))>` — one line, safe to paste anywhere. */
export function encodeMeshJoinCode(payload: MeshJoinPayload): string {
  const p = MeshJoinPayload.parse(payload);
  return `${MESH_JOIN_PREFIX}${toBase64Url(JSON.stringify({ url: normalizePodUrl(p.url), meshToken: p.meshToken, ...(p.podName ? { podName: p.podName } : {}) }))}`;
}

/** Parse a join code (whitespace tolerant). Throws a readable error on anything malformed. */
export function parseMeshJoinCode(code: string): MeshJoinPayload {
  const trimmed = code.replace(/\s+/g, "");
  if (!trimmed.startsWith(MESH_JOIN_PREFIX)) throw new Error(`Join codes start with "${MESH_JOIN_PREFIX}".`);
  let raw: unknown;
  try {
    raw = JSON.parse(fromBase64Url(trimmed.slice(MESH_JOIN_PREFIX.length)));
  } catch {
    throw new Error("This join code is damaged. Copy it again from the other pod.");
  }
  const parsed = MeshJoinPayload.safeParse(raw);
  if (!parsed.success) throw new Error("This join code is incomplete. Copy it again from the other pod.");
  return { ...parsed.data, url: normalizePodUrl(parsed.data.url) };
}

/* ------------------------------------------------------------------------ */
/* Mesh sync progress                                                       */
/* ------------------------------------------------------------------------ */

/**
 * A pod that receives more ops than this from another pod in one batch does not stream an event per
 * changed task, thread or message. Clients reload when that sync's `mesh.sync.progress` turns idle.
 */
export const REPLICATION_EVENT_LIMIT = 50;

export const PeerSyncPhase = z.enum(["idle", "connecting", "pulling", "applying", "pushing", "error"]);
export type PeerSyncPhase = z.infer<typeof PeerSyncPhase>;

/**
 * Live state of a (chunked) op-log sync with one peer. Streamed as
 * `mesh.sync.progress` and returned by `mesh.sync_status`. Counters belong to
 * the current run while one is active, else to the last run that moved ops.
 */
export const PeerSyncProgress = z.object({
  peerUrl: z.string(),
  peerPodId: z.string().optional(),
  peerName: z.string().optional(),
  phase: PeerSyncPhase,
  /** Ops received from the peer in this run. */
  pulledOps: z.number().int().nonnegative(),
  /** Pulled ops that were new here (duplicates excluded). */
  appliedOps: z.number().int().nonnegative(),
  /** Ops sent to the peer in this run. */
  pushedOps: z.number().int().nonnegative(),
  /** Ops the peer had for us when the run started (from its first page). */
  totalRemoteOps: z.number().int().nonnegative().optional(),
  /** Ops this pod had for the peer when the run started. */
  totalPushOps: z.number().int().nonnegative().optional(),
  percent: z.number().min(0).max(100).optional(),
  opsPerSec: z.number().nonnegative().optional(),
  etaSec: z.number().nonnegative().optional(),
  startedAt: Timestamp.optional(),
  updatedAt: Timestamp,
  lastSyncedAt: Timestamp.optional(),
  error: z.string().optional(),
});
export type PeerSyncProgress = z.infer<typeof PeerSyncProgress>;

/** A sync is in flight (anything but `idle` / `error`). */
export const isSyncActive = (p: Pick<PeerSyncProgress, "phase">): boolean => p.phase !== "idle" && p.phase !== "error";

/* ------------------------------------------------------------------------ */
/* Hybrid logical clock + op log                                            */
/* ------------------------------------------------------------------------ */

/**
 * HLC encoded as `"<wallMs:13 digits>.<counter:4 hex>.<podId>"` — fixed-width
 * so plain string comparison gives causal order (ties broken by pod id).
 */
export const HLC_REGEX = /^\d{13}\.[0-9a-f]{4}\.pod_[0-9A-HJKMNP-TV-Z]{26}$/;
export const Hlc = z.string().regex(HLC_REGEX);
export type Hlc = z.infer<typeof Hlc>;

export interface HlcParts {
  wallMs: number;
  counter: number;
  podId: string;
}

export function encodeHlc({ wallMs, counter, podId }: HlcParts): Hlc {
  if (counter < 0 || counter > 0xffff) throw new RangeError(`HLC counter out of range: ${counter}`);
  return `${String(wallMs).padStart(13, "0")}.${counter.toString(16).padStart(4, "0")}.${podId}`;
}

export function decodeHlc(hlc: Hlc): HlcParts {
  const [wall, counter, podId] = hlc.split(".");
  if (!wall || !counter || !podId) throw new Error(`invalid HLC: ${hlc}`);
  return { wallMs: Number(wall), counter: parseInt(counter, 16), podId };
}

export const compareHlc = (a: Hlc, b: Hlc): number => (a < b ? -1 : a > b ? 1 : 0);

/** Advance a local HLC for a send/local event, or merge with a received remote HLC. */
export function tickHlc(local: HlcParts, now: number = Date.now(), remote?: HlcParts): HlcParts {
  const maxWall = Math.max(now, local.wallMs, remote?.wallMs ?? 0);
  let counter = 0;
  if (maxWall === local.wallMs && remote && maxWall === remote.wallMs) {
    counter = Math.max(local.counter, remote.counter) + 1;
  } else if (maxWall === local.wallMs) {
    counter = local.counter + 1;
  } else if (remote && maxWall === remote.wallMs) {
    counter = remote.counter + 1;
  }
  return { wallMs: maxWall, counter, podId: local.podId };
}

export const OpKind = z.enum(["upsert", "patch", "delete", "append"]);
export type OpKind = z.infer<typeof OpKind>;

/** Hash-chained, per-pod replicated operation. `hash = sha256(prevHash + canonicalJSON(entry sans hash))`. */
export const OpLogEntry = z.object({
  seq: z.number().int().nonnegative(),
  podId: PodId,
  hlc: Hlc,
  opId: OpId,
  kind: OpKind,
  /** Prefixed id of the entity touched (task_, thr_, mem_, ...). */
  entityId: z.string().min(1),
  payload: JsonObject,
  prevHash: z.string().regex(/^[0-9a-f]{64}$/),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type OpLogEntry = z.infer<typeof OpLogEntry>;

export const GENESIS_HASH = "0".repeat(64);

/* ------------------------------------------------------------------------ */
/* Browser control (helmd <-> apps/chrome-extension over WebSocket)         */
/* ------------------------------------------------------------------------ */

export const BrowserTabInfo = z.object({
  tabId: z.number().int(),
  windowId: z.number().int(),
  url: z.string(),
  title: z.string(),
  favIconUrl: z.string().optional(),
  active: z.boolean(),
  /** User explicitly handed this tab to Helm. Agents may only act on delegated tabs. */
  delegated: z.boolean(),
  delegatedAt: Timestamp.optional(),
});
export type BrowserTabInfo = z.infer<typeof BrowserTabInfo>;

export const BrowserAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot_aria"), interestingOnly: z.boolean().default(true) }),
  z.object({ kind: z.literal("click"), ref: z.string().min(1) }),
  /** Move the pointer over an element (menus, tooltips, hover cards). */
  z.object({ kind: z.literal("hover"), ref: z.string().min(1) }),
  z.object({
    kind: z.literal("type"),
    ref: z.string().min(1),
    text: z.string(),
    submit: z.boolean().default(false),
  }),
  /** Choose an option in a native `<select>` by value or visible label. */
  z.object({ kind: z.literal("select"), ref: z.string().min(1), value: z.string() }),
  z.object({
    kind: z.literal("press"),
    key: z.string().min(1),
    modifiers: z.number().int().nonnegative().optional(),
    /** Focus this snapshot ref before pressing. */
    ref: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]).default("down"),
    amount: z.number().int().min(50).max(5000).default(500),
  }),
  z.object({
    kind: z.literal("wait"),
    ms: z.number().int().min(50).max(30_000).optional(),
    text: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("navigate"), url: z.url() }),
  z.object({ kind: z.literal("go_back") }),
  z.object({ kind: z.literal("go_forward") }),
  z.object({ kind: z.literal("reload") }),
  z.object({ kind: z.literal("screenshot"), fullPage: z.boolean().default(false) }),
  /** Accept or dismiss the JavaScript `alert` / `confirm` / `prompt` / `beforeunload` dialog open on the tab. */
  z.object({ kind: z.literal("dialog"), accept: z.boolean(), promptText: z.string().optional() }),
]);
export type BrowserAction = z.infer<typeof BrowserAction>;

export const BrowserActionRequest = z.object({
  id: BrowserActionId,
  tabId: z.number().int(),
  runId: RunId.optional(),
  action: BrowserAction,
  timeoutMs: z.number().int().positive().default(15_000),
});
export type BrowserActionRequest = z.infer<typeof BrowserActionRequest>;

export const BrowserActionResult = z.object({
  requestId: BrowserActionId,
  ok: z.boolean(),
  error: z.string().optional(),
  /** Present for `snapshot_aria`: YAML-ish ARIA tree with `[ref=...]` handles. */
  ariaSnapshot: z.string().optional(),
  /** Present for `screenshot`. */
  screenshot: z.object({ mimeType: z.enum(["image/png", "image/jpeg"]), base64: z.string() }).optional(),
  /**
   * A JavaScript dialog is open on the tab (it opened during this action, or blocks it). The page is
   * frozen until the agent answers with `{ kind: "dialog", accept }`.
   */
  dialog: z.object({ type: z.string(), message: z.string(), defaultValue: z.string().optional() }).optional(),
  /** Page state after the action. */
  url: z.string().optional(),
  title: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type BrowserActionResult = z.infer<typeof BrowserActionResult>;

export const CHROME_EXT_PROTOCOL_VERSION = 1;

/** `hello.browser` of Helm Desktop's pod bridge (its tabs are `WebContentsView`s sharing the owner's logins). */
export const HELM_DESKTOP_BROWSER = "helm-electron";

/** `hello.browser` of Helm's plugin in the Ardia browser. It shares only tabs agents opened or the owner handed over. */
export const HELM_ARDIA_BROWSER = "helm-ardia";

/** Every frame on the helmd <-> extension socket. Comments mark which side sends each frame. */
export const ChromeExtMessage = z.discriminatedUnion("type", [
  // ext -> helmd
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.number().int(),
    extensionVersion: z.string(),
    browser: z.string(),
    profileLabel: z.string().optional(),
    /** Pairing token issued by helmd (shown in the desktop app). */
    token: z.string().min(1),
  }),
  // helmd -> ext
  z.object({ type: z.literal("auth_ok"), podId: PodId, sessionId: z.string() }),
  z.object({ type: z.literal("auth_failed"), reason: z.string() }),
  // both directions
  z.object({ type: z.literal("ping"), nonce: z.string() }),
  z.object({ type: z.literal("pong"), nonce: z.string() }),
  // helmd -> ext
  z.object({ type: z.literal("list_tabs"), requestId: z.string() }),
  // ext -> helmd
  z.object({ type: z.literal("tabs"), requestId: z.string(), tabs: z.array(BrowserTabInfo) }),
  // ext -> helmd (user delegated a tab from the extension UI)
  z.object({ type: z.literal("delegate_tab"), tab: BrowserTabInfo }),
  // both: user revoked in UI, or helmd releases the tab
  z.object({ type: z.literal("revoke_tab"), tabId: z.number().int(), reason: z.string().optional() }),
  // helmd -> ext
  z.object({ type: z.literal("action"), request: BrowserActionRequest }),
  // ext -> helmd
  z.object({ type: z.literal("action_result"), result: BrowserActionResult }),
  // both: agent asks human to take over (captcha / login), or human grabbed control
  z.object({
    type: z.literal("human_takeover"),
    tabId: z.number().int(),
    initiatedBy: z.enum(["agent", "human"]),
    reason: z.string(),
    active: z.boolean(),
  }),
  // both: emergency stop — cancel in-flight actions and revoke all delegations
  z.object({ type: z.literal("stop_all"), reason: z.string().optional() }),
  z.object({ type: z.literal("error"), message: z.string(), requestId: z.string().optional() }),
  // helmd -> ext: open a tab for an agent (Helm Desktop only). Background unless `activate`;
  // `appId` + `newTab` opens a fresh sub-tab of that Web App, sharing its logged-in session.
  z.object({
    type: z.literal("open_tab"),
    requestId: z.string(),
    url: z.string().optional(),
    appId: z.string().optional(),
    newTab: z.boolean().optional(),
    activate: z.boolean().optional(),
  }),
  // ext -> helmd
  z.object({
    type: z.literal("open_tab_result"),
    requestId: z.string(),
    ok: z.boolean(),
    tab: BrowserTabInfo.optional(),
    error: z.string().optional(),
  }),
  // helmd -> ext: close a tab an agent opened (the owner's own tabs are refused)
  z.object({ type: z.literal("close_tab"), requestId: z.string(), tabId: z.number().int() }),
  // ext -> helmd
  z.object({ type: z.literal("close_tab_result"), requestId: z.string(), ok: z.boolean(), error: z.string().optional() }),
]);
export type ChromeExtMessage = z.infer<typeof ChromeExtMessage>;

/* ------------------------------------------------------------------------ */
/* Android control (helmd <-> packages/android-control)                     */
/* ------------------------------------------------------------------------ */

export const AndroidControlEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("notification_received"),
    notificationKey: z.string(),
    packageName: z.string(),
    appName: z.string(),
    title: z.string(),
    text: z.string(),
    canInlineReply: z.boolean(),
    postedAt: Timestamp,
  }),
  z.object({
    type: z.literal("sms_received"),
    from: z.string(),
    body: z.string(),
    receivedAt: Timestamp,
  }),
  z.object({
    type: z.literal("accessibility_snapshot"),
    commandId: CommandId,
    packageName: z.string(),
    /** Serialized node tree with stable `ref`s for tapping. */
    tree: z.string(),
  }),
  z.object({
    type: z.literal("command_result"),
    commandId: CommandId,
    ok: z.boolean(),
    error: z.string().optional(),
  }),
]);
export type AndroidControlEvent = z.infer<typeof AndroidControlEvent>;

export const AndroidCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("inline_reply"),
    commandId: CommandId,
    notificationKey: z.string(),
    text: z.string().min(1),
  }),
  z.object({ type: z.literal("sms_send"), commandId: CommandId, to: z.string().min(3), body: z.string().min(1) }),
  z.object({
    type: z.literal("launch_intent"),
    commandId: CommandId,
    action: z.string(),
    packageName: z.string().optional(),
    data: z.string().optional(),
    extras: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  }),
  z.object({ type: z.literal("accessibility_snapshot"), commandId: CommandId, packageName: z.string().optional() }),
  z.object({
    type: z.literal("accessibility_tap"),
    commandId: CommandId,
    target: z.union([
      z.object({ ref: z.string().min(1) }),
      z.object({ x: z.number().nonnegative(), y: z.number().nonnegative() }),
    ]),
  }),
]);
export type AndroidCommand = z.infer<typeof AndroidCommand>;
