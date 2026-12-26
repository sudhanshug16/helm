import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageId, ThreadId, ThreadMessage } from "@helm/protocol";
import { isHandoffResult, isT3CodeEvent, parseHandoffResult, parseT3CodeEvent, T3CodeEventRow, ThreadMessages } from "../components/ThreadMessages";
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
  return renderToStaticMarkup(<ThreadMessages threadId={threadId} />);
}

describe("T3 Code event row", () => {
  test("detects watcher notes and parses a crisp one-line status", () => {
    expect(isT3CodeEvent(message(1))).toBe(true);
    expect(isT3CodeEvent(message(1, { authorId: "other", authorName: "T3 Code" }))).toBe(true);
    expect(isT3CodeEvent(message(1, { authorId: "watcher", authorName: "Watcher" }))).toBe(false);
    expect(isT3CodeEvent(message(1, { authorType: "agent" }))).toBe(false);

    expect(parseT3CodeEvent(CONTENT)).toEqual({ summary: "T3 Code completed", tone: "ok", url: "https://t3.test/t/42" });
    expect(parseT3CodeEvent("T3 Code thread t3-thr (t3code) settled: **idle**.").summary).toBe("T3 Code completed");
    expect(parseT3CodeEvent("T3 Code thread t3-thr (t3code) settled: **waiting_input**.")).toMatchObject({ summary: "T3 Code waiting for input", url: undefined });
    expect(parseT3CodeEvent("T3 Code thread t3-thr (t3code) settled: **failed**.").summary).toBe("T3 Code failed");
    expect(parseT3CodeEvent("T3 Code thread t3-thr (t3code) settled: **unknown**.").summary).toBe("T3 Code failed");
    expect(parseT3CodeEvent("T3 Code thread t3-thr (t3code) settled: **cancelled**.").summary).toBe("T3 Code cancelled");
    expect(parseT3CodeEvent("T3 Code thread t3-thr (t3code) settled: **still running**.").summary).toBe("T3 Code timed out");
  });

  test("a background chat's report gets the same collapsed row, titled by the chat", () => {
    const report = message(1, { authorId: "helm-handoff", authorName: "Background chat", content: 'Background chat "Read the \\"alert\\" code" (thr_01ABC) finished. The owner sees…\n\nRAW_REPORT_MARKER' });
    expect(isHandoffResult(report)).toBe(true);
    expect(isT3CodeEvent(report)).toBe(false);
    expect(parseHandoffResult(report.content)).toEqual({ summary: 'Read the \\"alert\\" code finished', tone: "ok" });
    expect(parseHandoffResult('Background chat "X" (thr_1) failed. …')).toEqual({ summary: "X failed", tone: "bad" });
    const html = renderThread([report]);
    expect(html).toContain('data-t3-code-event="collapsed"');
    expect(html).not.toContain("RAW_REPORT_MARKER");
  });

  test("is collapsed by default: status + thread link, no details, no avatar", () => {
    // Hidden when Developer Mode is off (handoff rows stay visible).
    expect(renderToStaticMarkup(<T3CodeEventRow message={message(1)} />)).toBe("");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<T3CodeEventRow message={message(1)} />);
    expect(html).toContain('data-t3-code-event="collapsed"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("T3 Code completed");
    expect(html).toContain('href="https://t3.test/t/42"');
    expect(html).not.toContain("data-t3-code-details");
    expect(html).not.toContain("Merged PR #42");
  });

  test("expanded shows the full Markdown details in a scroll-capped box with Copy", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<T3CodeEventRow message={message(1)} defaultExpanded />);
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
