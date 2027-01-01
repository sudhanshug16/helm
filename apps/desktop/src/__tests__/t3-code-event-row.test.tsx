import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { isHandoffEventMessage, isT3EventMessage, parseHandoffEvent, parseT3Event, type MessageId, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { EventRow, Transcript } from "../components/chat";
import { useDeveloperMode } from "../lib/dev-mode";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { storeHarness } from "./helpers/store";

const threadId = "thr_01TESTTHREAD00000000000000" as ThreadId;
const { serverState } = storeHarness();
afterEach(() => useDeveloperMode.getState().resetForTests());

const CONTENT = [
  "T3 Code thread https://t3.test/t/42 (t3code_jalebi) settled: **completed**.",
  "Latest reply:",
  "Merged PR #42 and **CI is green**.",
].join("\n\n");

function message(index: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: `msg_01TESTMESSAGE00000000000${String(index).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: overrides.authorType ?? "system",
    authorId: overrides.authorId ?? "t3-mcp-watcher",
    authorName: overrides.authorName ?? "T3 Code",
    content: overrides.content ?? CONTENT,
    attachments: [],
    toolCalls: [],
    createdAt: overrides.createdAt ?? new Date(Date.UTC(2026, 11, 9, 10, 22, index)).toISOString(),
  };
}

function renderThread(messages: ThreadMessage[]) {
  const patch = { messages: { [threadId]: messages } } as Partial<HelmState>;
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
  return renderToStaticMarkup(<Transcript threadId={threadId} />);
}

describe("T3 Code event row", () => {
  test("detects watcher notes and parses a crisp one-line status", () => {
    expect(isT3EventMessage(message(1))).toBe(true);
    expect(isT3EventMessage(message(1, { authorId: "other", authorName: "T3 Code" }))).toBe(true);
    expect(isT3EventMessage(message(1, { authorId: "watcher", authorName: "Watcher" }))).toBe(false);
    expect(isT3EventMessage(message(1, { authorType: "agent" }))).toBe(false);

    expect(parseT3Event(CONTENT)).toMatchObject({ summary: "T3 Code completed", tone: "ok", url: "https://t3.test/t/42" });
    expect(parseT3Event("T3 Code thread t3-thr (t3code) settled: **idle**.").summary).toBe("T3 Code completed");
    const waiting = parseT3Event("T3 Code thread t3-thr (t3code) settled: **waiting_input**.");
    expect(waiting.summary).toBe("T3 Code waiting for input");
    expect(waiting.url).toBeUndefined();
    expect(parseT3Event("T3 Code thread t3-thr (t3code) settled: **failed**.").summary).toBe("T3 Code failed");
    expect(parseT3Event("T3 Code thread t3-thr (t3code) settled: **unknown**.").summary).toBe("T3 Code failed");
    expect(parseT3Event("T3 Code thread t3-thr (t3code) settled: **cancelled**.").summary).toBe("T3 Code cancelled");
    expect(parseT3Event("T3 Code thread t3-thr (t3code) settled: **still running**.").summary).toBe("T3 Code timed out");
  });

  test("a background chat's report gets the same collapsed row, titled by the chat", () => {
    const report = message(1, { authorId: "helm-handoff", authorName: "Background chat", content: 'Background chat "Read the \\"alert\\" code" (thr_01ABC) finished. The owner sees…\n\nRAW_REPORT_MARKER' });
    expect(isHandoffEventMessage(report)).toBe(true);
    expect(isT3EventMessage(report)).toBe(false);
    expect(parseHandoffEvent(report.content)).toMatchObject({ summary: 'Read the \\"alert\\" code finished', tone: "ok" });
    expect(parseHandoffEvent('Background chat "X" (thr_1) failed. …')).toMatchObject({ summary: "X failed", tone: "bad" });
    const html = renderThread([report]);
    expect(html).toContain('data-t3-code-event="collapsed"');
    expect(html).not.toContain("RAW_REPORT_MARKER");
  });

  test("is collapsed by default: status + thread link, no details, no avatar", () => {
    const msg = message(1);
    const ev = parseT3Event(msg.content);
    // Hidden when Developer Mode is off (handoff rows stay visible).
    expect(renderToStaticMarkup(<EventRow id={msg.id} event={ev} createdAt={msg.createdAt} />)).toBe("");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<EventRow id={msg.id} event={ev} createdAt={msg.createdAt} />);
    expect(html).toContain('data-t3-code-event="collapsed"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("T3 Code completed");
    expect(html).toContain('href="https://t3.test/t/42"');
    expect(html).not.toContain("data-t3-code-details");
    expect(html).not.toContain("Merged PR #42");
  });

  test("expanded shows the full Markdown details in a scroll-capped box with Copy", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const msg = message(1);
    const html = renderToStaticMarkup(<EventRow id={msg.id} event={parseT3Event(msg.content)} createdAt={msg.createdAt} defaultExpanded />);
    expect(html).toContain('data-t3-code-event="expanded"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("data-t3-code-details");
    expect(html).toContain("<strong>CI is green</strong>");
    expect(html).toContain('aria-label="Copy details"');
  });

  test("renders compactly in the unified transcript in Developer Mode, and hides T3 rows when off while keeping handoffs", () => {
      const handoff = message(4, { authorId: "helm-handoff", authorName: "Background chat", content: 'Background chat "Research" (thr_01XYZ) finished.' });
      const offHtml = renderThread([
        message(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Ship it via T3" }),
        message(2),
        handoff,
        message(3, { authorType: "agent", authorId: "agt_orch", authorName: "Helm", content: "T3 finished; PR is merged." }),
      ]);
      expect(offHtml).not.toContain("T3 Code completed");
      expect(offHtml).toContain("Research finished");
      expect(offHtml).toContain("T3 finished; PR is merged.");

      useDeveloperMode.getState().setDeveloperMode(true);
      const html = renderThread([
        message(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Ship it via T3" }),
        message(2),
        message(3, { authorType: "agent", authorId: "agt_orch", authorName: "Helm", content: "T3 finished; PR is merged." }),
      ]);
      expect(html).toContain('data-t3-code-event="collapsed"');
      expect(html).toContain("T3 Code completed");
      expect(html).not.toContain("Merged PR #42");
      // No full system chat turn: no "system" pill and no circular initial avatar for T3 Code.
      expect(html).not.toMatch(/<article[^>]*data-message-role="system"/);
      expect(html).not.toContain(">system<");
      expect(html).toContain("T3 finished; PR is merged.");
  });
});
