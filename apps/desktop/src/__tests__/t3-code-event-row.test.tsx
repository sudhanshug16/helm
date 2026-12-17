import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageId, ThreadId, ThreadMessage } from "@helm/protocol";
import { isT3CodeEvent, parseT3CodeEvent, T3CodeEventRow, ThreadMessages } from "../components/ThreadMessages";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

const threadId = "thr_01TESTTHREAD00000000000000" as ThreadId;
const serverState = useHelmStore.getInitialState();
const initialState: HelmState = { ...serverState };

afterEach(() => {
  Object.assign(serverState, initialState);
  useHelmStore.setState(initialState, true);
});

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

function renderThread(messages: ThreadMessage[], variant: "chat" | "drawer" | "document") {
  const patch = { messages: { [threadId]: messages } } as Partial<HelmState>;
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
  return renderToStaticMarkup(<ThreadMessages threadId={threadId} variant={variant} />);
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

  test("is collapsed by default: status + thread link, no details, no avatar", () => {
    const html = renderToStaticMarkup(<T3CodeEventRow message={message(1)} />);
    expect(html).toContain('data-t3-code-event="collapsed"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("T3 Code completed");
    expect(html).toContain('href="https://t3.test/t/42"');
    expect(html).not.toContain("data-t3-code-details");
    expect(html).not.toContain("Merged PR #42");
  });

  test("expanded shows the full Markdown details in a scroll-capped box with Copy", () => {
    const html = renderToStaticMarkup(<T3CodeEventRow message={message(1)} defaultExpanded />);
    expect(html).toContain('data-t3-code-event="expanded"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("data-t3-code-details");
    expect(html).toContain("max-h-96");
    expect(html).toContain("<strong>CI is green</strong>");
    expect(html).toContain('aria-label="Copy details"');
  });

  for (const variant of ["chat", "drawer", "document"] as const) {
    test(`renders compactly in the ${variant} transcript`, () => {
      const html = renderThread([
        message(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Ship it via T3" }),
        message(2),
        message(3, { authorType: "agent", authorId: "agt_orch", authorName: "Helm", content: "T3 finished; PR is merged." }),
      ], variant);
      expect(html).toContain('data-t3-code-event="collapsed"');
      expect(html).toContain("T3 Code completed");
      expect(html).not.toContain("Merged PR #42");
      // No full system chat turn: no "system" pill and no circular initial avatar for T3 Code.
      expect(html).not.toMatch(/<article[^>]*data-message-role="system"/);
      expect(html).not.toContain(">system<");
      expect(html).toContain("T3 finished; PR is merged.");
    });
  }
});
