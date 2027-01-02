import { beforeEach, describe, expect, test } from "bun:test";
import "./helpers/native-mocks";
import { messageFixture } from "./helpers/fixtures";
import {
  clearThreadScrollPositions,
  FIXED_ROW_HEIGHTS,
  getThreadScrollPosition,
  HISTORY_MAX_CONSECUTIVE_AUTO_LOADS,
  INITIAL_HISTORY_AUTO_LOAD_STATE,
  resolveAnchoredEndSpace,
  resolveChatFixedItemSize,
  resolveChatReflowAnchor,
  resolveHistoryPrefetchDistance,
  resolveSubmissionAnchor,
  resolveThreadInitialScroll,
  sameMessages,
  saveThreadScrollPosition,
  sliceInitialFeedRows,
  transitionHistoryAutoLoad,
  type HistoryAutoLoadBoundary,
} from "../components/chat/feed-scroll";

describe("session scroll position memory", () => {
  beforeEach(() => clearThreadScrollPositions());

  test("opens at end when no position is saved or last saved at end", () => {
    const rows = [{ key: "a" }, { key: "b" }, { key: "c" }];
    expect(resolveThreadInitialScroll(rows, undefined)).toEqual({ initialScrollAtEnd: true });
    saveThreadScrollPosition("thr_1", { atEnd: true, offset: 500 });
    expect(resolveThreadInitialScroll(rows, getThreadScrollPosition("thr_1"))).toEqual({
      initialScrollAtEnd: true,
    });
  });

  test("restores exact row and offset when returning to a thread above the end", () => {
    const rows = [{ key: "a" }, { key: "b" }, { key: "c" }];
    saveThreadScrollPosition("thr_1", { atEnd: false, offset: 320, anchorKey: "b", anchorOffset: 42 });
    expect(resolveThreadInitialScroll(rows, getThreadScrollPosition("thr_1"))).toEqual({
      initialScrollAtEnd: false,
      initialScrollIndex: { index: 1, viewOffset: -42 },
    });
  });

  test("falls back to pixel offset when anchored row is no longer present", () => {
    const rows = [{ key: "a" }, { key: "c" }];
    saveThreadScrollPosition("thr_1", { atEnd: false, offset: 320, anchorKey: "gone", anchorOffset: 10 });
    expect(resolveThreadInitialScroll(rows, getThreadScrollPosition("thr_1"))).toEqual({
      initialScrollAtEnd: false,
      initialScrollOffset: 320,
    });
  });
});

describe("resolveChatReflowAnchor", () => {
  test("anchors reading line inside a tall row whose top is scrolled off screen", () => {
    const rows = [{ key: "a" }, { key: "b" }, { key: "c" }];
    const positions = [0, 100, 2100];
    const sizes = [100, 2000, 50];
    const state = {
      start: 0,
      end: 2,
      positionAtIndex: (i: number) => positions[i]!,
      sizeAtIndex: (i: number) => sizes[i]!,
    };
    expect(resolveChatReflowAnchor(rows, state, 1600)).toEqual({
      key: "b",
      ratio: 0.75,
      size: 2000,
    });
  });
});

describe("history auto-load state machine", () => {
  const boundary = (overrides: Partial<HistoryAutoLoadBoundary> = {}): HistoryAutoLoadBoundary => ({
    hasMore: true,
    loading: false,
    error: null,
    cursor: "c1",
    leadingItemId: "msg_1",
    ...overrides,
  });

  test("does not trigger while suppressed (opening/settling)", () => {
    const r = transitionHistoryAutoLoad(INITIAL_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: { scrollOffset: 0, viewportSize: 800, contentSize: 6000, timestampMs: 100, suppressed: true },
      boundary: boundary(),
    });
    expect(r.shouldLoad).toBe(false);
    expect(r.state.phase).toBe("idle");
  });

  test("triggers automatically about two screens before the top when scrolling up", () => {
    const dist = resolveHistoryPrefetchDistance(800, 0, 5200);
    expect(dist).toBe(1600);
    const s1 = transitionHistoryAutoLoad(INITIAL_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: { scrollOffset: 2400, viewportSize: 800, contentSize: 6000, timestampMs: 100, suppressed: false },
      boundary: boundary(),
    });
    expect(s1.shouldLoad).toBe(false);

    // Scrolling up into the 2-screen window triggers load.
    const s2 = transitionHistoryAutoLoad(s1.state, {
      type: "scroll",
      viewport: { scrollOffset: 1500, viewportSize: 800, contentSize: 6000, timestampMs: 200, suppressed: false },
      boundary: boundary(),
    });
    expect(s2.shouldLoad).toBe(true);
    expect(s2.state.phase).toBe("requesting");
  });

  test("does not trigger while scrolling downward even near the top", () => {
    const s1 = transitionHistoryAutoLoad(INITIAL_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: { scrollOffset: 200, viewportSize: 800, contentSize: 6000, timestampMs: 100, suppressed: false },
      boundary: boundary(),
    });
    const s2 = transitionHistoryAutoLoad(s1.state, {
      type: "scroll",
      viewport: { scrollOffset: 400, viewportSize: 800, contentSize: 6000, timestampMs: 200, suppressed: false },
      boundary: boundary(),
    });
    expect(s2.shouldLoad).toBe(false);
  });

  test("treats MVCP prepend shift (deltaOffset === deltaContent) as neutral, not downward scroll", () => {
    let state = transitionHistoryAutoLoad(INITIAL_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: { scrollOffset: 2000, viewportSize: 800, contentSize: 6000, timestampMs: 100, suppressed: false },
      boundary: boundary(),
    }).state;
    const req = transitionHistoryAutoLoad(state, {
      type: "scroll",
      viewport: { scrollOffset: 1000, viewportSize: 800, contentSize: 6000, timestampMs: 200, suppressed: false },
      boundary: boundary(),
    });
    expect(req.shouldLoad).toBe(true);
    state = transitionHistoryAutoLoad(req.state, {
      type: "sync",
      viewport: { scrollOffset: 1000, viewportSize: 800, contentSize: 6000, timestampMs: 210, suppressed: false },
      boundary: boundary({ loading: true }),
    }).state;
    // Older rows prepended: contentSize grew by 400px, scrollOffset shifted by +400px.
    state = transitionHistoryAutoLoad(state, {
      type: "scroll",
      viewport: { scrollOffset: 1400, viewportSize: 800, contentSize: 6400, timestampMs: 300, suppressed: false },
      boundary: boundary({ loading: false, cursor: "c2", leadingItemId: "msg_0" }),
    }).state;
    expect(state.phase).toBe("settling");
    if (state.phase === "settling") {
      expect(state.continueUp).toBe(true);
    }
  });

  test("pauses on error and caps consecutive auto-loads", () => {
    const err = transitionHistoryAutoLoad(INITIAL_HISTORY_AUTO_LOAD_STATE, {
      type: "sync",
      viewport: { scrollOffset: 0, viewportSize: 800, contentSize: 6000, timestampMs: 100, suppressed: false },
      boundary: boundary({ error: "Network failed" }),
    });
    expect(err.state.phase).toBe("paused-error");
    expect(err.shouldLoad).toBe(false);

    let state = INITIAL_HISTORY_AUTO_LOAD_STATE;
    let loads = 0;
    for (let i = 0; i < HISTORY_MAX_CONSECUTIVE_AUTO_LOADS + 2; i++) {
      const b = boundary({ cursor: `c${i}`, leadingItemId: `m${i}` });
      const res = transitionHistoryAutoLoad(state, {
        type: i === 0 ? "intent-up" : "layout-settled",
        viewport: { scrollOffset: 0, viewportSize: 800, contentSize: 4000, timestampMs: 100 + i * 50, suppressed: false },
        boundary: b,
      });
      if (res.shouldLoad) loads++;
      state = res.state;
      if (state.phase === "requesting") {
        state = transitionHistoryAutoLoad(state, {
          type: "sync",
          viewport: { scrollOffset: 0, viewportSize: 800, contentSize: 4000, timestampMs: 110 + i * 50, suppressed: false },
          boundary: boundary({ cursor: `c${i + 1}`, leadingItemId: `m${i + 1}` }),
        }).state;
      }
    }
    expect(loads).toBe(HISTORY_MAX_CONSECUTIVE_AUTO_LOADS);
  });
});

describe("submission anchor & anchored end space", () => {
  test("anchors only the first user message in a brand-new thread", () => {
    expect(
      resolveSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "msg_1",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBe("msg_1");
  });

  test("follow-up messages land at the bottom without anchoring", () => {
    expect(
      resolveSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "msg_2",
        hasStartedTurn: true,
        hasUserMessage: true,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBeNull();
  });

  test("resolves anchoredEndSpace across unsent-to-stored transition", () => {
    const rows = [
      { kind: "unsent", id: "msg_1" },
      { kind: "live", id: "msg_live" },
    ];
    expect(resolveAnchoredEndSpace(rows, "msg_1", (r) => r.id, 20)).toEqual({
      anchorIndex: 0,
      anchorOffset: 20,
    });
    expect(resolveAnchoredEndSpace(rows, null, (r) => r.id, 20)).toBeUndefined();
  });
});

describe("sameMessages", () => {
  test("recognizes identical message snapshots so network sync avoids redundant re-renders", () => {
    const a = [messageFixture({ content: "hi" })];
    const b = [{ ...a[0]! }];
    const c = [{ ...a[0]!, content: "changed" }];
    expect(sameMessages(a, b)).toBe(true);
    expect(sameMessages(a, c)).toBe(false);
  });
});

describe("first-screen progressive windowing & fixed row sizes", () => {
  test("sliceInitialFeedRows mounts only the newest window while opening at end and expands afterward", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ key: `r${i}` }));
    const initial = sliceInitialFeedRows(rows, false, true, 10);
    expect(initial).toHaveLength(10);
    expect(initial[0]!.key).toBe("r30");
    expect(initial[9]!.key).toBe("r39");
    expect(sliceInitialFeedRows(rows, true, true, 10)).toBe(rows);
    expect(sliceInitialFeedRows(rows, false, false, 10)).toBe(rows);
  });

  test("resolveChatFixedItemSize returns fixed heights for folded tool and one-line rows at 1x font scale", () => {
    const expanded = new Set<string>(["tools:open"]);
    expect(resolveChatFixedItemSize({ kind: "tools", key: "tools:closed", group: { live: false } }, expanded, 1)).toBe(
      FIXED_ROW_HEIGHTS.foldedTools,
    );
    expect(resolveChatFixedItemSize({ kind: "tools", key: "tools:open", group: { live: false } }, expanded, 1)).toBeUndefined();
    expect(resolveChatFixedItemSize({ kind: "tools", key: "tools:live", group: { live: true } }, expanded, 1)).toBeUndefined();
    expect(resolveChatFixedItemSize({ kind: "settled_handoff", key: "h1" }, expanded, 1)).toBe(
      FIXED_ROW_HEIGHTS.settledHandoff,
    );
    expect(resolveChatFixedItemSize({ kind: "waiting_note", key: "w1" }, expanded, 1)).toBe(
      FIXED_ROW_HEIGHTS.waitingNote,
    );
    expect(resolveChatFixedItemSize({ kind: "message", key: "m1" }, expanded, 1)).toBeUndefined();
    // Dynamic text scaling > 1 disables fixed sizes so rows never clip.
    expect(resolveChatFixedItemSize({ kind: "tools", key: "tools:closed", group: { live: false } }, expanded, 1.3)).toBeUndefined();
  });
});
