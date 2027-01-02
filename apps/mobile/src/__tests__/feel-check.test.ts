import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkOpenedAtEnd,
  evaluateWalk,
  findRawJsonError,
  measureAnchorShift,
  parseAccessibilityTree,
  parseGfxInfo,
  parseUiAutomatorXml,
  pickAnchorMessage,
  replayRecordedWalk,
  type RecordedWalkManifest,
  type StepResult,
} from "../../scripts/feel-check";

const SAMPLE_XML_OPEN_BROKEN_0227 = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="1" text="Parcels of this week" content-desc="" class="android.widget.TextView" bounds="[140,120][680,190]" clickable="false" scrollable="false" />
    <node index="2" text="The order list was checked again and every parcel left Monday." content-desc="" class="android.widget.TextView" bounds="[40,420][1000,540]" clickable="false" scrollable="false" />
    <node index="3" text="Two parcels still wait for the courier because the address was incomplete." content-desc="" class="android.widget.TextView" bounds="[40,900][1000,1040]" clickable="false" scrollable="false" />
    <node index="4" text="↓ Latest" content-desc="Jump to latest messages" class="android.view.ViewGroup" bounds="[820,1980][1040,2060]" clickable="true" scrollable="false" />
    <node index="5" text="" content-desc="Message Helm…" class="android.widget.EditText" bounds="[40,2120][920,2240]" clickable="true" scrollable="false" />
  </node>
</hierarchy>`;

const SAMPLE_XML_OPEN_SMOOTH = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="1" text="Parcels of this week" content-desc="" class="android.widget.TextView" bounds="[140,120][680,190]" clickable="false" scrollable="false" />
    <node index="2" text="The order list was checked again and every parcel left Monday." content-desc="" class="android.widget.TextView" bounds="[40,860][1000,980]" clickable="false" scrollable="false" />
    <node index="3" text="Newest message at the very bottom of the 400-message chat." content-desc="" class="android.widget.TextView" bounds="[40,1820][1000,1960]" clickable="false" scrollable="false" />
    <node index="4" text="" content-desc="Message Helm…" class="android.widget.EditText" bounds="[40,2120][920,2240]" clickable="true" scrollable="false" />
  </node>
</hierarchy>`;

const SAMPLE_GFX_JANKY = `
Applications Graphics Acceleration Info:
Stats since: 123456789ns
Total frames rendered: 180
Janky frames: 74 (41.11%)
50th percentile: 11ms
90th percentile: 34ms
95th percentile: 48ms
99th percentile: 92ms
Number Slow UI thread: 68
Number High input latency: 4
Number Slow bitmap uploads: 2
`;

const SAMPLE_GFX_SMOOTH = `
Total frames rendered: 240
Janky frames: 4 (1.67%)
50th percentile: 6ms
90th percentile: 11ms
95th percentile: 13ms
99th percentile: 16ms
Number Slow UI thread: 1
Number High input latency: 0
Number Slow bitmap uploads: 0
`;

describe("feel-check parsers and evaluators", () => {
  test("parses Android uiautomator XML and detects v0.2.27 opening above the end", () => {
    const brokenNodes = parseUiAutomatorXml(SAMPLE_XML_OPEN_BROKEN_0227);
    const brokenCheck = checkOpenedAtEnd(brokenNodes, {
      newestSnippet: "Newest message at the very bottom of the 400-message chat.",
    });
    expect(brokenCheck.ok).toBe(false);
    expect(brokenCheck.hasJumpLatest).toBe(true);
    expect(brokenCheck.newestVisible).toBe(false);

    const smoothNodes = parseUiAutomatorXml(SAMPLE_XML_OPEN_SMOOTH);
    const smoothCheck = checkOpenedAtEnd(smoothNodes, {
      newestSnippet: "Newest message at the very bottom of the 400-message chat.",
    });
    expect(smoothCheck.ok).toBe(true);
    expect(smoothCheck.hasJumpLatest).toBe(false);
    expect(smoothCheck.newestVisible).toBe(true);
  });

  test("parses agent-device snapshot JSON and measures anchor message movement in pixels", () => {
    const beforeJson = JSON.stringify({
      data: {
        nodes: [
          { ref: "@e1", type: "StaticText", label: "Parcels of this week", rect: { x: 120, y: 110, width: 500, height: 60 } },
          { ref: "@e2", type: "StaticText", label: "Two parcels still wait for the courier because the address was incomplete.", rect: { x: 40, y: 980, width: 960, height: 140 } },
        ],
      },
    });
    const afterStillJson = JSON.stringify({
      data: {
        nodes: [
          { ref: "@e2", type: "StaticText", label: "Two parcels still wait for the courier because the address was incomplete.", rect: { x: 40, y: 981, width: 960, height: 140 } },
        ],
      },
    });
    const afterJumpedJson = JSON.stringify({
      data: {
        nodes: [
          { ref: "@e2", type: "StaticText", label: "Two parcels still wait for the courier because the address was incomplete.", rect: { x: 40, y: 1142, width: 960, height: 140 } },
        ],
      },
    });

    const beforeNodes = parseAccessibilityTree(beforeJson);
    const anchor = pickAnchorMessage(beforeNodes, 2400);
    expect(anchor?.bounds.top).toBe(980);

    const stillShift = measureAnchorShift(parseAccessibilityTree(afterStillJson), anchor!);
    expect(stillShift).toMatchObject({ found: true, dy: 1 });

    const jumpShift = measureAnchorShift(parseAccessibilityTree(afterJumpedJson), anchor!);
    expect(jumpShift).toMatchObject({ found: true, dy: 162 });
  });

  test("parses dumpsys gfxinfo metrics accurately", () => {
    expect(parseGfxInfo(SAMPLE_GFX_JANKY)).toEqual({
      totalFrames: 180,
      jankyFrames: 74,
      jankyPct: 41.11,
      p50Ms: 11,
      p90Ms: 34,
      p95Ms: 48,
      p99Ms: 92,
      slowUiThread: 68,
      highInputLatency: 4,
      slowBitmapUploads: 2,
    });
    expect(parseGfxInfo(SAMPLE_GFX_SMOOTH).jankyPct).toBe(1.67);
  });

  test("detects raw JSON error screens", () => {
    const nodes = parseAccessibilityTree(JSON.stringify({
      nodes: [{ type: "StaticText", text: '{"error":{"code":"internal","message":"database is locked"}}', rect: { x: 20, y: 400, width: 1000, height: 300 } }],
    }));
    expect(findRawJsonError(nodes)).toContain('"error"');
  });

  test("evaluateWalk fails on v0.2.27 defects and passes when all rules hold", () => {
    const badSteps: StepResult[] = [
      {
        name: "open_long_chat",
        durationMs: 2200,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
        openAtEnd: { ok: false, hasJumpLatest: true, newestVisible: false, reason: '"Latest" jump button is already visible on open' },
      },
      {
        name: "older_load",
        durationMs: 2500,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
        mustNotMove: true,
        anchorShift: { found: false, text: "Two parcels still wait", beforeTop: 900, reason: "marked message disappeared from viewport" },
      },
      {
        name: "stream_at_end",
        durationMs: 3500,
        gfx: parseGfxInfo(SAMPLE_GFX_JANKY),
      },
      {
        name: "stream_end",
        durationMs: 4000,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
        mustNotMove: true,
        anchorShift: { found: true, text: "Two parcels still wait", beforeTop: 900, afterTop: 1085, dy: 185, dx: 0 },
      },
    ];
    const badVerdict = evaluateWalk(badSteps);
    expect(badVerdict.passed).toBe(false);
    expect(badVerdict.failures.map((f) => `${f.step}:${f.rule}`)).toEqual([
      "open_long_chat:open_at_end",
      "older_load:anchor_moved",
      "stream_at_end:frame_jank",
      "stream_end:anchor_moved",
    ]);

    const goodSteps: StepResult[] = [
      {
        name: "open_long_chat",
        durationMs: 1800,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
        openAtEnd: { ok: true, hasJumpLatest: false, newestVisible: true },
      },
      {
        name: "older_load",
        durationMs: 1600,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
        mustNotMove: true,
        anchorShift: { found: true, text: "Two parcels still wait", beforeTop: 900, afterTop: 901, dy: 1, dx: 0 },
      },
      {
        name: "stream_at_end",
        durationMs: 3500,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
      },
      {
        name: "stream_end",
        durationMs: 3200,
        gfx: parseGfxInfo(SAMPLE_GFX_SMOOTH),
        mustNotMove: true,
        anchorShift: { found: true, text: "Two parcels still wait", beforeTop: 900, afterTop: 900, dy: 0, dx: 0 },
      },
    ];
    const goodVerdict = evaluateWalk(goodSteps);
    expect(goodVerdict.passed).toBe(true);
    expect(goodVerdict.failures).toEqual([]);
  });

  test("replayRecordedWalk fails on recorded v0.2.27 trees/gfxinfo and passes on smooth recorded trees", () => {
    const tmp = mkdtempSync("/private/tmp/feel-check-test-");
    try {
      const makeXml = (lines: { text: string; label?: string; top: number; bottom: number }[]) =>
        `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">${lines
          .map((l) => `<node text="${l.text}" content-desc="${l.label ?? ""}" class="android.widget.TextView" bounds="[40,${l.top}][1000,${l.bottom}]" clickable="false" scrollable="false" />`)
          .join("")}</node></hierarchy>`;

      const newestLine = "Tracking numbers confirmed for all eighteen parcels shipped on Monday.";
      const anchorLine = "Two parcels still wait for the courier because the address was incomplete.";

      // v0.2.27 recorded fixture directory: opens above end with Latest button, older load loses anchor,
      // streaming drops 41% frames, stream end jumps anchor by 184 px.
      const brokenDir = join(tmp, "v0.2.27");
      const smoothDir = join(tmp, "smooth");
      Bun.spawnSync(["mkdir", "-p", brokenDir, smoothDir]);

      writeFileSync(join(brokenDir, "open.xml"), SAMPLE_XML_OPEN_BROKEN_0227);
      writeFileSync(join(brokenDir, "older-before.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(brokenDir, "older-after.xml"), makeXml([{ text: "Completely different older message after jump.", top: 820, bottom: 960 }]));
      writeFileSync(join(brokenDir, "stream-read-before.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(brokenDir, "stream-read-after.xml"), makeXml([{ text: anchorLine, top: 964, bottom: 1104 }]));
      writeFileSync(join(brokenDir, "stream-end-before.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(brokenDir, "stream-end-after.xml"), makeXml([{ text: anchorLine, top: 1084, bottom: 1224 }]));
      writeFileSync(join(brokenDir, "smooth.gfx"), SAMPLE_GFX_SMOOTH);
      writeFileSync(join(brokenDir, "janky.gfx"), SAMPLE_GFX_JANKY);

      const manifest: RecordedWalkManifest = {
        newestLong: newestLine,
        steps: [
          { name: "open_long_chat", durationMs: 2400, gfxFile: "smooth.gfx", treeFile: "open.xml", checkOpenAtEnd: "long" },
          { name: "older_load", durationMs: 2600, gfxFile: "smooth.gfx", beforeTreeFile: "older-before.xml", afterTreeFile: "older-after.xml", mustNotMove: true },
          { name: "stream_at_end", durationMs: 3500, gfxFile: "janky.gfx", treeFile: "open.xml" },
          { name: "stream_while_reading", durationMs: 3100, gfxFile: "janky.gfx", beforeTreeFile: "stream-read-before.xml", afterTreeFile: "stream-read-after.xml", mustNotMove: true },
          { name: "stream_end", durationMs: 4200, gfxFile: "smooth.gfx", beforeTreeFile: "stream-end-before.xml", afterTreeFile: "stream-end-after.xml", mustNotMove: true },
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
        "stream_end:anchor_moved",
      ]);

      // Smooth recorded fixture directory: opens at newest with no Latest pill, <= 2 px anchor movement, < 5% jank.
      writeFileSync(join(smoothDir, "open.xml"), makeXml([{ text: newestLine, top: 1820, bottom: 1960 }]));
      writeFileSync(join(smoothDir, "older-before.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(smoothDir, "older-after.xml"), makeXml([{ text: anchorLine, top: 901, bottom: 1041 }]));
      writeFileSync(join(smoothDir, "stream-read-before.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(smoothDir, "stream-read-after.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(smoothDir, "stream-end-before.xml"), makeXml([{ text: anchorLine, top: 900, bottom: 1040 }]));
      writeFileSync(join(smoothDir, "stream-end-after.xml"), makeXml([{ text: anchorLine, top: 902, bottom: 1042 }]));
      writeFileSync(join(smoothDir, "smooth.gfx"), SAMPLE_GFX_SMOOTH);
      writeFileSync(join(smoothDir, "janky.gfx"), SAMPLE_GFX_SMOOTH);
      writeFileSync(join(smoothDir, "manifest.json"), JSON.stringify(manifest, null, 2));

      const smoothVerdict = replayRecordedWalk(smoothDir);
      expect(smoothVerdict.passed).toBe(true);
      expect(smoothVerdict.failures).toEqual([]);

      // Also verify CLI exit codes directly: 1 for broken, 0 for smooth.
      const brokenCli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/feel-check.ts"), "--replay", brokenDir]);
      expect(brokenCli.exitCode).toBe(1);
      const smoothCli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/feel-check.ts"), "--replay", smoothDir]);
      expect(smoothCli.exitCode).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
