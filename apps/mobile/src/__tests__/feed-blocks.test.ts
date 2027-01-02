import { describe, expect, test } from "bun:test";
import { newId, timeline, type MessageId, type ThreadId } from "@helm/protocol";
import {
  assistantBlockKey,
  assistantFooterKey,
  clearFeedBlockCache,
  computeLiveCommittedLayout,
  expandTranscriptRows,
  extractLiveTailChunk,
  feedRowMatchesMessageId,
  MAX_CODE_CHUNK_LINES,
  MAX_LIST_CHUNK_ITEMS,
  MAX_PARAGRAPH_CHARS,
  MAX_QUOTE_CHUNK_LINES,
  MAX_TABLE_CHUNK_ROWS,
  splitMarkdownIntoFeedBlocks,
} from "../components/chat/feed-blocks";
import {
  FIXED_ROW_HEIGHTS,
  resolveChatFixedItemSize,
  resolveClampedEndOffset,
  resolveFeedRowSpacing,
} from "../components/chat/feed-scroll";
import type { LiveStream } from "../lib/stream-store";
import { messageFixture } from "./helpers/fixtures";

/** Builds a ~6,000-word rich Markdown answer with headings, long prose, 30-row tables, 60-line code blocks, lists, quotes, and images. */
function buildSixThousandWordAnswer(): string {
  const sections: string[] = [];
  const sentence = "Warehouse courier order tracking address number parcel list checked Monday morning. ";
  for (let s = 1; s <= 12; s++) {
    sections.push(`## Section ${s}: Warehouse Audit`);
    // Long ~150-word paragraph (~1,200 chars -> splits deterministically into <=720-char chunks).
    sections.push(sentence.repeat(14).trim());
    // 18-item ordered list -> splits cleanly into chunks of <=8 items.
    sections.push(
      Array.from({ length: 18 }, (_, i) => `${i + 1}. Parcel #${s * 100 + i + 1} verified at loading dock`).join("\n"),
    );
    if (s % 3 === 0) {
      // 30-row GFM table -> splits into 12 + 12 + 6 row chunks, each with header + separator.
      const rows = Array.from({ length: 30 }, (_, r) => `| ${s * 1000 + r} | Lisbon | shipped |`);
      sections.push(["| Order | City | State |", "|---|---|---|", ...rows].join("\n"));
    }
    if (s % 4 === 0) {
      // 60-line fenced code block -> splits into 22 + 22 + 16 line chunks.
      const codeLines = Array.from({ length: 60 }, (_, l) => `  const line_${l + 1} = items[${l}] ?? 0;`);
      sections.push(["```ts", ...codeLines, "```"].join("\n"));
    }
    if (s % 5 === 0) {
      // 16-line blockquote + standalone image.
      sections.push(Array.from({ length: 16 }, (_, q) => `> Audit note line ${q + 1} for batch ${s}.`).join("\n"));
      sections.push(`![Dock photo ${s}](/api/attachments/dock-${s}.png)`);
    }
  }
  return sections.join("\n\n");
}

describe("block-split feed rows (bounded height & zero-move streaming -> settled)", () => {
  test("splits a 6,000-word rich answer into bounded rows with zero monolithic blocks", () => {
    clearFeedBlockCache();
    const answer = buildSixThousandWordAnswer();
    const words = answer.trim().split(/\s+/).length;
    expect(words).toBeGreaterThan(5500);

    const chunks = splitMarkdownIntoFeedBlocks(answer, false);
    expect(chunks.length).toBeGreaterThan(60);

    for (const chunk of chunks) {
      expect(chunk.settled).toBe(true);
      const lines = chunk.markdown.split("\n");
      if (chunk.kind === "code") {
        // Opening + closing fence + at most MAX_CODE_CHUNK_LINES body lines.
        expect(lines.length).toBeLessThanOrEqual(MAX_CODE_CHUNK_LINES + 2);
      } else if (chunk.kind === "table") {
        // Header + separator + at most MAX_TABLE_CHUNK_ROWS data rows.
        expect(lines.length).toBeLessThanOrEqual(MAX_TABLE_CHUNK_ROWS + 2);
        expect(lines[0]).toContain("| Order |");
        expect(lines[1]).toContain("|---|");
      } else if (chunk.kind === "list") {
        expect(lines.length).toBeLessThanOrEqual(MAX_LIST_CHUNK_ITEMS);
      } else if (chunk.kind === "quote") {
        expect(lines.length).toBeLessThanOrEqual(MAX_QUOTE_CHUNK_LINES);
      } else if (chunk.kind === "paragraph") {
        expect(chunk.markdown.length).toBeLessThanOrEqual(MAX_PARAGRAPH_CHARS);
      }
    }
    expect(chunks.some((c) => c.kind === "image")).toBe(true);
    expect(chunks.some((c) => c.kind === "table")).toBe(true);
    expect(chunks.some((c) => c.kind === "code")).toBe(true);
  });

  test("preserves identical block keys and markdown from streaming through stream end (0 key/content churn)", () => {
    clearFeedBlockCache();
    const threadId = newId("thread") as ThreadId;
    const messageId = newId("message") as MessageId;
    const runId = newId("run");
    const fullText = [
      "## Summary",
      "",
      "First paragraph finished cleanly before the table arrives.",
      "",
      "| Order | City | State |",
      "|---|---|---|",
      ...Array.from({ length: 22 }, (_, i) => `| ${1000 + i} | Porto | sent |`),
      "",
      "```ts",
      ...Array.from({ length: 28 }, (_, i) => `const step${i} = ${i};`),
      "```",
      "",
      "Final closing paragraph at the very bottom.",
    ].join("\n");

    const finalChunks = splitMarkdownIntoFeedBlocks(fullText, false);
    expect(finalChunks.length).toBe(7); // heading, para, table(18), table(4), code(22), code(6), final para
    // Cut pieces of one table or code block mark continuedBelow / continuedFromPrev so they join with 0 px seam.
    expect(finalChunks[2]?.continuedBelow).toBe(true);
    expect(finalChunks[3]?.continuedFromPrev).toBe(true);
    expect(finalChunks[3]?.continuedBelow).toBeUndefined();
    expect(finalChunks[4]?.continuedBelow).toBe(true);
    expect(finalChunks[5]?.continuedFromPrev).toBe(true);
    expect(finalChunks[5]?.continuedBelow).toBeUndefined();

    // Stream progressively across 40 cut points: every settled chunk must already match its final key & markdown verbatim.
    for (let step = 1; step <= 40; step++) {
      const cut = Math.floor((fullText.length * step) / 40);
      const prefix = fullText.slice(0, cut);
      const liveChunks = splitMarkdownIntoFeedBlocks(prefix, true);
      for (const chunk of liveChunks) {
        if (!chunk.settled) continue;
        expect(chunk.kind).toBe(finalChunks[chunk.index]!.kind);
        expect(chunk.markdown).toBe(finalChunks[chunk.index]!.markdown);
      }
    }

    // Compare expanded LegendList keys right before stream ends vs immediately after message.created settles.
    const liveStream: LiveStream = {
      messageId,
      runId,
      text: fullText,
      tools: [],
      toolCalls: [],
      startedAt: 1000,
      updatedAt: 2000,
    };
    const liveLayout = computeLiveCommittedLayout(liveStream);
    const liveTimeline = timeline({
      threadId,
      messages: [],
      runs: [],
      live: [{ threadId, runId: runId as never, messageId, text: "", tools: [] }],
    });
    const liveFeedRows = expandTranscriptRows(liveTimeline, { liveLayout });
    const liveBlockKeys = liveFeedRows.map((r) => r.key);

    const settledMsg = messageFixture({ id: messageId, threadId, authorType: "agent", content: fullText });
    const settledTimeline = timeline({ threadId, messages: [settledMsg], runs: [] });
    const settledFeedRows = expandTranscriptRows(settledTimeline, { lastAssistantMessageId: messageId });
    const settledBlockKeys = settledFeedRows.filter((r) => r.kind === "assistant_block").map((r) => r.key);

    // Every single block key 0..6 is 100% identical across the streaming -> settled transition,
    // and the final live block keeps `sameMessageBelow: true` so stream end causes 0 px height change!
    const lastLiveRow = liveFeedRows[liveFeedRows.length - 1]!;
    expect(lastLiveRow.kind).toBe("live_tail");
    if (lastLiveRow.kind === "live_tail") {
      expect(lastLiveRow.sameMessageBelow).toBe(true);
    }
    expect(liveBlockKeys).toEqual(settledBlockKeys);
    expect(settledBlockKeys).toEqual(
      Array.from({ length: 7 }, (_, i) => assistantBlockKey(messageId, 0, i)),
    );
    const lastSettledBlock = settledFeedRows.filter((r) => r.kind === "assistant_block").at(-1);
    expect(lastSettledBlock?.kind === "assistant_block" && lastSettledBlock.sameMessageBelow).toBe(true);
    // Whole-message footer is appended with its own deterministic key and full copyBody.
    const footer = settledFeedRows.find((r) => r.kind === "assistant_footer");
    expect(footer?.key).toBe(assistantFooterKey(messageId));
    expect(footer?.kind === "assistant_footer" && footer.meta.copyBody).toContain("Final closing paragraph");
  });

  test("committed layout signature stays identical across token deltas inside the same growing block", () => {
    const messageId = newId("message") as MessageId;
    const base: LiveStream = {
      messageId,
      runId: newId("run"),
      text: "## Done heading\n\nFinished paragraph.\n\nGrowing ",
      tools: [],
      toolCalls: [],
      startedAt: 1000,
      updatedAt: 1000,
    };
    const first = computeLiveCommittedLayout(base);
    expect(first.items).toHaveLength(2); // heading + finished paragraph are already native settled rows!
    expect(first.tail).toEqual({ partIndex: 0, chunkIndex: 2, blockKind: "paragraph" });

    // Append 15 tokens inside block 2: signature MUST NOT change (0 ChatConversation / LegendList re-renders).
    let text = base.text;
    for (let i = 0; i < 15; i++) {
      text += `word${i} `;
      const next = computeLiveCommittedLayout({ ...base, text });
      expect(next.signature).toBe(first.signature);
      const tailChunk = extractLiveTailChunk({ ...base, text }, 0, 2);
      expect(tailChunk?.markdown).toContain(`word${i}`);
    }

    // Adding a blank line + new block advances the signature ONCE and promotes block 2.
    const afterCommit = computeLiveCommittedLayout({ ...base, text: `${text}\n\nNext block` });
    expect(afterCommit.signature).not.toBe(first.signature);
    expect(afterCommit.items).toHaveLength(3);
    expect(afterCommit.tail).toEqual({ partIndex: 0, chunkIndex: 3, blockKind: "paragraph" });
  });

  test("jump-to-message, intra-message spacing, and fixed row sizes work with expanded block keys at 1.0x and 1.5x", () => {
    const threadId = newId("thread") as ThreadId;
    const messageId = newId("message") as MessageId;
    const msg = messageFixture({
      id: messageId,
      threadId,
      authorType: "agent",
      content: "First block.\n\n---\n\nSecond block.",
    });
    const rows = expandTranscriptRows(timeline({ threadId, messages: [msg], runs: [] }), {
      lastAssistantMessageId: messageId,
    });

    // First block matches messageId for jump-to-message & search hits.
    expect(rows.findIndex((r) => feedRowMatchesMessageId(r, messageId))).toBe(0);
    // Intra-message blocks have tight spacing (`sameMessageBelow: true`).
    expect(rows[0]?.kind === "assistant_block" && rows[0].sameMessageBelow).toBe(true);
    expect(rows[1]?.kind === "assistant_block" && rows[1].blockKind === "rule").toBe(true);
    // Rule & footer get deterministic fixed heights at 1.0x and disable cleanly at 1.5x text scale.
    const empty = new Set<string>();
    expect(resolveChatFixedItemSize(rows[1]!, empty, 1.0)).toBe(FIXED_ROW_HEIGHTS.ruleInMessage);
    expect(resolveChatFixedItemSize(rows[1]!, empty, 1.5)).toBeUndefined();
    const footer = rows[rows.length - 1]!;
    expect(resolveChatFixedItemSize(footer, empty, 1.0)).toBe(FIXED_ROW_HEIGHTS.assistantFooter);
    expect(resolveChatFixedItemSize(footer, empty, 1.5)).toBeUndefined();
  });

  test("resolveClampedEndOffset catches Android LegendList scrollY overshoot past real end", () => {
    // Normal scroll at real end (`contentLength` already includes `contentInsetEnd`): no clamp needed.
    expect(
      resolveClampedEndOffset({ scroll: 9000, contentLength: 9740, scrollLength: 740 }),
    ).toBeNull();
    // Small rounding jitter (<= 24 px): no clamp needed.
    expect(
      resolveClampedEndOffset({ scroll: 9020, contentLength: 9740, scrollLength: 740 }),
    ).toBeNull();
    // Unclamped Android LegendList scrollTo pushed scrollY 1,500 px past maxScroll (blank screen bug!).
    expect(
      resolveClampedEndOffset({ scroll: 10_500, contentLength: 9740, scrollLength: 740 }),
    ).toBe(9000);
    // Short content shorter than viewport: clamps cleanly to 0.
    expect(
      resolveClampedEndOffset({ scroll: 1400, contentLength: 500, scrollLength: 740 }),
    ).toBe(0);
  });

  test("resolveFeedRowSpacing keeps 12px between blocks, 18px above / 6px below headings, 0px on cut pieces, and 0px shift on stream end", () => {
    // First heading in a message: 0px top, 6px below.
    expect(
      resolveFeedRowSpacing({ kind: "assistant_block", partIndex: 0, chunkIndex: 0, blockKind: "heading", sameMessageBelow: true }),
    ).toEqual({ paddingTop: 0, paddingBottom: 6 });
    // Later heading: 6px top + 12px bottom of preceding block = 18px above, 6px below.
    expect(
      resolveFeedRowSpacing({ kind: "assistant_block", partIndex: 0, chunkIndex: 2, blockKind: "heading", sameMessageBelow: true }),
    ).toEqual({ paddingTop: 6, paddingBottom: 6 });
    // Paragraph, list, quote, table: 12px gap between blocks, identical while live_tail and after settling.
    const livePara = resolveFeedRowSpacing({ kind: "live_tail", partIndex: 0, chunkIndex: 3, blockKind: "paragraph", sameMessageBelow: true });
    const settledPara = resolveFeedRowSpacing({ kind: "assistant_block", partIndex: 0, chunkIndex: 3, blockKind: "paragraph", sameMessageBelow: true });
    expect(livePara).toEqual({ paddingTop: 0, paddingBottom: 12 });
    expect(settledPara).toEqual(livePara);
    // Cut pieces of one table or code block join with 0 px seam.
    expect(
      resolveFeedRowSpacing({ kind: "assistant_block", partIndex: 0, chunkIndex: 4, blockKind: "table", sameMessageBelow: true, continuedBelow: true }),
    ).toEqual({ paddingTop: 0, paddingBottom: 0 });
    expect(
      resolveFeedRowSpacing({ kind: "assistant_block", partIndex: 0, chunkIndex: 5, blockKind: "code", sameMessageBelow: true, continuedBelow: true }),
    ).toEqual({ paddingTop: 0, paddingBottom: 0 });
  });
});
