import type { LegendListRef } from "@legendapp/list/react-native";
import type { AgentRun, ThreadMessage } from "@helm/protocol";

/* ------------------------------------------------------------------------ */
/* End-following constants (adapted from T3 Code's threadFeedEndFollow)     */
/* ------------------------------------------------------------------------ */

export const CHAT_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

/**
 * Re-arm end following only at the end itself: releasing short of the end
 * (for example after scrolling up to read) must never snap back to the end.
 */
export const CHAT_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;

/* ------------------------------------------------------------------------ */
/* Session scroll position memory                                           */
/* ------------------------------------------------------------------------ */

export interface SavedThreadScrollPosition {
  readonly atEnd: boolean;
  readonly offset: number;
  readonly anchorKey?: string;
  readonly anchorOffset?: number;
}

const MAX_SAVED_SCROLL_THREADS = 60;
const savedScrollPositions = new Map<string, SavedThreadScrollPosition>();

export function saveThreadScrollPosition(threadId: string, position: SavedThreadScrollPosition): void {
  if (!threadId) return;
  if (savedScrollPositions.has(threadId)) savedScrollPositions.delete(threadId);
  savedScrollPositions.set(threadId, position);
  if (savedScrollPositions.size > MAX_SAVED_SCROLL_THREADS) {
    const oldest = savedScrollPositions.keys().next().value;
    if (oldest !== undefined) savedScrollPositions.delete(oldest);
  }
}

export function getThreadScrollPosition(threadId: string): SavedThreadScrollPosition | undefined {
  return savedScrollPositions.get(threadId);
}

export function clearThreadScrollPositions(): void {
  savedScrollPositions.clear();
}

export interface ThreadInitialScrollProps {
  readonly initialScrollAtEnd: boolean;
  readonly initialScrollIndex?: { readonly index: number; readonly viewOffset: number };
  readonly initialScrollOffset?: number;
}

export const INITIAL_FEED_WINDOW_ROWS = 8;
export const INITIAL_FEED_TRANSCRIPT_ITEMS = 4;

/**
 * Slices a feed to its newest `windowSize` rows during the initial route transition so
 * header, composer, and the visible first screen mount on frame 1; remaining cached history
 * prepends smoothly after the transition with `maintainVisibleContentPosition`.
 */
export function sliceInitialFeedRows<Row>(
  rows: readonly Row[],
  fullHistoryReady: boolean,
  openingAtEnd: boolean,
  windowSize = INITIAL_FEED_WINDOW_ROWS,
): readonly Row[] {
  if (fullHistoryReady || !openingAtEnd || rows.length <= windowSize) {
    return rows;
  }
  return rows.slice(rows.length - windowSize);
}

/** Deterministic row heights (including bottom row gap) for one-line & folded rows. */
export const FIXED_ROW_HEIGHTS = {
  foldedTools: 44,
  foldedToolsInMessage: 42,
  settledHandoff: 44,
  settledT3: 40,
  moved: 34,
  waitingNote: 34,
  assistantFooter: 48,
  ruleInMessage: 25,
  ruleEnd: 27,
} as const;

export interface FeedRowSpacing {
  readonly paddingTop: number;
  readonly paddingBottom: number;
}

/**
 * Computes prefix-stable vertical spacing between split blocks of an assistant answer:
 * - 12 px between paragraphs, lists, quotes, tables, code blocks, images, rules, and parts.
 * - 18 px above a heading (12 px bottom on the block above + 6 px top on the heading itself so
 *   the preceding finished block never changes height when a heading begins streaming below it).
 * - 6 px below a heading.
 * - 0 px between pieces of a single cut table, code block, list, quote, or paragraph.
 * - 14 px between distinct messages / timeline rows.
 *
 * Identical for `live_tail` and settled `assistant_block` so stream end moves 0 px.
 */
export function resolveFeedRowSpacing(row: {
  readonly kind: string;
  readonly partIndex?: number;
  readonly chunkIndex?: number;
  readonly blockKind?: string;
  readonly sameMessageBelow?: boolean;
  readonly continuedBelow?: boolean;
}): FeedRowSpacing {
  if (row.kind === "assistant_block" || row.kind === "live_tail") {
    const isFirstInMessage = (row.partIndex ?? 0) === 0 && (row.chunkIndex ?? 0) === 0;
    const paddingTop = row.blockKind === "heading" && !isFirstInMessage ? 6 : 0;
    if (row.continuedBelow) {
      return { paddingTop, paddingBottom: 0 };
    }
    if (!row.sameMessageBelow) {
      return { paddingTop, paddingBottom: 14 };
    }
    return {
      paddingTop,
      paddingBottom: row.blockKind === "heading" ? 6 : 12,
    };
  }
  if (row.kind === "assistant_part") {
    return { paddingTop: 0, paddingBottom: row.sameMessageBelow ? 12 : 14 };
  }
  return { paddingTop: 0, paddingBottom: 14 };
}

export function resolveChatFixedItemSize(
  item: { readonly kind: string; readonly key: string; readonly [k: string]: unknown },
  expandedToolKeys: ReadonlySet<string>,
  fontScale: number,
): number | undefined {
  if (fontScale > 1.01) return undefined;
  if (item.kind === "assistant_footer") {
    const footer = item as { readonly isLastAssistant?: boolean; readonly meta?: { readonly cutShort?: string } };
    if (footer.meta?.cutShort || !footer.isLastAssistant) return undefined;
    return FIXED_ROW_HEIGHTS.assistantFooter;
  }
  if (item.kind === "assistant_block") {
    const block = item as { readonly blockKind?: string; readonly sameMessageBelow?: boolean };
    if (block.blockKind === "rule") {
      return block.sameMessageBelow ? FIXED_ROW_HEIGHTS.ruleInMessage : FIXED_ROW_HEIGHTS.ruleEnd;
    }
    return undefined;
  }
  if (item.kind === "assistant_part") {
    const part = item as {
      readonly key: string;
      readonly sameMessageBelow?: boolean;
      readonly block?: { readonly kind: string; readonly group?: { readonly live: boolean } };
    };
    if (part.block?.kind === "tools" && part.block.group && !part.block.group.live && !expandedToolKeys.has(part.key)) {
      return part.sameMessageBelow ? FIXED_ROW_HEIGHTS.foldedToolsInMessage : FIXED_ROW_HEIGHTS.foldedTools;
    }
    return undefined;
  }
  const inner = (item.kind === "timeline" && item.item ? item.item : item) as {
    readonly kind: string;
    readonly key: string;
    readonly cutShort?: string;
    readonly group?: { readonly live: boolean };
  };
  switch (inner.kind) {
    case "tools": {
      if (inner.group?.live || inner.cutShort || expandedToolKeys.has(item.key) || expandedToolKeys.has(inner.key)) {
        return undefined;
      }
      return FIXED_ROW_HEIGHTS.foldedTools;
    }
    case "settled_handoff":
      return FIXED_ROW_HEIGHTS.settledHandoff;
    case "settled_t3":
      return FIXED_ROW_HEIGHTS.settledT3;
    case "moved":
      return FIXED_ROW_HEIGHTS.moved;
    case "waiting_note":
      return FIXED_ROW_HEIGHTS.waitingNote;
    default:
      return undefined;
  }
}

/**
 * Guard against Android ScrollView / LegendList overshoot where `state.scroll` drifts past
 * `contentLength - scrollLength` (`state.contentLength` from `LegendList.getState()` ALREADY
 * includes `getContentInsetEnd(ctx)` — composer + keyboard inset). Returns the clamped real-end
 * offset whenever `scroll` overshoots `maxScroll` by more than `tolerancePx`, or `null` if valid.
 */
export function resolveClampedEndOffset(
  state: {
    readonly scroll: number;
    readonly contentLength: number;
    readonly scrollLength: number;
  },
  tolerancePx = 24,
): number | null {
  if (
    !Number.isFinite(state.scroll) ||
    !Number.isFinite(state.contentLength) ||
    !Number.isFinite(state.scrollLength) ||
    state.scrollLength <= 0
  ) {
    return null;
  }
  const maxScroll = Math.max(0, state.contentLength - state.scrollLength);
  if (state.scroll > maxScroll + tolerancePx) {
    return maxScroll;
  }
  return null;
}

export function resolveThreadInitialScroll(
  rows: ReadonlyArray<{ readonly key: string }>,
  saved: SavedThreadScrollPosition | undefined,
): ThreadInitialScrollProps {
  if (!saved || saved.atEnd) {
    return { initialScrollAtEnd: true };
  }
  if (saved.anchorKey !== undefined && saved.anchorOffset !== undefined) {
    const index = rows.findIndex((row) => row.key === saved.anchorKey);
    if (index >= 0) {
      return {
        initialScrollAtEnd: false,
        initialScrollIndex: { index, viewOffset: -saved.anchorOffset },
      };
    }
  }
  return {
    initialScrollAtEnd: false,
    initialScrollOffset: Math.max(0, saved.offset),
  };
}

/**
 * Anchors only the first user message in a brand-new thread; follow-up messages
 * land naturally at the bottom (matching T3 Code's submission anchor rule).
 */
export function resolveSubmissionAnchor(input: {
  readonly currentAnchorMessageId: string | null;
  readonly submittedMessageId: string;
  readonly hasStartedTurn: boolean;
  readonly hasUserMessage: boolean;
  readonly deliveryDeferred: boolean;
  readonly queuedMessageCount: number;
}): string | null {
  if (input.currentAnchorMessageId !== null) {
    return input.currentAnchorMessageId;
  }
  if (input.deliveryDeferred || input.hasStartedTurn || input.hasUserMessage) {
    return null;
  }
  return input.queuedMessageCount > 0 ? null : input.submittedMessageId;
}

export const CHAT_ANCHOR_TOP_OFFSET = 20;

export function resolveAnchoredEndSpace<Row>(
  rows: readonly Row[],
  anchorMessageId: string | null,
  getMessageId: (row: Row) => string | null,
  anchorOffset = CHAT_ANCHOR_TOP_OFFSET,
): { readonly anchorIndex: number; readonly anchorOffset: number } | undefined {
  if (!anchorMessageId) return undefined;
  const anchorIndex = rows.findIndex((row) => getMessageId(row) === anchorMessageId);
  if (anchorIndex < 0) return undefined;
  return { anchorIndex, anchorOffset };
}

/* ------------------------------------------------------------------------ */
/* Reflow reading-line anchor (adapted from T3 Code)                        */
/* ------------------------------------------------------------------------ */

export interface ChatReflowAnchor {
  readonly key: string;
  /** Fraction of the row's height where the reading line sits. */
  readonly ratio: number;
  readonly size: number;
}

export function resolveChatReflowAnchor(
  rows: ReadonlyArray<{ readonly key: string }>,
  state: Pick<
    ReturnType<LegendListRef["getState"]>,
    "start" | "end" | "positionAtIndex" | "sizeAtIndex"
  >,
  readingLine: number,
): ChatReflowAnchor | undefined {
  for (let index = state.start; index <= state.end; index++) {
    const row = rows[index];
    const position = state.positionAtIndex(index);
    const size = state.sizeAtIndex(index);
    if (!row || position === undefined || !size) continue;
    if (readingLine >= position && readingLine < position + size) {
      return { key: row.key, ratio: (readingLine - position) / size, size };
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------------ */
/* History auto-load state machine (adapted from T3 Code)                   */
/* ------------------------------------------------------------------------ */

export interface HistoryAutoLoadBoundary {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly cursor: string | null;
  readonly leadingItemId: string | null;
}

export interface HistoryAutoLoadViewport {
  readonly scrollOffset: number;
  readonly viewportSize: number;
  readonly contentSize: number;
  readonly timestampMs: number;
  /** True during initial settling, explicit jumps, reflow, or post-send anchoring. */
  readonly suppressed: boolean;
}

export interface HistoryScrollSample {
  readonly offset: number;
  readonly contentSize: number;
  readonly timestampMs: number;
  /** Smoothed velocity in px/s along the scroll axis (negative = scrolling up). */
  readonly velocityPxPerSec: number;
}

export type HistoryAutoLoadState =
  | { readonly phase: "idle"; readonly lastScroll: HistoryScrollSample | null }
  | {
      readonly phase: "requesting";
      readonly continueUp: boolean;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly startedAtMs: number;
      readonly lastScroll: HistoryScrollSample | null;
    }
  | {
      readonly phase: "loading";
      readonly continueUp: boolean;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly lastScroll: HistoryScrollSample | null;
    }
  | {
      readonly phase: "settling";
      readonly continueUp: boolean;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly startedAtMs: number;
      readonly lastScroll: HistoryScrollSample | null;
    }
  | { readonly phase: "paused-error"; readonly lastScroll: HistoryScrollSample | null };

export type HistoryAutoLoadEvent =
  | { readonly type: "reset" }
  | {
      readonly type: "scroll" | "intent-up" | "sync" | "layout-settled";
      readonly viewport: HistoryAutoLoadViewport;
      readonly boundary: HistoryAutoLoadBoundary;
    };

export interface HistoryAutoLoadTransition {
  readonly state: HistoryAutoLoadState;
  readonly shouldLoad: boolean;
}

/** Load older messages about two screens before reaching the top. */
const PREFETCH_VIEWPORTS = 2;
const MIN_PREFETCH_DISTANCE_PX = 900;
const MAX_PREFETCH_VIEWPORTS = 3.5;
const MAX_PREFETCH_DISTANCE_PX = 2_800;
const MAX_SCROLL_PREFETCH_RATIO = 0.75;
const VELOCITY_LOOKAHEAD_SECONDS = 0.6;
export const HISTORY_MAX_CONSECUTIVE_AUTO_LOADS = 4;
export const HISTORY_LOAD_START_TIMEOUT_MS = 1_500;
export const HISTORY_SETTLE_TIMEOUT_MS = 500;

const MAX_TRACKED_VELOCITY_PX_PER_SEC = 8_000;
const VELOCITY_RESET_GAP_MS = 400;
const MIN_VELOCITY_SAMPLE_DT_MS = 8;
const SCROLL_DELTA_EPSILON_PX = 1;
const CONTENT_RESIZE_EPSILON_PX = 2;
const PREPEND_ANCHOR_TOLERANCE_PX = 4;
const CONTINUATION_TOP_VIEWPORTS = 1.25;
const CONTINUATION_MIN_TOP_PX = 600;

export const INITIAL_HISTORY_AUTO_LOAD_STATE: HistoryAutoLoadState = {
  phase: "idle",
  lastScroll: null,
};

function boundarySignature(boundary: HistoryAutoLoadBoundary): string {
  return `${boundary.hasMore ? 1 : 0}:${boundary.cursor ?? ""}:${boundary.leadingItemId ?? ""}`;
}

export function resolveHistoryPrefetchDistance(
  viewportSize: number,
  speedPxPerSec = 0,
  maxScrollOffset?: number,
): number {
  const rawBase = Math.max(viewportSize * PREFETCH_VIEWPORTS, MIN_PREFETCH_DISTANCE_PX);
  const base =
    maxScrollOffset !== undefined && Number.isFinite(maxScrollOffset) && maxScrollOffset > 0
      ? Math.min(rawBase, maxScrollOffset * MAX_SCROLL_PREFETCH_RATIO)
      : rawBase;
  const max = Math.max(viewportSize * MAX_PREFETCH_VIEWPORTS, MAX_PREFETCH_DISTANCE_PX);
  const clampedSpeed = Math.max(0, Math.min(MAX_TRACKED_VELOCITY_PX_PER_SEC, speedPxPerSec));
  return Math.min(max, base + clampedSpeed * VELOCITY_LOOKAHEAD_SECONDS);
}

function clampOffset(viewport: HistoryAutoLoadViewport): number {
  if (viewport.contentSize > 0) {
    const maxOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
    return Math.max(0, Math.min(maxOffset, viewport.scrollOffset));
  }
  return Math.max(0, viewport.scrollOffset);
}

function makeStillSample(viewport: HistoryAutoLoadViewport): HistoryScrollSample {
  return {
    offset: clampOffset(viewport),
    contentSize: viewport.contentSize,
    timestampMs: viewport.timestampMs,
    velocityPxPerSec: 0,
  };
}

function advanceScrollSample(
  previous: HistoryScrollSample | null,
  viewport: HistoryAutoLoadViewport,
): { readonly sample: HistoryScrollSample; readonly direction: "up" | "down" | null } {
  if (previous === null) {
    return { sample: makeStillSample(viewport), direction: null };
  }
  const clampedOffset = clampOffset(viewport);
  const deltaOffset = clampedOffset - previous.offset;
  const deltaContent = viewport.contentSize - previous.contentSize;
  const contentResized = Math.abs(deltaContent) > CONTENT_RESIZE_EPSILON_PX;
  // Prepending rows with visible-content anchoring shifts scrollOffset by deltaContent;
  // ignore that programmatic adjustment so it never reads as downward user scrolling.
  if (contentResized && Math.abs(deltaOffset - deltaContent) <= PREPEND_ANCHOR_TOLERANCE_PX) {
    return { sample: makeStillSample(viewport), direction: null };
  }
  const direction =
    deltaOffset < -SCROLL_DELTA_EPSILON_PX
      ? "up"
      : deltaOffset > SCROLL_DELTA_EPSILON_PX
        ? "down"
        : null;
  const dtMs = viewport.timestampMs - previous.timestampMs;
  let velocityPxPerSec = 0;
  if (!contentResized && dtMs > 0 && dtMs <= VELOCITY_RESET_GAP_MS) {
    const instant = (deltaOffset / Math.max(dtMs, MIN_VELOCITY_SAMPLE_DT_MS)) * 1_000;
    const clamped = Math.max(
      -MAX_TRACKED_VELOCITY_PX_PER_SEC,
      Math.min(MAX_TRACKED_VELOCITY_PX_PER_SEC, instant),
    );
    velocityPxPerSec = previous.velocityPxPerSec * 0.6 + clamped * 0.4;
  }
  return {
    sample: {
      offset: clampedOffset,
      contentSize: viewport.contentSize,
      timestampMs: viewport.timestampMs,
      velocityPxPerSec,
    },
    direction,
  };
}

function startRequesting(
  consecutiveLoads: number,
  boundary: HistoryAutoLoadBoundary,
  viewport: HistoryAutoLoadViewport,
  lastScroll: HistoryScrollSample | null,
): HistoryAutoLoadTransition {
  return {
    state: {
      phase: "requesting",
      continueUp: true,
      consecutiveLoads,
      boundarySignature: boundarySignature(boundary),
      startedAtMs: viewport.timestampMs,
      lastScroll,
    },
    shouldLoad: true,
  };
}

export function transitionHistoryAutoLoad(
  state: HistoryAutoLoadState,
  event: HistoryAutoLoadEvent,
): HistoryAutoLoadTransition {
  if (event.type === "reset") {
    return { state: INITIAL_HISTORY_AUTO_LOAD_STATE, shouldLoad: false };
  }
  const { viewport, boundary } = event;
  if (viewport.viewportSize <= 0) {
    return { state, shouldLoad: false };
  }

  if (boundary.error !== null) {
    const sample = viewport.suppressed
      ? null
      : event.type === "scroll" || event.type === "layout-settled"
        ? makeStillSample(viewport)
        : state.lastScroll;
    return { state: { phase: "paused-error", lastScroll: sample }, shouldLoad: false };
  }

  if (state.phase === "paused-error") {
    const sample = viewport.suppressed
      ? null
      : event.type === "scroll" || event.type === "layout-settled"
        ? makeStillSample(viewport)
        : state.lastScroll;
    return { state: { phase: "idle", lastScroll: sample }, shouldLoad: false };
  }

  if (state.phase === "requesting") {
    const sig = boundarySignature(boundary);
    const scrollUpdate =
      event.type === "scroll" && !viewport.suppressed
        ? advanceScrollSample(state.lastScroll, viewport)
        : null;
    const nextScroll = viewport.suppressed
      ? null
      : scrollUpdate !== null
        ? scrollUpdate.sample
        : event.type === "layout-settled"
          ? makeStillSample(viewport)
          : state.lastScroll;
    const continueUp =
      state.continueUp && !viewport.suppressed && scrollUpdate?.direction !== "down";
    if (boundary.loading) {
      return {
        state: {
          phase: "loading",
          continueUp,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          lastScroll: nextScroll,
        },
        shouldLoad: false,
      };
    }
    if (sig !== state.boundarySignature) {
      return {
        state: {
          phase: "settling",
          continueUp,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          startedAtMs: viewport.timestampMs,
          lastScroll: nextScroll,
        },
        shouldLoad: false,
      };
    }
    if (viewport.timestampMs - state.startedAtMs >= HISTORY_LOAD_START_TIMEOUT_MS) {
      const recovered: HistoryAutoLoadState = {
        phase: "idle",
        lastScroll: viewport.suppressed ? null : state.lastScroll,
      };
      return event.type === "scroll" || event.type === "intent-up"
        ? transitionHistoryAutoLoad(recovered, event)
        : { state: recovered, shouldLoad: false };
    }
    return { state: { ...state, continueUp, lastScroll: nextScroll }, shouldLoad: false };
  }

  if (state.phase === "loading") {
    const sig = boundarySignature(boundary);
    const scrollUpdate =
      event.type === "scroll" && !viewport.suppressed
        ? advanceScrollSample(state.lastScroll, viewport)
        : null;
    const nextScroll = viewport.suppressed
      ? null
      : scrollUpdate !== null
        ? scrollUpdate.sample
        : event.type === "layout-settled"
          ? makeStillSample(viewport)
          : state.lastScroll;
    const continueUp =
      state.continueUp && !viewport.suppressed && scrollUpdate?.direction !== "down";
    if (boundary.loading) {
      return { state: { ...state, continueUp, lastScroll: nextScroll }, shouldLoad: false };
    }
    if (sig !== state.boundarySignature) {
      return {
        state: {
          phase: "settling",
          continueUp,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          startedAtMs: viewport.timestampMs,
          lastScroll: nextScroll,
        },
        shouldLoad: false,
      };
    }
    return { state: { phase: "idle", lastScroll: nextScroll }, shouldLoad: false };
  }

  if (state.phase === "settling") {
    if (
      event.type !== "layout-settled" &&
      viewport.timestampMs - state.startedAtMs >= HISTORY_SETTLE_TIMEOUT_MS
    ) {
      const recovered: HistoryAutoLoadState = {
        phase: "idle",
        lastScroll: viewport.suppressed ? null : state.lastScroll,
      };
      return event.type === "scroll" || event.type === "intent-up"
        ? transitionHistoryAutoLoad(recovered, event)
        : { state: recovered, shouldLoad: false };
    }
    if (event.type === "scroll") {
      if (viewport.suppressed) {
        return { state: { ...state, continueUp: false, lastScroll: null }, shouldLoad: false };
      }
      const { sample, direction } = advanceScrollSample(state.lastScroll, viewport);
      const continueUp = state.continueUp && direction !== "down";
      return { state: { ...state, continueUp, lastScroll: sample }, shouldLoad: false };
    }
    if (event.type !== "layout-settled") {
      const continueUp = state.continueUp && !viewport.suppressed;
      const lastScroll = viewport.suppressed ? null : state.lastScroll;
      return {
        state:
          continueUp === state.continueUp && lastScroll === state.lastScroll
            ? state
            : { ...state, continueUp, lastScroll },
        shouldLoad: false,
      };
    }
    const settledScroll = viewport.suppressed ? null : makeStillSample(viewport);
    const sig = boundarySignature(boundary);
    if (
      viewport.suppressed ||
      boundary.loading ||
      !state.continueUp ||
      !boundary.hasMore ||
      sig === state.boundarySignature ||
      state.consecutiveLoads >= HISTORY_MAX_CONSECUTIVE_AUTO_LOADS
    ) {
      return { state: { phase: "idle", lastScroll: settledScroll }, shouldLoad: false };
    }
    const continuationTopDistance = Math.max(
      viewport.viewportSize * CONTINUATION_TOP_VIEWPORTS,
      CONTINUATION_MIN_TOP_PX,
    );
    if (Math.max(0, viewport.scrollOffset) <= continuationTopDistance) {
      return startRequesting(state.consecutiveLoads + 1, boundary, viewport, settledScroll);
    }
    return { state: { phase: "idle", lastScroll: settledScroll }, shouldLoad: false };
  }

  // phase === "idle"
  if (viewport.suppressed) {
    return { state: { phase: "idle", lastScroll: null }, shouldLoad: false };
  }
  if (event.type === "layout-settled") {
    return { state: { phase: "idle", lastScroll: makeStillSample(viewport) }, shouldLoad: false };
  }
  if (event.type === "sync") {
    if (state.lastScroll === null) {
      return { state: { phase: "idle", lastScroll: makeStillSample(viewport) }, shouldLoad: false };
    }
    if (state.lastScroll.contentSize !== viewport.contentSize) {
      return { state: { phase: "idle", lastScroll: null }, shouldLoad: false };
    }
    return { state, shouldLoad: false };
  }
  if (boundary.loading || !boundary.hasMore) {
    const sample =
      event.type === "scroll"
        ? advanceScrollSample(state.lastScroll, viewport).sample
        : makeStillSample(viewport);
    return { state: { phase: "idle", lastScroll: sample }, shouldLoad: false };
  }

  if (event.type === "intent-up") {
    const sample = makeStillSample(viewport);
    const prefetchDistance = resolveHistoryPrefetchDistance(viewport.viewportSize, 0);
    if (Math.max(0, viewport.scrollOffset) <= prefetchDistance) {
      return startRequesting(1, boundary, viewport, sample);
    }
    return { state: { phase: "idle", lastScroll: sample }, shouldLoad: false };
  }

  // event.type === "scroll"
  const { sample, direction } = advanceScrollSample(state.lastScroll, viewport);
  if (direction !== "up") {
    return { state: { phase: "idle", lastScroll: sample }, shouldLoad: false };
  }
  const speed = Math.max(0, -sample.velocityPxPerSec);
  const maxScrollOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
  const prefetchDistance = resolveHistoryPrefetchDistance(
    viewport.viewportSize,
    speed,
    maxScrollOffset,
  );
  if (Math.max(0, viewport.scrollOffset) <= prefetchDistance) {
    return startRequesting(1, boundary, viewport, sample);
  }
  return { state: { phase: "idle", lastScroll: sample }, shouldLoad: false };
}

/* ------------------------------------------------------------------------ */
/* Identity-preserving merge helpers (prevent needless re-renders on sync)  */
/* ------------------------------------------------------------------------ */

export function sameMessages(
  prev: readonly ThreadMessage[],
  next: readonly ThreadMessage[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.content !== b.content ||
      a.createdAt !== b.createdAt ||
      a.podId !== b.podId ||
      a.toolCalls.length !== b.toolCalls.length ||
      a.attachments.length !== b.attachments.length
    ) {
      return false;
    }
    for (let j = 0; j < a.toolCalls.length; j++) {
      const ca = a.toolCalls[j]!;
      const cb = b.toolCalls[j]!;
      if (
        ca.id !== cb.id ||
        ca.status !== cb.status ||
        ca.finishedAt !== cb.finishedAt ||
        ca.exitCode !== cb.exitCode ||
        ca.error !== cb.error ||
        (ca.omitted?.length ?? 0) !== (cb.omitted?.length ?? 0)
      ) {
        return false;
      }
    }
  }
  return true;
}

export function sameRuns(prev: readonly AgentRun[], next: readonly AgentRun[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.status !== b.status ||
      a.summary !== b.summary ||
      a.error !== b.error ||
      a.podId !== b.podId ||
      a.finishedAt !== b.finishedAt ||
      a.outputTokens !== b.outputTokens
    ) {
      return false;
    }
  }
  return true;
}
