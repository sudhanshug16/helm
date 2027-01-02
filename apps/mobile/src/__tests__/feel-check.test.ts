import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkOpenedAtEnd,
  evaluateWalk,
  extractVisibleSnippet,
  findComposerFieldRef,
  findRawJsonError,
  findSendButtonRef,
  formatSummaryMarkdown,
  measureAnchorShift,
  parseAgentDeviceSnapshot,
  parsePerfFrames,
  pickAnchorMessage,
  readWorldThreadsFromDb,
  replayRecordedWalk,
  summarizeMultiRun,
  type RecordedWalkManifest,
  type StepResult,
} from "../../scripts/feel-check";

/** Recorded OnePlus 7 Pro (GM1911, Android 31) `agent-device snapshot --json` excerpt: old app opening above end. */
const GM1911_OPEN_ABOVE_END = JSON.stringify({
  success: true,
  data: {
    nodes: [
      {
        index: 0,
        type: "android.widget.TextView",
        label: "13:20",
        bundleId: "com.android.systemui",
        rect: { x: 76, y: 0, width: 119, height: 110 },
        visibleToUser: true,
        systemBar: "status",
        ref: "e1",
        kind: "text",
      },
      {
        index: 1,
        type: "android.view.ViewGroup",
        label: "Parcels of this week",
        bundleId: "dev.helm.mobile",
        rect: { x: 186, y: 165, width: 708, height: 65 },
        visibleToUser: true,
        ref: "e29",
        kind: "group",
      },
      {
        index: 2,
        type: "android.widget.ScrollView",
        bundleId: "dev.helm.mobile",
        rect: { x: 0, y: 318, width: 1080, height: 1784 },
        visibleToUser: true,
        scrollable: true,
        ref: "e32",
        kind: "scroll-area",
      },
      {
        index: 3,
        type: "android.widget.TextView",
        label: "With of the address short Monday again has for the to so short so complete the was.",
        bundleId: "dev.helm.mobile",
        rect: { x: 204, y: 1221, width: 792, height: 132 },
        visibleToUser: true,
        ref: "e45",
        kind: "text",
      },
      {
        index: 4,
        type: "android.view.ViewGroup",
        label: "Jump to latest messages",
        text: "↓ Latest",
        bundleId: "dev.helm.mobile",
        rect: { x: 820, y: 1960, width: 220, height: 80 },
        visibleToUser: true,
        clickable: true,
        ref: "e64",
        kind: "button",
      },
      {
        index: 5,
        type: "android.widget.EditText",
        label: "Message Helm…",
        bundleId: "dev.helm.mobile",
        rect: { x: 192, y: 2129, width: 540, height: 133 },
        visibleToUser: true,
        editable: true,
        ref: "e69",
        kind: "text-field",
      },
      {
        index: 6,
        type: "android.view.ViewGroup",
        label: "Send",
        bundleId: "dev.helm.mobile",
        rect: { x: 912, y: 2130, width: 132, height: 132 },
        visibleToUser: true,
        clickable: true,
        ref: "e71",
        kind: "button",
      },
    ],
  },
});

/** Recorded OnePlus 7 Pro `agent-device snapshot --json` excerpt: smooth app opening at newest message. */
const GM1911_OPEN_AT_END = JSON.stringify({
  success: true,
  data: {
    nodes: [
      {
        index: 0,
        type: "android.widget.ScrollView",
        bundleId: "dev.helm.mobile",
        rect: { x: 0, y: 318, width: 1080, height: 1784 },
        visibleToUser: true,
        scrollable: true,
        ref: "e10",
        kind: "scroll-area",
      },
      {
        index: 1,
        type: "android.widget.TextView",
        label: "Warehouse still was parcel order every was checked.",
        bundleId: "dev.helm.mobile",
        rect: { x: 42, y: 1840, width: 996, height: 96 },
        visibleToUser: true,
        ref: "e22",
        kind: "text",
      },
      {
        index: 2,
        type: "android.widget.EditText",
        label: "Message Helm…",
        bundleId: "dev.helm.mobile",
        rect: { x: 192, y: 2129, width: 540, height: 133 },
        visibleToUser: true,
        editable: true,
        ref: "e25",
        kind: "text-field",
      },
      {
        index: 3,
        type: "android.view.ViewGroup",
        label: "Send now",
        bundleId: "dev.helm.mobile",
        rect: { x: 912, y: 2130, width: 132, height: 132 },
        visibleToUser: true,
        clickable: true,
        ref: "e27",
        kind: "button",
      },
    ],
  },
});

/** Recorded OnePlus 7 Pro `agent-device perf frames --json` output during streaming (31% late). */
const GM1911_FRAMES_JANKY = JSON.stringify({
  success: true,
  data: {
    platform: "android",
    device: "GM1911",
    metrics: {
      fps: {
        available: true,
        totalFrameCount: 29,
        droppedFrameCount: 9,
        droppedFramePercent: 31,
        sampleWindowMs: 6615,
        frameDeadlineMs: 16.7,
        refreshRateHz: 59.9,
        worstWindows: [
          { startOffsetMs: 1143, endOffsetMs: 1652, missedDeadlineFrameCount: 3, worstFrameMs: 48.1 },
          { startOffsetMs: 2646, endOffsetMs: 2673, missedDeadlineFrameCount: 1, worstFrameMs: 27.1 },
        ],
      },
    },
  },
});

/** Smooth `agent-device perf frames --json` output (1.7% late). */
const GM1911_FRAMES_SMOOTH = JSON.stringify({
  success: true,
  data: {
    platform: "android",
    device: "GM1911",
    metrics: {
      fps: {
        available: true,
        totalFrameCount: 120,
        droppedFrameCount: 2,
        droppedFramePercent: 1.7,
        sampleWindowMs: 2100,
        frameDeadlineMs: 16.7,
        refreshRateHz: 59.9,
        worstWindows: [{ startOffsetMs: 100, endOffsetMs: 150, missedDeadlineFrameCount: 1, worstFrameMs: 18.4 }],
      },
    },
  },
});

describe("feel-check real-phone (agent-device) parsers and evaluators", () => {
  test("parses OnePlus GM1911 snapshot JSON, strips SystemUI bars, and checks open-at-end", () => {
    const brokenNodes = parseAgentDeviceSnapshot(GM1911_OPEN_ABOVE_END, "dev.helm.mobile");
    // SystemUI clock node (e1) is excluded.
    expect(brokenNodes.some((n) => n.label === "13:20")).toBe(false);
    expect(findComposerFieldRef(brokenNodes)).toBe("@e69");
    expect(findSendButtonRef(brokenNodes)).toEqual({ ref: "@e71", label: "Send" });

    const brokenCheck = checkOpenedAtEnd(brokenNodes, {
      newestSnippet: extractVisibleSnippet("1. Warehouse still was parcel order every was checked.\n2. Next item."),
    });
    expect(brokenCheck.ok).toBe(false);
    expect(brokenCheck.hasJumpLatest).toBe(true);
    expect(brokenCheck.newestVisible).toBe(false);

    const smoothNodes = parseAgentDeviceSnapshot(GM1911_OPEN_AT_END, "dev.helm.mobile");
    expect(findSendButtonRef(smoothNodes)).toEqual({ ref: "@e27", label: "Send now" });
    const smoothCheck = checkOpenedAtEnd(smoothNodes, {
      newestSnippet: extractVisibleSnippet("1. Warehouse still was parcel order every was checked."),
    });
    expect(smoothCheck.ok).toBe(true);
    expect(smoothCheck.hasJumpLatest).toBe(false);
    expect(smoothCheck.newestVisible).toBe(true);

    // Long multi-paragraph reply: open-at-end checks the END of the newest message (not its off-screen top).
    const longReply = [
      "Opening top paragraph that scrolls above the viewport on a 1,800-char reply.",
      "",
      "Middle code block and table content.",
      "",
      "Warehouse still was parcel order every was checked.",
    ].join("\n");
    expect(extractVisibleSnippet(longReply)).toBe("Warehouse still was parcel order every was checked.");
    expect(checkOpenedAtEnd(smoothNodes, { newestSnippet: extractVisibleSnippet(longReply) }).ok).toBe(true);
  });

  test("findSendButtonRef matches old 'Send message' as well as new 'Send' and 'Send now'", () => {
    const oldAppSnap = JSON.stringify({
      success: true,
      data: {
        nodes: [
          { ref: "e80", kind: "button", label: "Send message", bundleId: "dev.helm.mobile", rect: { x: 900, y: 2130, width: 140, height: 130 }, visibleToUser: true },
        ],
      },
    });
    expect(findSendButtonRef(parseAgentDeviceSnapshot(oldAppSnap, "dev.helm.mobile"))).toEqual({
      ref: "@e80",
      label: "Send message",
    });
  });

  test("picks an in-feed message anchor and detects the real -488 px older-load jump", () => {
    const beforeNodes = parseAgentDeviceSnapshot(GM1911_OPEN_ABOVE_END, "dev.helm.mobile");
    const anchor = pickAnchorMessage(beforeNodes);
    expect(anchor).toMatchObject({
      text: "With of the address short Monday again has for the to so short so complete the was.",
      bounds: { top: 1221 },
    });

    const afterJumped = JSON.stringify({
      success: true,
      data: {
        nodes: [
          {
            ref: "e45",
            kind: "text",
            label: "With of the address short Monday again has for the to so short so complete the was.",
            bundleId: "dev.helm.mobile",
            rect: { x: 204, y: 733, width: 792, height: 132 },
            visibleToUser: true,
          },
        ],
      },
    });
    expect(measureAnchorShift(parseAgentDeviceSnapshot(afterJumped, "dev.helm.mobile"), anchor!)).toMatchObject({
      found: true,
      beforeTop: 1221,
      afterTop: 733,
      dy: -488,
    });
  });

  test("parses `agent-device perf frames --json` even with a leading CLI update notice", () => {
    const withNotice = `Update available: agent-device 0.22.0 -> 0.22.23.\n${GM1911_FRAMES_JANKY}`;
    expect(parsePerfFrames(withNotice)).toEqual({
      available: true,
      totalFrames: 29,
      droppedFrames: 9,
      droppedPct: 31,
      frameDeadlineMs: 16.7,
      refreshRateHz: 59.9,
      worstFrameMs: 48.1,
      sampleWindowMs: 6615,
    });
    expect(parsePerfFrames(GM1911_FRAMES_SMOOTH).droppedPct).toBe(1.7);
  });

  test("reads `thread_messages` (not `messages`) from world SQLite DB", () => {
    const tmp = mkdtempSync(join(tmpdir(), "feel-check-db-"));
    try {
      const dbPath = join(tmp, "helm.db");
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE thread_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      `);
      db.run("INSERT INTO threads (id, title) VALUES (?, ?)", ["thr_long", "Parcels of this week"]);
      db.run("INSERT INTO threads (id, title) VALUES (?, ?)", ["thr_second", "Weekly numbers"]);
      db.run("INSERT INTO thread_messages (id, thread_id, content, created_at) VALUES (?, ?, ?, ?)", [
        "msg_1", "thr_long", "1. Warehouse still was parcel order every was checked.\n2. Second line.", "2027-01-02T07:38:31.597Z",
      ]);
      db.run("INSERT INTO thread_messages (id, thread_id, content, created_at) VALUES (?, ?, ?, ?)", [
        "msg_2", "thr_second", "## What I found\n\n- **Shipped:** Parcel left Monday.", "2027-01-02T07:39:00.000Z",
      ]);
      db.close();

      const found = readWorldThreadsFromDb(dbPath, { secondTitle: "Weekly numbers" });
      expect(found).toEqual({
        longId: "thr_long",
        secondId: "thr_second",
        longNewest: "Warehouse still was parcel order every was checked.",
        secondNewest: "Shipped: Parcel left Monday.",
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("detects raw JSON error screens and summarizes 3 runs by median", () => {
    const errNodes = parseAgentDeviceSnapshot(JSON.stringify({
      success: true,
      data: {
        nodes: [{
          ref: "e2",
          kind: "text",
          text: '{"error":{"code":"internal","message":"database is locked"}}',
          bundleId: "dev.helm.mobile",
          rect: { x: 20, y: 400, width: 1000, height: 300 },
          visibleToUser: true,
        }],
      },
    }));
    expect(findRawJsonError(errNodes)).toContain('"error"');

    const mkRun = (droppedPct: number, dy: number): StepResult[] => [
      {
        name: "older_load",
        durationMs: 36000,
        frames: { available: true, totalFrames: 90, droppedFrames: Math.round(90 * droppedPct / 100), droppedPct, worstFrameMs: 31 },
        mustNotMove: true,
        anchorShift: { found: true, text: "Anchor", beforeTop: 1221, afterTop: 1221 + dy, dy, dx: 0 },
      },
    ];
    const summary = summarizeMultiRun([
      evaluateWalk(mkRun(1.2, -488)),
      evaluateWalk(mkRun(3.3, -488)),
      evaluateWalk(mkRun(2.2, -488)),
    ]);
    expect(summary.passed).toBe(false);
    expect(summary.steps[0]).toMatchObject({ name: "older_load", droppedPct: 2.2, anchorDy: -488, passed: false });
    expect(formatSummaryMarkdown(summary)).toContain("-488 px");
  });

  test("replayRecordedWalk fails on recorded GM1911 before-trees and passes on smooth recorded trees", () => {
    const tmp = mkdtempSync(join(tmpdir(), "feel-check-replay-"));
    try {
      const makeSnap = (lines: { text: string; top: number; bottom: number }[]) => JSON.stringify({
        success: true,
        data: {
          nodes: [
            { ref: "e1", kind: "scroll-area", bundleId: "dev.helm.mobile", rect: { x: 0, y: 318, width: 1080, height: 1784 }, visibleToUser: true, scrollable: true },
            ...lines.map((l, i) => ({
              ref: `e${i + 2}`,
              kind: "text",
              label: l.text,
              bundleId: "dev.helm.mobile",
              rect: { x: 42, y: l.top, width: 996, height: l.bottom - l.top },
              visibleToUser: true,
            })),
          ],
        },
      });

      const newestLine = "Warehouse still was parcel order every was checked.";
      const anchorLine = "With of the address short Monday again has for the to so short so complete the was.";

      const brokenDir = join(tmp, "before-gm1911");
      const smoothDir = join(tmp, "smooth");
      Bun.spawnSync(["mkdir", "-p", brokenDir, smoothDir]);

      writeFileSync(join(brokenDir, "open.json"), GM1911_OPEN_ABOVE_END);
      writeFileSync(join(brokenDir, "older-before.json"), makeSnap([{ text: anchorLine, top: 1221, bottom: 1353 }]));
      writeFileSync(join(brokenDir, "older-after.json"), makeSnap([{ text: anchorLine, top: 733, bottom: 865 }]));
      writeFileSync(join(brokenDir, "stream-read-before.json"), makeSnap([{ text: anchorLine, top: 1116, bottom: 1248 }]));
      writeFileSync(join(brokenDir, "stream-read-after.json"), makeSnap([{ text: anchorLine, top: 1180, bottom: 1312 }]));
      writeFileSync(join(brokenDir, "smooth.frames.json"), GM1911_FRAMES_SMOOTH);
      writeFileSync(join(brokenDir, "janky.frames.json"), GM1911_FRAMES_JANKY);

      const manifest: RecordedWalkManifest = {
        pkg: "dev.helm.mobile",
        newestLong: newestLine,
        steps: [
          { name: "open_long_chat", durationMs: 8333, framesFile: "smooth.frames.json", treeFile: "open.json", checkOpenAtEnd: "long" },
          { name: "older_load", durationMs: 36821, framesFile: "smooth.frames.json", beforeTreeFile: "older-before.json", afterTreeFile: "older-after.json", mustNotMove: true },
          { name: "stream_at_end", durationMs: 6901, framesFile: "janky.frames.json", treeFile: "open.json" },
          { name: "stream_while_reading", durationMs: 16824, framesFile: "janky.frames.json", beforeTreeFile: "stream-read-before.json", afterTreeFile: "stream-read-after.json", mustNotMove: true },
        ],
      };
      writeFileSync(join(brokenDir, "manifest.json"), JSON.stringify(manifest, null, 2));

      const brokenVerdict = replayRecordedWalk(brokenDir);
      expect(brokenVerdict.passed).toBe(false);
      expect(brokenVerdict.failures.map((f) => `${f.step}:${f.rule}`)).toEqual([
        "open_long_chat:open_at_end",
        "older_load:anchor_moved",
        "stream_at_end:frame_jank",
        "stream_while_reading:anchor_moved",
        "stream_while_reading:frame_jank",
      ]);

      writeFileSync(join(smoothDir, "open.json"), GM1911_OPEN_AT_END);
      writeFileSync(join(smoothDir, "older-before.json"), makeSnap([{ text: anchorLine, top: 1221, bottom: 1353 }]));
      writeFileSync(join(smoothDir, "older-after.json"), makeSnap([{ text: anchorLine, top: 1222, bottom: 1354 }]));
      writeFileSync(join(smoothDir, "stream-read-before.json"), makeSnap([{ text: anchorLine, top: 1116, bottom: 1248 }]));
      writeFileSync(join(smoothDir, "stream-read-after.json"), makeSnap([{ text: anchorLine, top: 1116, bottom: 1248 }]));
      writeFileSync(join(smoothDir, "smooth.frames.json"), GM1911_FRAMES_SMOOTH);
      writeFileSync(join(smoothDir, "janky.frames.json"), GM1911_FRAMES_SMOOTH);
      writeFileSync(join(smoothDir, "manifest.json"), JSON.stringify(manifest, null, 2));

      const smoothVerdict = replayRecordedWalk(smoothDir);
      expect(smoothVerdict.passed).toBe(true);
      expect(smoothVerdict.failures).toEqual([]);

      // Also verify CLI exit codes directly: 1 for before-GM1911, 0 for smooth.
      const brokenCli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/feel-check.ts"), "--replay", brokenDir]);
      expect(brokenCli.exitCode).toBe(1);
      const smoothCli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/feel-check.ts"), "--replay", smoothDir]);
      expect(smoothCli.exitCode).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
