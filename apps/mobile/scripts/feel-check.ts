#!/usr/bin/env bun
/**
 * Repeatable Android feel check for Helm mobile, driven exclusively through `agent-device`
 * (works on real Simlock phones with zero `adb` or `uiautomator`).
 *
 * Walks through a made-up Helm (120 chats, one with 400 messages, slow streaming AI):
 *   1. open_long_chat       — opens the 400-message chat; checks newest message is visible & no "Latest" jump pill
 *   2. read_up              — scrolls up into history and records frame health
 *   3. older_load           — scrolls near the top / triggers older load; marked message must move <= 2 px
 *   4. send_with_keyboard   — switches to second chat, opens keyboard, sends a prompt
 *   5. stream_at_end        — watches live streaming at the bottom; checks late frames <= 5%
 *   6. stream_while_reading — scrolls up while streaming; marked message must move <= 2 px & late frames <= 5%
 *   7. stream_end           — waits for the streaming answer to finish; marked message must move <= 2 px & late frames <= 5%
 *   8. switch_chats         — triggers a background stream and switches back to the Chats list
 *   9. list_while_streaming — flings the 120-chat list while streaming; checks late frames <= 5%
 *
 * Fails (exit code 1) when:
 *   - a chat does not open at the end (newest message missing or "Latest" button already shown),
 *   - a marked message moves more than 2 px (or disappears) during a step that must not move,
 *   - more than 5% of frames are late (`agent-device perf frames --json`), or
 *   - raw JSON appears as an error on screen.
 *
 * Usage:
 *   bun apps/mobile/scripts/feel-check.ts \
 *     --agent-device /path/to/agent-device \
 *     --db /private/tmp/helm-home-XXXX/world-XXXX/helm.db \
 *     --runs 3 \
 *     --out /tmp/helm-resume/mobile/before-real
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
  kind: string;
  role: string;
  text: string;
  label: string;
  bundleId?: string;
  bounds: Bounds;
  clickable: boolean;
  scrollable: boolean;
  editable: boolean;
  visible: boolean;
}

export interface FrameMetrics {
  available: boolean;
  totalFrames: number;
  droppedFrames: number;
  droppedPct: number;
  frameDeadlineMs?: number;
  refreshRateHz?: number;
  worstFrameMs?: number;
  sampleWindowMs?: number;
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
  frames: FrameMetrics;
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

export interface MedianStepSummary {
  name: string;
  runs: number;
  durationMs: number;
  totalFrames: number;
  droppedFrames: number;
  droppedPct: number;
  worstFrameMs?: number;
  anchorDy?: number;
  anchorLostRuns: number;
  openAtEndFailRuns: number;
  rawJsonErrorRuns: number;
  passed: boolean;
}

export interface MultiRunSummary {
  runs: number;
  passed: boolean;
  thresholds: FeelThresholds;
  steps: MedianStepSummary[];
  verdicts: WalkVerdict[];
}

export const DEFAULT_THRESHOLDS: FeelThresholds = {
  maxMovePx: 2,
  maxJankPct: 5,
  minFramesForJank: 8,
};

/* ------------------------------------------------------------------------ */
/* Pure parsers & evaluators (unit-tested with recorded real-phone trees)   */
/* ------------------------------------------------------------------------ */

function rectToBounds(raw: unknown): Bounds | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.left === "number" && typeof r.top === "number" && typeof r.right === "number" && typeof r.bottom === "number") {
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }
  if (typeof r.x === "number" && typeof r.y === "number" && typeof r.width === "number" && typeof r.height === "number") {
    return { left: Math.round(r.x), top: Math.round(r.y), right: Math.round(r.x + r.width), bottom: Math.round(r.y + r.height) };
  }
  return undefined;
}

/**
 * Extracts JSON from `agent-device` stdout (tolerating update notices or warning lines printed
 * before the JSON payload).
 */
export function extractJsonPayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

/**
 * Parses `agent-device snapshot --json` (or `--raw --json`) into normalized app-only `A11yNode[]`,
 * filtering out Android system bar / SystemUI nodes so anchors only come from the app under test.
 */
export function parseAgentDeviceSnapshot(raw: string, pkg?: string): A11yNode[] {
  const parsed = extractJsonPayload(raw);
  if (!parsed) return [];
  const nodes: A11yNode[] = [];
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    const obj = item as Record<string, unknown>;
    if (obj.systemBar) return;
    const bundleId = typeof obj.bundleId === "string" ? obj.bundleId : undefined;
    if (bundleId === "com.android.systemui") return;
    if (pkg && bundleId && bundleId !== pkg) return;

    const bounds = rectToBounds(obj.rect ?? obj.bounds ?? obj.frame);
    const visible = obj.visibleToUser !== false;
    const text = typeof obj.text === "string" ? obj.text : typeof obj.value === "string" ? obj.value : "";
    const label = typeof obj.label === "string" ? obj.label : typeof obj.contentDesc === "string" ? obj.contentDesc : "";
    const role = typeof obj.type === "string" ? obj.type : typeof obj.role === "string" ? obj.role : typeof obj.className === "string" ? obj.className : "";
    const kind = typeof obj.kind === "string" ? obj.kind : "";
    const ref = typeof obj.ref === "string" ? (obj.ref.startsWith("@") ? obj.ref : `@${obj.ref}`) : undefined;
    if (bounds && visible && bounds.right > bounds.left && bounds.bottom > bounds.top && (text || label || role || kind)) {
      nodes.push({
        ref,
        kind,
        role,
        text,
        label,
        bundleId,
        bounds,
        clickable: Boolean(obj.clickable ?? obj.hittable ?? (kind === "button")),
        scrollable: Boolean(obj.scrollable ?? (kind === "scroll-area")),
        editable: Boolean(obj.editable ?? (kind === "text-field")),
        visible,
      });
    }
    for (const key of ["data", "nodes", "children", "elements", "tree"]) {
      if (obj[key]) visit(obj[key]);
    }
  };
  visit(parsed);
  return nodes;
}

/** Parses `agent-device perf frames --json` output into structured frame metrics. */
export function parsePerfFrames(raw: string): FrameMetrics {
  const parsed = extractJsonPayload(raw) as {
    data?: {
      metrics?: {
        fps?: {
          available?: boolean;
          totalFrameCount?: number;
          droppedFrameCount?: number;
          droppedFramePercent?: number;
          frameDeadlineMs?: number;
          refreshRateHz?: number;
          sampleWindowMs?: number;
          worstWindows?: { worstFrameMs?: number }[];
        };
      };
    };
  } | undefined;
  const fps = parsed?.data?.metrics?.fps;
  if (!fps) {
    return { available: false, totalFrames: 0, droppedFrames: 0, droppedPct: 0 };
  }
  const totalFrames = Number(fps.totalFrameCount ?? 0);
  const droppedFrames = Number(fps.droppedFrameCount ?? 0);
  const droppedPct = typeof fps.droppedFramePercent === "number"
    ? fps.droppedFramePercent
    : (totalFrames > 0 ? Number(((droppedFrames / totalFrames) * 100).toFixed(2)) : 0);
  const worstFrameMs = fps.worstWindows?.reduce<number | undefined>(
    (max, w) => (typeof w.worstFrameMs === "number" && (max === undefined || w.worstFrameMs > max) ? w.worstFrameMs : max),
    undefined,
  );
  return {
    available: fps.available !== false,
    totalFrames,
    droppedFrames,
    droppedPct,
    frameDeadlineMs: typeof fps.frameDeadlineMs === "number" ? fps.frameDeadlineMs : undefined,
    refreshRateHz: typeof fps.refreshRateHz === "number" ? fps.refreshRateHz : undefined,
    worstFrameMs,
    sampleWindowMs: typeof fps.sampleWindowMs === "number" ? fps.sampleWindowMs : undefined,
  };
}

const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const nodeText = (n: A11yNode) => normalize(n.text || n.label);

const CHROME_RE = /^(load older messages|loading…|jump to latest|↓\s*latest|latest|beginning of conversation|message helm|steer helm|wait until|working|stop|copy|copy message|copied|send message|send now|send|try again|chats|chat|board|apps|helm|attach|attach photos or files|dictate|auto|back|chat actions)$/i;

/** Infers the feed's vertical viewport from the inner `scroll-area` (or overall bounds). */
export function inferFeedBand(nodes: readonly A11yNode[]): { top: number; bottom: number; height: number } {
  let maxBottom = 0;
  const scrollAreas: A11yNode[] = [];
  for (const n of nodes) {
    if (n.bounds.bottom > maxBottom) maxBottom = n.bounds.bottom;
    if (n.kind === "scroll-area" || n.scrollable) scrollAreas.push(n);
  }
  const screenHeight = maxBottom > 400 ? maxBottom : 2340;
  // Prefer the inner feed scroll-area (starts below header and ends above composer).
  const feed = scrollAreas
    .filter((n) => n.bounds.top >= 150 && (n.bounds.bottom - n.bounds.top) >= screenHeight * 0.4)
    .sort((a, b) => (b.bounds.bottom - b.bounds.top) - (a.bounds.bottom - a.bounds.top))[0];
  if (feed) {
    return {
      top: feed.bounds.top + 80,
      bottom: feed.bounds.bottom - 80,
      height: screenHeight,
    };
  }
  return { top: screenHeight * 0.16, bottom: screenHeight * 0.78, height: screenHeight };
}

/**
 * Picks a distinct visible message text node near the vertical middle of the feed so we can
 * verify its pixel `bounds.top` before and after a step that must not shift the reader.
 */
export function pickAnchorMessage(nodes: readonly A11yNode[]): AnchorRef | undefined {
  const band = inferFeedBand(nodes);
  const targetY = (band.top + band.bottom) / 2;
  const freq = new Map<string, number>();
  for (const n of nodes) {
    const t = nodeText(n);
    if (t.length >= 20) freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  let best: { node: A11yNode; text: string; score: number } | undefined;
  for (const n of nodes) {
    if (n.kind === "group" || n.kind === "scroll-area" || n.kind === "button" || n.editable) continue;
    const text = nodeText(n);
    if (text.length < 24 || CHROME_RE.test(text)) continue;
    if (/^\d{1,2}:\d{2}/.test(text) && text.length < 36) continue;
    if (n.bounds.top < band.top || n.bounds.bottom > band.bottom) continue;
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
    if (n.kind === "group" || n.kind === "scroll-area") continue;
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

/** Strips markdown / numbered-list markers and picks the END line of a message so open-at-end matches long replies. */
export function extractVisibleSnippet(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]!
      .replace(/^\s*(?:\d+\.\s+|[-*+]\s+|#+\s+|>\s*|```.*|\|\s*)/, "")
      .replace(/\*\*|__|`/g, "")
      .trim();
    if (cleaned.length >= 16 && !/^[-|:\s]+$/.test(cleaned)) {
      return cleaned;
    }
  }
  return normalize(markdown).slice(-80);
}

/** Checks that opening a chat lands at the newest message (its visible end) with no "Latest" jump pill visible. */
export function checkOpenedAtEnd(
  nodes: readonly A11yNode[],
  options: { newestSnippet?: string } = {},
): OpenAtEndCheck {
  const hasJumpLatest = nodes.some((n) => {
    const combined = `${n.label} ${n.text}`;
    return /jump to latest|↓\s*latest/i.test(combined);
  });
  const snippet = options.newestSnippet ? normalize(options.newestSnippet) : undefined;
  let newestVisible = true;
  if (snippet && snippet.length >= 8) {
    const len = Math.min(36, snippet.length);
    const tailProbe = snippet.slice(-len).toLowerCase();
    const headProbe = snippet.slice(0, len).toLowerCase();
    newestVisible = nodes.some((n) => {
      const lower = nodeText(n).toLowerCase();
      return lower.includes(tailProbe) || lower.includes(headProbe);
    });
  }
  const reasons: string[] = [];
  if (hasJumpLatest) reasons.push('"Latest" jump button is already visible on open');
  if (!newestVisible) reasons.push(`newest message end ("…${snippet?.slice(-40)}") is not visible on open`);
  return {
    ok: reasons.length === 0,
    hasJumpLatest,
    newestVisible,
    newestSnippet: snippet?.slice(-60),
    ...(reasons.length ? { reason: reasons.join("; ") } : {}),
  };
}

/** Finds the composer text-field ref from a parsed snapshot. */
export function findComposerFieldRef(nodes: readonly A11yNode[]): string | undefined {
  const fields = nodes.filter((n) => n.ref && (n.editable || n.kind === "text-field" || /edittext/i.test(n.role)));
  // Composer is at the bottom of the screen.
  fields.sort((a, b) => b.bounds.top - a.bounds.top);
  return fields[0]?.ref;
}

/**
 * Finds the Send button ref from a parsed snapshot.
 * Supports the new app ("Send" / "Send now") as well as the old app ("Send message" / "Send").
 */
export function findSendButtonRef(nodes: readonly A11yNode[]): { ref?: string; label?: string } | undefined {
  const candidates = nodes.filter((n) => {
    if (!n.ref) return false;
    const text = normalize(n.label || n.text);
    return /^(send|send now|send message)$/i.test(text);
  });
  if (candidates.length === 0) return undefined;
  // Prefer buttons near the composer (bottom of screen).
  candidates.sort((a, b) => b.bounds.top - a.bounds.top);
  const best = candidates[0]!;
  return { ref: best.ref, label: normalize(best.label || best.text) };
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
    if (step.frames.totalFrames >= thresholds.minFramesForJank && step.frames.droppedPct > thresholds.maxJankPct) {
      failures.push({
        step: step.name,
        rule: "frame_jank",
        detail: `${step.frames.droppedFrames}/${step.frames.totalFrames} frames late (${step.frames.droppedPct.toFixed(1)}% > ${thresholds.maxJankPct}%, worst=${step.frames.worstFrameMs ?? "?"}ms)`,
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

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(2));
}

/** Aggregates N walk runs by computing the median per step. */
export function summarizeMultiRun(
  verdicts: WalkVerdict[],
  thresholds: FeelThresholds = DEFAULT_THRESHOLDS,
): MultiRunSummary {
  const stepNames: string[] = [];
  for (const v of verdicts) {
    for (const s of v.steps) {
      if (!stepNames.includes(s.name)) stepNames.push(s.name);
    }
  }
  const steps: MedianStepSummary[] = stepNames.map((name) => {
    const samples = verdicts.map((v) => v.steps.find((s) => s.name === name)).filter((s): s is StepResult => Boolean(s));
    const totalFrames = Math.round(median(samples.map((s) => s.frames.totalFrames)));
    const droppedFrames = Math.round(median(samples.map((s) => s.frames.droppedFrames)));
    const droppedPct = Number(median(samples.map((s) => s.frames.droppedPct)).toFixed(1));
    const worstValues = samples.map((s) => s.frames.worstFrameMs).filter((n): n is number => typeof n === "number");
    const worstFrameMs = worstValues.length ? Number(median(worstValues).toFixed(1)) : undefined;
    const dys = samples
      .map((s) => (s.anchorShift?.found ? s.anchorShift.dy : undefined))
      .filter((n): n is number => typeof n === "number");
    const anchorDy = dys.length ? Math.round(median(dys)) : undefined;
    const anchorLostRuns = samples.filter((s) => s.mustNotMove && s.anchorShift && !s.anchorShift.found).length;
    const openAtEndFailRuns = samples.filter((s) => s.openAtEnd && !s.openAtEnd.ok).length;
    const rawJsonErrorRuns = samples.filter((s) => Boolean(s.rawJsonError)).length;
    const mustNotMove = samples.some((s) => s.mustNotMove);

    const passed = openAtEndFailRuns === 0
      && rawJsonErrorRuns === 0
      && anchorLostRuns === 0
      && (!mustNotMove || anchorDy === undefined || Math.abs(anchorDy) <= thresholds.maxMovePx)
      && (totalFrames < thresholds.minFramesForJank || droppedPct <= thresholds.maxJankPct);

    return {
      name,
      runs: samples.length,
      durationMs: Math.round(median(samples.map((s) => s.durationMs))),
      totalFrames,
      droppedFrames,
      droppedPct,
      worstFrameMs,
      anchorDy,
      anchorLostRuns,
      openAtEndFailRuns,
      rawJsonErrorRuns,
      passed,
    };
  });
  return {
    runs: verdicts.length,
    passed: steps.every((s) => s.passed),
    thresholds,
    steps,
    verdicts,
  };
}

export function formatSummaryMarkdown(summary: MultiRunSummary, title = "Feel Check Summary"): string {
  const lines = [
    `# ${title}`,
    "",
    `Result: **${summary.passed ? "PASS" : "FAIL"}** (median of ${summary.runs} run${summary.runs === 1 ? "" : "s"}, thresholds: max move ±${summary.thresholds.maxMovePx} px, max late frames ${summary.thresholds.maxJankPct}%)`,
    "",
    "| Step | Median ms | Frames (late / total) | Late % | Worst ms | Anchor shift | Open at end | Status |",
    "|---|---:|---:|---:|---:|---|---|---|",
  ];
  for (const s of summary.steps) {
    const move = s.anchorLostRuns > 0
      ? `LOST (${s.anchorLostRuns}/${s.runs})`
      : s.anchorDy !== undefined
        ? `${s.anchorDy >= 0 ? "+" : ""}${s.anchorDy} px`
        : "—";
    const open = s.openAtEndFailRuns > 0 ? `FAIL (${s.openAtEndFailRuns}/${s.runs})` : (s.name === "open_long_chat" || s.name === "send_with_keyboard" ? "OK" : "—");
    lines.push(
      `| ${s.name} | ${s.durationMs} | ${s.droppedFrames}/${s.totalFrames} | ${s.droppedPct.toFixed(1)}% | ${s.worstFrameMs ?? "—"} | ${move} | ${open} | ${s.passed ? "PASS" : "FAIL"} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/* ------------------------------------------------------------------------ */
/* SQLite helper (`thread_messages`, read-only)                             */
/* ------------------------------------------------------------------------ */

function runSync(cmd: string[], timeoutMs = 25_000, cwd?: string): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs, ...(cwd ? { cwd } : {}) });
  return {
    code: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

export function readWorldThreadsFromDb(
  dbPath: string,
  options: { longTitle?: string; secondTitle?: string } = {},
): { longId?: string; secondId?: string; longNewest?: string; secondNewest?: string } {
  const longTitle = (options.longTitle ?? "Parcels of this week").replace(/'/g, "''");
  const secondTitle = (options.secondTitle ?? "Trip to Porto").replace(/'/g, "''");
  const q = (sql: string) => runSync(["sqlite3", `file:${dbPath}?mode=ro`, sql]).stdout.trim();
  const longId = q(`SELECT id FROM threads WHERE title='${longTitle}' LIMIT 1`) || undefined;
  const secondId = q(`SELECT id FROM threads WHERE title='${secondTitle}' LIMIT 1`) || undefined;
  const newestOf = (id?: string) => {
    if (!id) return undefined;
    const raw = q(
      `SELECT content FROM thread_messages WHERE thread_id='${id.replace(/'/g, "''")}' ORDER BY created_at DESC, id DESC LIMIT 1`,
    );
    return raw ? extractVisibleSnippet(raw) : undefined;
  };
  return { longId, secondId, longNewest: newestOf(longId), secondNewest: newestOf(secondId) };
}

/* ------------------------------------------------------------------------ */
/* Live device driver (100% agent-device — zero adb, zero uiautomator)      */
/* ------------------------------------------------------------------------ */

interface CliOptions {
  agentDevice: string;
  pkg: string;
  outDir: string;
  replayDir?: string;
  dbPath?: string;
  longThreadId?: string;
  secondThreadId?: string;
  longTitle?: string;
  secondTitle?: string;
  newestText?: string;
  runs: number;
  maxMovePx: number;
  maxJankPct: number;
  record: boolean;
  screenshots: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  return {
    agentDevice: get("--agent-device") ?? process.env.AGENT_DEVICE ?? "",
    pkg: get("--package") ?? "dev.helm.mobile",
    outDir: get("--out") ?? `/private/tmp/helm-feel-check-${Date.now()}`,
    replayDir: get("--replay"),
    dbPath: get("--db"),
    longThreadId: get("--long-thread"),
    secondThreadId: get("--second-thread"),
    longTitle: get("--long-title"),
    secondTitle: get("--second-title"),
    newestText: get("--newest-text"),
    runs: Math.max(1, Number(get("--runs") ?? 1)),
    maxMovePx: Number(get("--max-move-px") ?? DEFAULT_THRESHOLDS.maxMovePx),
    maxJankPct: Number(get("--max-jank-pct") ?? DEFAULT_THRESHOLDS.maxJankPct),
    record: argv.includes("--record"),
    screenshots: argv.includes("--screenshots"),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function splitCommand(cmd: string): string[] {
  const parts: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) parts.push(m[1] ?? m[2] ?? m[3]!);
  return parts;
}

class AgentDeviceDriver {
  private readonly adBase: string[];
  constructor(private readonly opts: Pick<CliOptions, "agentDevice" | "pkg">, private readonly runDir: string) {
    this.adBase = splitCommand(opts.agentDevice);
  }

  ad(...args: string[]): { code: number; stdout: string; stderr: string } {
    const timeout = args[0] === "record" ? 60_000 : 30_000;
    return runSync([...this.adBase, ...args], timeout, this.runDir);
  }

  resetFrames() {
    this.ad("perf", "frames", "--json");
  }

  readFrames(stepName: string): FrameMetrics {
    const res = this.ad("perf", "frames", "--json");
    writeFileSync(join(this.runDir, `${stepName}.frames.json`), res.stdout);
    return parsePerfFrames(res.stdout);
  }

  snapshot(label: string): A11yNode[] {
    let res = this.ad("snapshot", "--json", "--force-full");
    let nodes = parseAgentDeviceSnapshot(res.stdout, this.opts.pkg);
    if (nodes.length === 0) {
      res = this.ad("snapshot", "--raw", "--json", "--force-full");
      nodes = parseAgentDeviceSnapshot(res.stdout, this.opts.pkg);
    }
    writeFileSync(join(this.runDir, `${label}.json`), res.stdout);
    return nodes;
  }

  screenshot(name: string) {
    this.ad("screenshot", join(this.runDir, `${name}.png`));
  }

  openUrl(url: string) {
    this.ad("open", this.opts.pkg, url, "--no-snapshot");
  }

  scroll(direction: "up" | "down", amount = 0.65, durationMs = 200) {
    this.ad("scroll", direction, String(amount), "--duration-ms", String(durationMs));
  }

  dismissKeyboard() {
    const r = this.ad("keyboard", "dismiss");
    if (r.code !== 0) this.ad("back");
  }

  tapSend(nodes: readonly A11yNode[]): boolean {
    const send = findSendButtonRef(nodes);
    if (send?.ref) {
      const r = this.ad("press", send.ref);
      if (r.code === 0) return true;
    }
    return false;
  }

  /** Types `text` into the composer and sends it, dismissing the keyboard first only if it occluded Send (old app). */
  async fillAndSend(openNodes: readonly A11yNode[], text: string, prefix: string, takeShot: boolean): Promise<{ sent: boolean; keyboardOccludedSend: boolean }> {
    const fieldRef = findComposerFieldRef(openNodes);
    if (fieldRef) {
      this.ad("fill", fieldRef, text);
    } else {
      this.ad("press", 'label="Message Helm…"');
      await sleep(350);
      this.ad("type", text);
    }
    await sleep(450);
    if (takeShot) this.screenshot(`${prefix}-keyboard-filled`);
    const afterFill = this.snapshot(`${prefix}-after-fill`);
    if (this.tapSend(afterFill)) {
      return { sent: true, keyboardOccludedSend: false };
    }
    // Old app bug: keyboard covers the composer/Send button — dismiss keyboard so Send becomes reachable.
    this.dismissKeyboard();
    await sleep(500);
    const afterDismiss = this.snapshot(`${prefix}-after-dismiss`);
    if (this.tapSend(afterDismiss)) {
      return { sent: true, keyboardOccludedSend: true };
    }
    for (const label of ["Send", "Send now", "Send message"]) {
      const r = this.ad("press", `label="${label}"`);
      if (r.code === 0) return { sent: true, keyboardOccludedSend: true };
    }
    return { sent: false, keyboardOccludedSend: true };
  }
}

async function runSingleWalk(
  opts: CliOptions,
  runDir: string,
  ids: { longId: string; secondId: string; longNewest?: string; secondNewest?: string },
  recordVideo: boolean,
): Promise<WalkVerdict> {
  mkdirSync(runDir, { recursive: true });
  const dev = new AgentDeviceDriver(opts, runDir);
  const steps: StepResult[] = [];
  const walkStart = Date.now();

  const recordStep = async (
    name: string,
    fn: () => Promise<Omit<StepResult, "name" | "durationMs" | "frames"> | void>,
  ) => {
    dev.resetFrames();
    const t0 = Date.now();
    const extra = (await fn()) ?? {};
    const frames = dev.readFrames(name);
    const durationMs = Date.now() - t0;
    const step: StepResult = { name, durationMs, frames, ...extra };
    steps.push(step);
    const jank = `${frames.droppedFrames}/${frames.totalFrames} (${frames.droppedPct.toFixed(1)}%)`;
    const move = step.anchorShift
      ? step.anchorShift.found ? ` dy=${step.anchorShift.dy}px` : " ANCHOR_LOST"
      : "";
    const open = step.openAtEnd ? (step.openAtEnd.ok ? " open=OK" : ` open=FAIL(${step.openAtEnd.reason})`) : "";
    console.log(`[feel-check] ${name}: ${durationMs}ms frames=${jank}${move}${open}`);
    return step;
  };

  if (recordVideo) {
    const recStart = dev.ad("record", "start", join(runDir, "feel-check.mp4"), "--scope", "device", "--hide-touches");
    if (recStart.code !== 0) console.warn(`[feel-check] record start warning: ${recStart.stderr || recStart.stdout}`);
  }

  try {
    // Relaunch cleanly on each run so session scroll memory from a prior run does not affect open-at-end.
    dev.ad("open", opts.pkg, "--relaunch", "--no-snapshot");
    await sleep(1600);
    // Start on Chats list so opening the 400-message chat measures a real chat open.
    dev.openUrl("helm://chat");
    await sleep(1400);
    if (opts.screenshots) dev.screenshot("00-chats-list");

    // 1. Open long chat (400 messages): must land at bottom with newest message visible.
    await recordStep("open_long_chat", async () => {
      dev.openUrl(`helm://thread/${ids.longId}`);
      await sleep(2200);
      const nodes = dev.snapshot("01-open-long-chat");
      if (opts.screenshots) dev.screenshot("01-open-long-chat");
      return {
        openAtEnd: checkOpenedAtEnd(nodes, { newestSnippet: ids.longNewest }),
        rawJsonError: findRawJsonError(nodes),
      };
    });

    // 2. Read up in the long chat (scroll up = viewport moves toward older messages).
    await recordStep("read_up", async () => {
      for (let i = 0; i < 2; i++) {
        dev.scroll("up", 0.72, 160);
        await sleep(250);
      }
      const nodes = dev.snapshot("02-read-up");
      return { rawJsonError: findRawJsonError(nodes) };
    });

    // 3. Load older messages: scroll near top to trigger auto-load, record anchor, wait for prepend without moving, check <= 2 px.
    await recordStep("older_load", async () => {
      for (let i = 0; i < 5; i++) {
        dev.scroll("up", 0.8, 90);
        await sleep(160);
      }
      await sleep(200);
      const beforeNodes = dev.snapshot("03-older-before");
      const anchor = pickAnchorMessage(beforeNodes);
      const loadBtn = beforeNodes.find((n) => n.ref && /load older messages/i.test(`${n.label} ${n.text}`));
      if (loadBtn?.ref) {
        dev.ad("press", loadBtn.ref);
        await sleep(1800);
      } else {
        // Wait for automatic older-history prepend to settle without injecting another scroll after recording `beforeNodes`.
        await sleep(1800);
      }
      const afterNodes = dev.snapshot("03-older-after");
      if (opts.screenshots) dev.screenshot("03-older-after");
      return {
        mustNotMove: true,
        anchorShift: anchor ? measureAnchorShift(afterNodes, anchor) : undefined,
        rawJsonError: findRawJsonError(afterNodes),
        note: loadBtn ? "tapped Load older messages button" : "auto-load older messages",
      };
    });

    // 4. Switch to second chat, open keyboard, and send a short prompt.
    await recordStep("send_with_keyboard", async () => {
      dev.openUrl(`helm://thread/${ids.secondId}`);
      await sleep(1600);
      const openNodes = dev.snapshot("04-second-chat-open");
      const openAtEnd = checkOpenedAtEnd(openNodes, { newestSnippet: ids.secondNewest });
      const { sent, keyboardOccludedSend } = await dev.fillAndSend(openNodes, "give me a short list", "04", opts.screenshots);
      await sleep(800);
      const afterSend = dev.snapshot("04-after-send");
      return {
        openAtEnd,
        rawJsonError: findRawJsonError(afterSend),
        note: !sent ? "send button unreachable" : keyboardOccludedSend ? "keyboard covered Send (dismissed to send)" : "sent with keyboard open",
      };
    });

    // 5. Stream at the end: follow live stream at bottom for ~1.8s so the stream stays active into step 6.
    const isWorkingNodes = (nodes: readonly A11yNode[]) =>
      nodes.some((n) => /working|cancel run|\bstop\b|steer helm|▍/i.test(`${n.label} ${n.text}`));

    let streamAtEndNodes: A11yNode[] = [];
    await recordStep("stream_at_end", async () => {
      await sleep(1800);
      streamAtEndNodes = dev.snapshot("05-stream-at-end");
      if (opts.screenshots) dev.screenshot("05-stream-at-end");
      const hasVisibleMessage = pickAnchorMessage(streamAtEndNodes) !== undefined;
      return {
        rawJsonError: findRawJsonError(streamAtEndNodes),
        ...(!hasVisibleMessage ? { note: "blank feed viewport during stream_at_end" } : {}),
      };
    });

    // 6. Stream while reading: ensure a stream is actively running, scroll up mid-stream, and check anchor <= 2 px.
    let readingAnchor: AnchorRef | undefined;
    await recordStep("stream_while_reading", async () => {
      if (!isWorkingNodes(streamAtEndNodes)) {
        await dev.fillAndSend(streamAtEndNodes, "give me another detailed list", "06-retrigger", false);
        await sleep(900);
      }
      dev.scroll("up", 0.55, 200);
      await sleep(300);
      const beforeNodes = dev.snapshot("06-stream-reading-before");
      const activeBefore = isWorkingNodes(beforeNodes);
      readingAnchor = pickAnchorMessage(beforeNodes);
      await sleep(2200);
      const afterNodes = dev.snapshot("06-stream-reading-after");
      return {
        mustNotMove: true,
        anchorShift: readingAnchor ? measureAnchorShift(afterNodes, readingAnchor) : undefined,
        rawJsonError: findRawJsonError(afterNodes),
        note: activeBefore ? "scrolled up mid-stream" : "stream finished before scroll-up",
      };
    });

    // 7. Stream finish: wait until the reply finishes; marked message must move <= 2 px when Working disappears.
    await recordStep("stream_end", async () => {
      const beforeNodes = dev.snapshot("07-stream-end-before");
      const anchor = readingAnchor ?? pickAnchorMessage(beforeNodes);
      const deadline = Date.now() + 12_000;
      let afterNodes = beforeNodes;
      while (Date.now() < deadline) {
        await sleep(1200);
        afterNodes = dev.snapshot("07-stream-end-after");
        const stillWorking = afterNodes.some((n) => /working|cancel run|\bstop\b|▍/i.test(`${n.label} ${n.text}`));
        if (!stillWorking) break;
      }
      if (opts.screenshots) dev.screenshot("07-stream-end");
      return {
        mustNotMove: true,
        anchorShift: anchor ? measureAnchorShift(afterNodes, anchor) : undefined,
        rawJsonError: findRawJsonError(afterNodes),
      };
    });

    // 8. Trigger a background reply and switch to the Chats list.
    await recordStep("switch_chats", async () => {
      const preNodes = dev.snapshot("08-before-bg-send");
      await dev.fillAndSend(preNodes, "short list please", "08", false);
      await sleep(500);
      dev.openUrl("helm://chat");
      await sleep(1200);
      const nodes = dev.snapshot("08-chats-list");
      return { rawJsonError: findRawJsonError(nodes) };
    });

    // 9. Fling the 120-chat list while streaming runs in the background (down = further down list, up = back to top).
    await recordStep("list_while_streaming", async () => {
      dev.scroll("down", 0.75, 130);
      await sleep(500);
      dev.scroll("down", 0.75, 130);
      await sleep(500);
      dev.scroll("up", 0.75, 130);
      await sleep(500);
      const nodes = dev.snapshot("09-list-after-fling");
      if (opts.screenshots) dev.screenshot("09-list-after-fling");
      return { rawJsonError: findRawJsonError(nodes) };
    });
  } finally {
    if (recordVideo) {
      const recStop = dev.ad("record", "stop");
      if (recStop.code !== 0) console.warn(`[feel-check] record stop warning: ${recStop.stderr || recStop.stdout}`);
    }
  }

  const manifest: RecordedWalkManifest = {
    newestLong: ids.longNewest,
    newestSecond: ids.secondNewest,
    steps: [
      { name: "open_long_chat", framesFile: "open_long_chat.frames.json", treeFile: "01-open-long-chat.json", checkOpenAtEnd: "long" },
      { name: "read_up", framesFile: "read_up.frames.json", treeFile: "02-read-up.json" },
      { name: "older_load", framesFile: "older_load.frames.json", beforeTreeFile: "03-older-before.json", afterTreeFile: "03-older-after.json", mustNotMove: true },
      { name: "send_with_keyboard", framesFile: "send_with_keyboard.frames.json", treeFile: "04-second-chat-open.json", checkOpenAtEnd: "second" },
      { name: "stream_at_end", framesFile: "stream_at_end.frames.json", treeFile: "05-stream-at-end.json" },
      { name: "stream_while_reading", framesFile: "stream_while_reading.frames.json", beforeTreeFile: "06-stream-reading-before.json", afterTreeFile: "06-stream-reading-after.json", mustNotMove: true },
      { name: "stream_end", framesFile: "stream_end.frames.json", beforeTreeFile: "07-stream-end-before.json", afterTreeFile: "07-stream-end-after.json", mustNotMove: true },
      { name: "switch_chats", framesFile: "switch_chats.frames.json", treeFile: "08-chats-list.json" },
      { name: "list_while_streaming", framesFile: "list_while_streaming.frames.json", treeFile: "09-list-after-fling.json" },
    ],
  };
  writeFileSync(join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const verdict = evaluateWalk(steps, {
    maxMovePx: opts.maxMovePx,
    maxJankPct: opts.maxJankPct,
    minFramesForJank: DEFAULT_THRESHOLDS.minFramesForJank,
  });
  const wallMs = Date.now() - walkStart;
  writeFileSync(join(runDir, "report.json"), JSON.stringify({ ...verdict, wallMs }, null, 2));
  return verdict;
}

async function runLive(opts: CliOptions): Promise<MultiRunSummary> {
  if (!opts.agentDevice) throw new Error("Missing --agent-device (or AGENT_DEVICE)");
  mkdirSync(opts.outDir, { recursive: true });

  let longId = opts.longThreadId;
  let secondId = opts.secondThreadId;
  let longNewest = opts.newestText;
  let secondNewest: string | undefined;

  if (opts.dbPath) {
    const fromDb = readWorldThreadsFromDb(opts.dbPath, {
      longTitle: opts.longTitle,
      secondTitle: opts.secondTitle,
    });
    longId ??= fromDb.longId;
    secondId ??= fromDb.secondId;
    longNewest ??= fromDb.longNewest;
    secondNewest = fromDb.secondNewest;
  }
  if (!longId || !secondId) {
    throw new Error("Provide --db <world helm.db> or both --long-thread and --second-thread");
  }

  const verdicts: WalkVerdict[] = [];
  for (let i = 1; i <= opts.runs; i++) {
    console.log(`\n--- feel-check run ${i}/${opts.runs} ---`);
    if (opts.dbPath) {
      const fresh = readWorldThreadsFromDb(opts.dbPath, {
        longTitle: opts.longTitle,
        secondTitle: opts.secondTitle,
      });
      if (!opts.newestText && fresh.longNewest) longNewest = fresh.longNewest;
      if (fresh.secondNewest) secondNewest = fresh.secondNewest;
    }
    const runDir = opts.runs === 1 ? opts.outDir : join(opts.outDir, `run-${i}`);
    const verdict = await runSingleWalk(
      opts,
      runDir,
      { longId, secondId, longNewest, secondNewest },
      opts.record && i === 1,
    );
    verdicts.push(verdict);
  }

  const thresholds: FeelThresholds = {
    maxMovePx: opts.maxMovePx,
    maxJankPct: opts.maxJankPct,
    minFramesForJank: DEFAULT_THRESHOLDS.minFramesForJank,
  };
  const summary = summarizeMultiRun(verdicts, thresholds);
  writeFileSync(join(opts.outDir, "summary.json"), JSON.stringify(summary, null, 2));
  const md = formatSummaryMarkdown(summary);
  writeFileSync(join(opts.outDir, "summary.md"), md);
  console.log(`\n${md}`);
  return summary;
}

/* ------------------------------------------------------------------------ */
/* Offline replay (real-phone JSON trees + `perf frames --json` dumps)      */
/* ------------------------------------------------------------------------ */

export interface RecordedWalkManifest {
  newestLong?: string;
  newestSecond?: string;
  pkg?: string;
  steps: {
    name: string;
    durationMs?: number;
    framesFile: string;
    treeFile?: string;
    beforeTreeFile?: string;
    afterTreeFile?: string;
    checkOpenAtEnd?: "long" | "second";
    mustNotMove?: boolean;
  }[];
}

/** Replays a folder of recorded `agent-device` JSON snapshots and `perf frames --json` files. */
export function replayRecordedWalk(
  dir: string,
  thresholds: FeelThresholds = DEFAULT_THRESHOLDS,
): WalkVerdict {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as RecordedWalkManifest;
  const readTree = (file?: string): A11yNode[] => {
    if (!file) return [];
    const full = join(dir, file);
    if (!existsSync(full)) return [];
    return parseAgentDeviceSnapshot(readFileSync(full, "utf8"), manifest.pkg);
  };
  const steps: StepResult[] = manifest.steps.map((spec) => {
    const framesRaw = existsSync(join(dir, spec.framesFile)) ? readFileSync(join(dir, spec.framesFile), "utf8") : "";
    const frames = parsePerfFrames(framesRaw);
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
      frames,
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
  if (opts.replayDir) {
    const verdict = replayRecordedWalk(opts.replayDir, {
      maxMovePx: opts.maxMovePx,
      maxJankPct: opts.maxJankPct,
      minFramesForJank: DEFAULT_THRESHOLDS.minFramesForJank,
    });
    console.log(`=== feel-check replay ${verdict.passed ? "PASS" : "FAIL"} (${verdict.steps.length} steps) ===`);
    for (const f of verdict.failures) {
      console.log(`  FAIL [${f.step}] (${f.rule}): ${f.detail}`);
    }
    process.exit(verdict.passed ? 0 : 1);
  }
  const summary = await runLive(opts);
  process.exit(summary.passed ? 0 : 1);
}
