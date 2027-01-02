#!/usr/bin/env bun
/**
 * Repeatable Android feel check for Helm mobile.
 *
 * Walks through a realistic made-up Helm (120 chats, one with 400 messages, slow streaming AI):
 *   1. open_long_chat       — opens the 400-message chat, checks newest message is at the bottom & no "Latest" jump pill
 *   2. read_up              — scrolls up into history and captures frame numbers
 *   3. older_load           — scrolls near the top / triggers older load; marked message must move <= 2 px
 *   4. send_with_keyboard   — switches to second chat, opens keyboard, sends a prompt
 *   5. stream_at_end        — watches live streaming at the bottom; checks frame jank <= 5%
 *   6. stream_while_reading — scrolls up while streaming; marked message must move <= 2 px & jank <= 5%
 *   7. stream_end           — waits for the streaming answer to finish; marked message must move <= 2 px & jank <= 5%
 *   8. switch_chats         — switches back to Chats list while another reply streams
 *   9. list_while_streaming — flings the 120-chat list while streaming; checks frame jank <= 5%
 *
 * Fails (exit code 1) when:
 *   - a chat does not open at the end (newest message missing or "Latest" button already shown),
 *   - a marked message moves more than 2 px during a step that must not move,
 *   - more than 5% of frames are late (`dumpsys gfxinfo`), or
 *   - raw JSON appears as an error on screen.
 *
 * Usage:
 *   bun apps/mobile/scripts/feel-check.ts \
 *     --serial emulator-5556 \
 *     --agent-device /path/to/agent-device \
 *     --db /private/tmp/helm-home-XXXX/world-XXXX/helm.db \
 *     --out /private/tmp/feel-check-out
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/* ------------------------------------------------------------------------ */
/* Types                                                                    */
/* ------------------------------------------------------------------------ */

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface A11yNode {
  ref?: string;
  role: string;
  text: string;
  label: string;
  bounds: Bounds;
  clickable: boolean;
  scrollable: boolean;
}

export interface GfxMetrics {
  totalFrames: number;
  jankyFrames: number;
  jankyPct: number;
  p50Ms?: number;
  p90Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  slowUiThread?: number;
  highInputLatency?: number;
  slowBitmapUploads?: number;
}

export interface AnchorRef {
  text: string;
  bounds: Bounds;
}

export interface AnchorShift {
  found: boolean;
  text: string;
  beforeTop: number;
  afterTop?: number;
  dy?: number;
  dx?: number;
  reason?: string;
}

export interface OpenAtEndCheck {
  ok: boolean;
  hasJumpLatest: boolean;
  newestVisible: boolean;
  newestSnippet?: string;
  reason?: string;
}

export interface StepResult {
  name: string;
  durationMs: number;
  gfx: GfxMetrics;
  mustNotMove?: boolean;
  anchorShift?: AnchorShift;
  openAtEnd?: OpenAtEndCheck;
  rawJsonError?: string;
  note?: string;
}

export interface FeelThresholds {
  maxMovePx: number;
  maxJankPct: number;
  minFramesForJank: number;
}

export interface FeelFailure {
  step: string;
  rule: "open_at_end" | "anchor_moved" | "frame_jank" | "raw_json_error";
  detail: string;
}

export interface WalkVerdict {
  passed: boolean;
  failures: FeelFailure[];
  totalDurationMs: number;
  thresholds: FeelThresholds;
  steps: StepResult[];
}

export const DEFAULT_THRESHOLDS: FeelThresholds = {
  maxMovePx: 2,
  maxJankPct: 5,
  minFramesForJank: 8,
};

/* ------------------------------------------------------------------------ */
/* Pure parsers & evaluators (unit-tested with recorded trees)              */
/* ------------------------------------------------------------------------ */

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#10;/g, "\n")
    .replace(/&#13;/g, "\r")
    .replace(/&#9;/g, "\t")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&");
}

export function parseBoundsString(raw: string): Bounds | undefined {
  const m = raw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!m) return undefined;
  return { left: Number(m[1]), top: Number(m[2]), right: Number(m[3]), bottom: Number(m[4]) };
}

/** Parses Android `uiautomator dump` XML into flat accessibility nodes with pixel bounds. */
export function parseUiAutomatorXml(xml: string): A11yNode[] {
  const nodes: A11yNode[] = [];
  const tagRe = /<node\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const attrs = match[1]!;
    const attr = (name: string): string => {
      const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
      return m ? decodeXml(m[1]!) : "";
    };
    const bounds = parseBoundsString(attr("bounds"));
    if (!bounds) continue;
    if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) continue;
    nodes.push({
      role: attr("class"),
      text: attr("text"),
      label: attr("content-desc"),
      bounds,
      clickable: attr("clickable") === "true",
      scrollable: attr("scrollable") === "true",
    });
  }
  return nodes;
}

function rectToBounds(raw: unknown): Bounds | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") return parseBoundsString(raw);
  if (typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.left === "number" && typeof r.top === "number" && typeof r.right === "number" && typeof r.bottom === "number") {
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }
  if (typeof r.x === "number" && typeof r.y === "number" && typeof r.width === "number" && typeof r.height === "number") {
    return { left: Math.round(r.x), top: Math.round(r.y), right: Math.round(r.x + r.width), bottom: Math.round(r.y + r.height) };
  }
  return undefined;
}

/** Parses `agent-device snapshot --json` output into normalized `A11yNode[]`. */
export function parseAgentDeviceJson(raw: string): A11yNode[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const nodes: A11yNode[] = [];
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    const obj = item as Record<string, unknown>;
    const bounds = rectToBounds(obj.rect ?? obj.bounds ?? obj.frame);
    const text = typeof obj.text === "string" ? obj.text : typeof obj.value === "string" ? obj.value : "";
    const label = typeof obj.label === "string" ? obj.label : typeof obj.contentDesc === "string" ? obj.contentDesc : "";
    const role = typeof obj.type === "string" ? obj.type : typeof obj.role === "string" ? obj.role : typeof obj.className === "string" ? obj.className : "";
    if (bounds && bounds.right > bounds.left && bounds.bottom > bounds.top && (text || label || role)) {
      nodes.push({
        ref: typeof obj.ref === "string" ? obj.ref : undefined,
        role,
        text,
        label,
        bounds,
        clickable: Boolean(obj.clickable ?? obj.hittable),
        scrollable: Boolean(obj.scrollable),
      });
    }
    for (const key of ["data", "nodes", "children", "elements", "tree"]) {
      if (obj[key]) visit(obj[key]);
    }
  };
  visit(parsed);
  return nodes;
}

/** Parses either Android `uiautomator dump` XML or `agent-device snapshot --json`. */
export function parseAccessibilityTree(raw: string): A11yNode[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return parseAgentDeviceJson(trimmed);
  if (trimmed.includes("<node")) return parseUiAutomatorXml(trimmed);
  return [];
}

/** Parses `adb shell dumpsys gfxinfo <pkg>` output into structured frame timing metrics. */
export function parseGfxInfo(raw: string): GfxMetrics {
  const num = (re: RegExp): number | undefined => {
    const m = raw.match(re);
    return m ? Number(m[1]) : undefined;
  };
  const totalFrames = num(/Total frames rendered:\s*(\d+)/i) ?? 0;
  const jankMatch = raw.match(/Janky frames:\s*(\d+)\s*\(([\d.]+)%\)/i);
  const jankyFrames = jankMatch ? Number(jankMatch[1]) : 0;
  const jankyPct = jankMatch ? Number(jankMatch[2]) : (totalFrames > 0 ? Number(((jankyFrames / totalFrames) * 100).toFixed(2)) : 0);
  return {
    totalFrames,
    jankyFrames,
    jankyPct,
    p50Ms: num(/50th percentile:\s*(\d+)ms/i),
    p90Ms: num(/90th percentile:\s*(\d+)ms/i),
    p95Ms: num(/95th percentile:\s*(\d+)ms/i),
    p99Ms: num(/99th percentile:\s*(\d+)ms/i),
    slowUiThread: num(/Number Slow UI thread:\s*(\d+)/i),
    highInputLatency: num(/Number High input latency:\s*(\d+)/i),
    slowBitmapUploads: num(/Number Slow bitmap uploads:\s*(\d+)/i),
  };
}

const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const nodeText = (n: A11yNode) => normalize(n.text || n.label);

const CHROME_RE = /^(load older messages|loading…|jump to latest|↓\s*latest|latest|beginning of conversation|message helm|steer helm|wait until|working|stop|copy|copied|send message|send|try again|chats|board|apps|helm|attach|auto|back|chat actions)$/i;

/** Infers viewport height from the parsed accessibility nodes (defaulting to 2400 px). */
export function inferViewportHeight(nodes: readonly A11yNode[]): number {
  let maxBottom = 0;
  for (const n of nodes) {
    if (n.bounds.bottom > maxBottom) maxBottom = n.bounds.bottom;
  }
  return maxBottom > 400 ? maxBottom : 2400;
}

/**
 * Picks a distinct visible message node near the vertical middle of the viewport so we can
 * verify its pixel `bounds.top` before and after a step that must not shift the reader.
 */
export function pickAnchorMessage(nodes: readonly A11yNode[], viewportHeight = inferViewportHeight(nodes)): AnchorRef | undefined {
  const minTop = viewportHeight * 0.16;
  const maxBottom = viewportHeight * 0.78;
  const targetY = viewportHeight * 0.44;
  // Count occurrences so we prefer a unique line on screen.
  const freq = new Map<string, number>();
  for (const n of nodes) {
    const t = nodeText(n);
    if (t.length >= 20) freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  let best: { node: A11yNode; text: string; score: number } | undefined;
  for (const n of nodes) {
    const text = nodeText(n);
    if (text.length < 24 || CHROME_RE.test(text)) continue;
    if (/^\d{1,2}:\d{2}/.test(text) && text.length < 36) continue;
    if (n.bounds.top < minTop || n.bounds.bottom > maxBottom) continue;
    const centerY = (n.bounds.top + n.bounds.bottom) / 2;
    const dist = Math.abs(centerY - targetY);
    const dupPenalty = ((freq.get(text) ?? 1) - 1) * 500;
    const score = dist + dupPenalty;
    if (!best || score < best.score) best = { node: n, text, score };
  }
  return best ? { text: best.text, bounds: best.node.bounds } : undefined;
}

/** Compares an anchor message's pixel bounds in `afterNodes` against its `before` position. */
export function measureAnchorShift(afterNodes: readonly A11yNode[], anchor: AnchorRef): AnchorShift {
  const target = normalize(anchor.text);
  const prefix = target.slice(0, Math.min(48, target.length));
  const candidates: A11yNode[] = [];
  for (const n of afterNodes) {
    const t = nodeText(n);
    if (!t) continue;
    if (t === target || (prefix.length >= 24 && (t.startsWith(prefix) || target.startsWith(t.slice(0, 48))))) {
      candidates.push(n);
    }
  }
  if (candidates.length === 0) {
    return {
      found: false,
      text: target.slice(0, 80),
      beforeTop: anchor.bounds.top,
      reason: "marked message disappeared from viewport",
    };
  }
  candidates.sort((a, b) => Math.abs(a.bounds.top - anchor.bounds.top) - Math.abs(b.bounds.top - anchor.bounds.top));
  const matched = candidates[0]!;
  return {
    found: true,
    text: target.slice(0, 80),
    beforeTop: anchor.bounds.top,
    afterTop: matched.bounds.top,
    dy: matched.bounds.top - anchor.bounds.top,
    dx: matched.bounds.left - anchor.bounds.left,
  };
}

/** Checks that opening a chat lands at the newest message with no "Latest" jump pill visible. */
export function checkOpenedAtEnd(
  nodes: readonly A11yNode[],
  options: { newestSnippet?: string; viewportHeight?: number } = {},
): OpenAtEndCheck {
  const hasJumpLatest = nodes.some((n) => {
    const combined = `${n.label} ${n.text}`;
    return /jump to latest|↓\s*latest/i.test(combined);
  });
  const snippet = options.newestSnippet ? normalize(options.newestSnippet) : undefined;
  let newestVisible = true;
  if (snippet && snippet.length >= 8) {
    const probe = snippet.slice(0, Math.min(36, snippet.length)).toLowerCase();
    newestVisible = nodes.some((n) => nodeText(n).toLowerCase().includes(probe));
  }
  const reasons: string[] = [];
  if (hasJumpLatest) reasons.push('"Latest" jump button is already visible on open');
  if (!newestVisible) reasons.push(`newest message ("${snippet?.slice(0, 40)}…") is not visible on open`);
  return {
    ok: reasons.length === 0,
    hasJumpLatest,
    newestVisible,
    newestSnippet: snippet?.slice(0, 60),
    ...(reasons.length ? { reason: reasons.join("; ") } : {}),
  };
}

/** Detects raw JSON error dumps rendered on screen. */
export function findRawJsonError(nodes: readonly A11yNode[]): string | undefined {
  for (const n of nodes) {
    const t = nodeText(n);
    if (t.length < 16) continue;
    if (/^\s*\{\s*"(error|code|status|message|jsonrpc)"\s*:/.test(t)) {
      return t.slice(0, 140);
    }
  }
  return undefined;
}

/** Evaluates all recorded steps against the plan's thresholds. */
export function evaluateWalk(
  steps: StepResult[],
  thresholds: FeelThresholds = DEFAULT_THRESHOLDS,
): WalkVerdict {
  const failures: FeelFailure[] = [];
  for (const step of steps) {
    if (step.openAtEnd && !step.openAtEnd.ok) {
      failures.push({
        step: step.name,
        rule: "open_at_end",
        detail: step.openAtEnd.reason ?? "chat did not open at the end",
      });
    }
    if (step.mustNotMove && step.anchorShift) {
      if (!step.anchorShift.found) {
        failures.push({
          step: step.name,
          rule: "anchor_moved",
          detail: `${step.anchorShift.reason ?? "marked message lost"} ("${step.anchorShift.text}")`,
        });
      } else if (Math.abs(step.anchorShift.dy ?? 0) > thresholds.maxMovePx) {
        failures.push({
          step: step.name,
          rule: "anchor_moved",
          detail: `marked message moved by ${step.anchorShift.dy} px (limit ±${thresholds.maxMovePx} px; top ${step.anchorShift.beforeTop} -> ${step.anchorShift.afterTop})`,
        });
      }
    }
    if (step.gfx.totalFrames >= thresholds.minFramesForJank && step.gfx.jankyPct > thresholds.maxJankPct) {
      failures.push({
        step: step.name,
        rule: "frame_jank",
        detail: `${step.gfx.jankyFrames}/${step.gfx.totalFrames} frames late (${step.gfx.jankyPct.toFixed(1)}% > ${thresholds.maxJankPct}%, p95=${step.gfx.p95Ms ?? "?"}ms)`,
      });
    }
    if (step.rawJsonError) {
      failures.push({
        step: step.name,
        rule: "raw_json_error",
        detail: `raw JSON shown on screen: ${step.rawJsonError}`,
      });
    }
  }
  const totalDurationMs = steps.reduce((sum, s) => sum + s.durationMs, 0);
  return { passed: failures.length === 0, failures, totalDurationMs, thresholds, steps };
}

/* ------------------------------------------------------------------------ */
/* Live device runner (agent-device for UI + adb only for dumpsys/xml/db)   */
/* ------------------------------------------------------------------------ */

interface CliOptions {
  serial: string;
  agentDevice: string;
  pkg: string;
  outDir: string;
  replayDir?: string;
  dbPath?: string;
  longThreadId?: string;
  secondThreadId?: string;
  newestText?: string;
  maxMovePx: number;
  maxJankPct: number;
  record: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const serial = get("--serial") ?? process.env.ANDROID_SERIAL ?? "";
  const agentDevice = get("--agent-device") ?? process.env.AGENT_DEVICE ?? "";
  const pkg = get("--package") ?? "dev.helm.mobile";
  const outDir = get("--out") ?? `/private/tmp/helm-feel-check-${Date.now()}`;
  return {
    serial,
    agentDevice,
    pkg,
    outDir,
    replayDir: get("--replay"),
    dbPath: get("--db"),
    longThreadId: get("--long-thread"),
    secondThreadId: get("--second-thread"),
    newestText: get("--newest-text"),
    maxMovePx: Number(get("--max-move-px") ?? DEFAULT_THRESHOLDS.maxMovePx),
    maxJankPct: Number(get("--max-jank-pct") ?? DEFAULT_THRESHOLDS.maxJankPct),
    record: !argv.includes("--no-record"),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function runSync(cmd: string[], timeoutMs = 20_000): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  return {
    code: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function splitCommand(cmd: string): string[] {
  // Supports both a plain binary path and a wrapper command string returned by `device_open`.
  const parts: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) parts.push(m[1] ?? m[2] ?? m[3]!);
  return parts;
}

function readWorldThreadsFromDb(dbPath: string): { longId?: string; secondId?: string; longNewest?: string; secondNewest?: string } {
  const q = (sql: string) => runSync(["sqlite3", `file:${dbPath}?mode=ro`, sql]).stdout.trim();
  const longId = q("SELECT id FROM threads WHERE title='Parcels of this week' LIMIT 1") || undefined;
  const secondId = q("SELECT id FROM threads WHERE title='Trip to Porto' LIMIT 1") || undefined;
  const newestOf = (id?: string) => {
    if (!id) return undefined;
    const raw = q(`SELECT content FROM messages WHERE thread_id='${id.replace(/'/g, "''")}' ORDER BY created_at DESC, id DESC LIMIT 1`);
    // Strip markdown prefixes so it matches rendered accessibility text.
    const firstLine = raw.split(/\r?\n/).map((l) => l.replace(/^[#>*`\-|\s]+/, "").trim()).find((l) => l.length >= 16);
    return firstLine ?? raw.slice(0, 80);
  };
  return { longId, secondId, longNewest: newestOf(longId), secondNewest: newestOf(secondId) };
}

class DeviceDriver {
  private readonly adBase: string[];
  constructor(private readonly opts: CliOptions) {
    this.adBase = splitCommand(opts.agentDevice);
  }

  ad(...args: string[]): { code: number; stdout: string; stderr: string } {
    return runSync([...this.adBase, ...args], 25_000);
  }

  adb(...args: string[]): { code: number; stdout: string; stderr: string } {
    return runSync(["adb", "-s", this.opts.serial, ...args], 15_000);
  }

  resetGfx() {
    this.adb("shell", "dumpsys", "gfxinfo", this.opts.pkg, "reset");
  }

  readAndResetGfx(stepName?: string): GfxMetrics {
    const out = this.adb("shell", "dumpsys", "gfxinfo", this.opts.pkg).stdout;
    if (stepName) writeFileSync(join(this.opts.outDir, `${stepName}.gfxinfo.txt`), out);
    this.resetGfx();
    return parseGfxInfo(out);
  }

  dumpA11y(label: string): A11yNode[] {
    // Prefer Android uiautomator dump XML for exact integer pixel bounds; fall back to agent-device snapshot --json.
    const xmlRes = this.adb("exec-out", "uiautomator", "dump", "/dev/tty");
    const xml = xmlRes.stdout;
    if (xml.includes("<node")) {
      writeFileSync(join(this.opts.outDir, `${label}.xml`), xml);
      return parseUiAutomatorXml(xml);
    }
    const snap = this.ad("snapshot", "--json", "--force-full");
    writeFileSync(join(this.opts.outDir, `${label}.json`), snap.stdout);
    return parseAgentDeviceJson(snap.stdout);
  }

  openUrl(url: string) {
    this.ad("open", this.opts.pkg, url, "--no-snapshot");
  }

  scroll(direction: "up" | "down", amount = 0.65, durationMs = 200) {
    this.ad("scroll", direction, String(amount), "--duration-ms", String(durationMs));
  }

  fling(direction: "up" | "down") {
    // `agent-device gesture fling` drives the touch gesture through the bound device session.
    this.ad("gesture", "fling", direction, "540", direction === "up" ? "1600" : "700", "900");
  }

  findTextFieldRef(): string | undefined {
    const snap = this.ad("snapshot", "-i").stdout;
    const lines = snap.split("\n").filter((l) => /text-field|edittext|textbox|message helm/i.test(l));
    const last = lines.at(-1);
    return last?.match(/@e\d+/)?.[0];
  }
}

async function runLiveWalk(opts: CliOptions): Promise<WalkVerdict> {
  if (!opts.serial) throw new Error("Missing --serial (or ANDROID_SERIAL)");
  if (!opts.agentDevice) throw new Error("Missing --agent-device (or AGENT_DEVICE)");
  mkdirSync(opts.outDir, { recursive: true });

  let longThreadId = opts.longThreadId;
  let secondThreadId = opts.secondThreadId;
  let longNewest = opts.newestText;
  let secondNewest: string | undefined;

  if (opts.dbPath) {
    const fromDb = readWorldThreadsFromDb(opts.dbPath);
    longThreadId ??= fromDb.longId;
    secondThreadId ??= fromDb.secondId;
    longNewest ??= fromDb.longNewest;
    secondNewest = fromDb.secondNewest;
  }
  if (!longThreadId || !secondThreadId) {
    throw new Error("Provide --db <world helm.db> or both --long-thread and --second-thread");
  }

  const dev = new DeviceDriver(opts);
  const steps: StepResult[] = [];
  const walkStart = Date.now();

  const recordStep = async (
    name: string,
    fn: () => Promise<Omit<StepResult, "name" | "durationMs" | "gfx"> | void>,
  ) => {
    dev.resetGfx();
    const t0 = Date.now();
    const extra = (await fn()) ?? {};
    const gfx = dev.readAndResetGfx(name);
    const durationMs = Date.now() - t0;
    const step: StepResult = { name, durationMs, gfx, ...extra };
    steps.push(step);
    const jank = `${gfx.jankyFrames}/${gfx.totalFrames} (${gfx.jankyPct.toFixed(1)}%)`;
    const move = step.anchorShift
      ? step.anchorShift.found ? ` dy=${step.anchorShift.dy}px` : " ANCHOR_LOST"
      : "";
    const open = step.openAtEnd ? (step.openAtEnd.ok ? " open=OK" : ` open=FAIL(${step.openAtEnd.reason})`) : "";
    console.log(`[feel-check] ${name}: ${durationMs}ms frames=${jank}${move}${open}`);
    return step;
  };

  if (opts.record) {
    dev.ad("record", "start", join(opts.outDir, "feel-check.mp4"), "--scope", "device", "--hide-touches");
  }

  try {
    // Warm the app onto Chats first so opening the long chat measures a real chat open.
    dev.openUrl("helm://chat");
    await sleep(1500);

    // 1. Open long chat (400 messages): must land at bottom with newest message visible.
    await recordStep("open_long_chat", async () => {
      dev.openUrl(`helm://thread/${longThreadId}`);
      await sleep(2200);
      const nodes = dev.dumpA11y("01-open-long-chat");
      return {
        openAtEnd: checkOpenedAtEnd(nodes, { newestSnippet: longNewest }),
        rawJsonError: findRawJsonError(nodes),
      };
    });

    // 2. Read up in the long chat.
    await recordStep("read_up", async () => {
      for (let i = 0; i < 3; i++) {
        dev.scroll("down", 0.65, 180);
        await sleep(350);
      }
      const nodes = dev.dumpA11y("02-read-up");
      return { rawJsonError: findRawJsonError(nodes) };
    });

    // 3. Load older messages (fast scroll up to trigger auto-load or tap "Load older messages").
    //    Marked message on screen before older load must NOT move more than 2 px after load!
    await recordStep("older_load", async () => {
      for (let i = 0; i < 6; i++) {
        dev.scroll("down", 0.78, 90);
        await sleep(200);
      }
      await sleep(600);
      const beforeNodes = dev.dumpA11y("03-older-before");
      const anchor = pickAnchorMessage(beforeNodes);
      const hasLoadButton = beforeNodes.some((n) => /load older messages/i.test(`${n.label} ${n.text}`));
      if (hasLoadButton) {
        dev.ad("press", 'label="Load older messages"');
        await sleep(2000);
      } else {
        // Auto-loading older messages: nudge up slightly and wait for older page to prepend.
        dev.scroll("down", 0.25, 160);
        await sleep(1800);
      }
      const afterNodes = dev.dumpA11y("03-older-after");
      return {
        mustNotMove: true,
        anchorShift: anchor ? measureAnchorShift(afterNodes, anchor) : undefined,
        rawJsonError: findRawJsonError(afterNodes),
        note: hasLoadButton ? "tapped Load older messages button" : "auto-load older messages",
      };
    });

    // 4. Switch to second chat & open keyboard + send prompt.
    await recordStep("send_with_keyboard", async () => {
      dev.openUrl(`helm://thread/${secondThreadId}`);
      await sleep(1800);
      const openNodes = dev.dumpA11y("04-second-chat-open");
      const openAtEnd = checkOpenedAtEnd(openNodes, { newestSnippet: secondNewest });
      const fieldRef = dev.findTextFieldRef();
      if (fieldRef) {
        dev.ad("fill", fieldRef, "give me a short list");
        await sleep(500);
        dev.ad("press", 'label="Send message"');
      } else {
        dev.ad("press", 'label="Message Helm…"');
        await sleep(500);
        dev.ad("type", "give me a short list");
        await sleep(300);
        dev.ad("press", 'label="Send message"');
      }
      await sleep(1200);
      const afterSend = dev.dumpA11y("04-after-send");
      return { openAtEnd, rawJsonError: findRawJsonError(afterSend) };
    });

    // 5. Stream at the end: stay at bottom for ~3.5s while the slow AI streams.
    await recordStep("stream_at_end", async () => {
      await sleep(3500);
      const nodes = dev.dumpA11y("05-stream-at-end");
      return { rawJsonError: findRawJsonError(nodes) };
    });

    // 6. Stream while reading: scroll up away from bottom; marked message must not move while stream continues.
    let readingAnchor: AnchorRef | undefined;
    await recordStep("stream_while_reading", async () => {
      dev.scroll("down", 0.45, 220);
      await sleep(500);
      const beforeNodes = dev.dumpA11y("06-stream-reading-before");
      readingAnchor = pickAnchorMessage(beforeNodes);
      await sleep(3000);
      const afterNodes = dev.dumpA11y("06-stream-reading-after");
      return {
        mustNotMove: true,
        anchorShift: readingAnchor ? measureAnchorShift(afterNodes, readingAnchor) : undefined,
        rawJsonError: findRawJsonError(afterNodes),
      };
    });

    // 7. Stream finish: wait for the turn to end; marked message must not jump when "Working" disappears.
    await recordStep("stream_end", async () => {
      const beforeNodes = dev.dumpA11y("07-stream-end-before");
      const anchor = readingAnchor ?? pickAnchorMessage(beforeNodes);
      const deadline = Date.now() + 9_500;
      let afterNodes = beforeNodes;
      while (Date.now() < deadline) {
        await sleep(1200);
        afterNodes = dev.dumpA11y("07-stream-end-after");
        const stillWorking = afterNodes.some((n) => /working|cancel run|stop/i.test(`${n.label} ${n.text}`));
        if (!stillWorking) break;
      }
      return {
        mustNotMove: true,
        anchorShift: anchor ? measureAnchorShift(afterNodes, anchor) : undefined,
        rawJsonError: findRawJsonError(afterNodes),
      };
    });

    // 8. Switch chats + trigger a background stream, then jump to Chats list.
    await recordStep("switch_chats", async () => {
      const fieldRef = dev.findTextFieldRef();
      if (fieldRef) {
        dev.ad("fill", fieldRef, "short list please");
        await sleep(300);
        dev.ad("press", 'label="Send message"');
        await sleep(600);
      }
      dev.openUrl("helm://chat");
      await sleep(1200);
      const nodes = dev.dumpA11y("08-chats-list");
      return { rawJsonError: findRawJsonError(nodes) };
    });

    // 9. Fling the 120-chat list while streaming runs in the background.
    await recordStep("list_while_streaming", async () => {
      dev.scroll("up", 0.75, 130);
      await sleep(700);
      dev.scroll("up", 0.75, 130);
      await sleep(700);
      dev.scroll("down", 0.75, 130);
      await sleep(700);
      const nodes = dev.dumpA11y("09-list-after-fling");
      return { rawJsonError: findRawJsonError(nodes) };
    });
  } finally {
    if (opts.record) {
      dev.ad("record", "stop", join(opts.outDir, "feel-check.mp4"), "--hide-touches");
    }
  }

  const manifest: RecordedWalkManifest = {
    newestLong: longNewest,
    newestSecond: secondNewest,
    steps: [
      { name: "open_long_chat", gfxFile: "open_long_chat.gfxinfo.txt", treeFile: "01-open-long-chat.xml", checkOpenAtEnd: "long" },
      { name: "read_up", gfxFile: "read_up.gfxinfo.txt", treeFile: "02-read-up.xml" },
      { name: "older_load", gfxFile: "older_load.gfxinfo.txt", beforeTreeFile: "03-older-before.xml", afterTreeFile: "03-older-after.xml", mustNotMove: true },
      { name: "send_with_keyboard", gfxFile: "send_with_keyboard.gfxinfo.txt", treeFile: "04-second-chat-open.xml", checkOpenAtEnd: "second" },
      { name: "stream_at_end", gfxFile: "stream_at_end.gfxinfo.txt", treeFile: "05-stream-at-end.xml" },
      { name: "stream_while_reading", gfxFile: "stream_while_reading.gfxinfo.txt", beforeTreeFile: "06-stream-reading-before.xml", afterTreeFile: "06-stream-reading-after.xml", mustNotMove: true },
      { name: "stream_end", gfxFile: "stream_end.gfxinfo.txt", beforeTreeFile: "07-stream-end-before.xml", afterTreeFile: "07-stream-end-after.xml", mustNotMove: true },
      { name: "switch_chats", gfxFile: "switch_chats.gfxinfo.txt", treeFile: "08-chats-list.xml" },
      { name: "list_while_streaming", gfxFile: "list_while_streaming.gfxinfo.txt", treeFile: "09-list-after-fling.xml" },
    ],
  };
  writeFileSync(join(opts.outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const verdict = evaluateWalk(steps, {
    maxMovePx: opts.maxMovePx,
    maxJankPct: opts.maxJankPct,
    minFramesForJank: DEFAULT_THRESHOLDS.minFramesForJank,
  });
  const wallMs = Date.now() - walkStart;
  writeFileSync(join(opts.outDir, "report.json"), JSON.stringify({ ...verdict, wallMs }, null, 2));

  console.log(`\n=== feel-check ${verdict.passed ? "PASS" : "FAIL"} (${(wallMs / 1000).toFixed(1)}s) ===`);
  if (!verdict.passed) {
    for (const f of verdict.failures) {
      console.log(`  FAIL [${f.step}] (${f.rule}): ${f.detail}`);
    }
  }
  console.log(`Report: ${join(opts.outDir, "report.json")}`);
  return verdict;
}

export interface RecordedWalkManifest {
  newestLong?: string;
  newestSecond?: string;
  steps: {
    name: string;
    durationMs?: number;
    gfxFile: string;
    treeFile?: string;
    beforeTreeFile?: string;
    afterTreeFile?: string;
    checkOpenAtEnd?: "long" | "second";
    mustNotMove?: boolean;
  }[];
}

/** Replays a folder of recorded accessibility trees and `dumpsys gfxinfo` dumps through the exact same evaluator. */
export function replayRecordedWalk(
  dir: string,
  thresholds: FeelThresholds = DEFAULT_THRESHOLDS,
): WalkVerdict {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as RecordedWalkManifest;
  const readTree = (file?: string): A11yNode[] => {
    if (!file) return [];
    const full = join(dir, file);
    if (!existsSync(full)) return [];
    return parseAccessibilityTree(readFileSync(full, "utf8"));
  };
  const steps: StepResult[] = manifest.steps.map((spec) => {
    const gfxRaw = existsSync(join(dir, spec.gfxFile)) ? readFileSync(join(dir, spec.gfxFile), "utf8") : "";
    const gfx = parseGfxInfo(gfxRaw);
    const tree = readTree(spec.treeFile);
    const before = readTree(spec.beforeTreeFile);
    const after = readTree(spec.afterTreeFile);
    const inspectNodes = after.length ? after : tree;
    const anchor = spec.mustNotMove && before.length ? pickAnchorMessage(before) : undefined;
    const anchorShift = anchor ? measureAnchorShift(after, anchor) : undefined;
    const openAtEnd = spec.checkOpenAtEnd
      ? checkOpenedAtEnd(tree, {
          newestSnippet: spec.checkOpenAtEnd === "long" ? manifest.newestLong : manifest.newestSecond,
        })
      : undefined;
    return {
      name: spec.name,
      durationMs: spec.durationMs ?? 0,
      gfx,
      mustNotMove: spec.mustNotMove,
      anchorShift,
      openAtEnd,
      rawJsonError: findRawJsonError(inspectNodes),
    };
  });
  return evaluateWalk(steps, thresholds);
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  const verdict = opts.replayDir
    ? replayRecordedWalk(opts.replayDir, {
        maxMovePx: opts.maxMovePx,
        maxJankPct: opts.maxJankPct,
        minFramesForJank: DEFAULT_THRESHOLDS.minFramesForJank,
      })
    : await runLiveWalk(opts);
  if (opts.replayDir) {
    console.log(`=== feel-check replay ${verdict.passed ? "PASS" : "FAIL"} (${verdict.steps.length} steps) ===`);
    for (const f of verdict.failures) {
      console.log(`  FAIL [${f.step}] (${f.rule}): ${f.detail}`);
    }
  }
  process.exit(verdict.passed ? 0 : 1);
}
