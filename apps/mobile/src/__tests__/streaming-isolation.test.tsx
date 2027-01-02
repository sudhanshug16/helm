import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { Profiler, createElement } from "react";
import { newId, type ThreadId } from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc, messageFixture, runFixture } from "./helpers/fixtures";

setDefaultTimeout(30_000);

const {
  ThreadConversation,
  MarkdownText,
  clearMarkdownCache,
  markdownParseStats,
  parseMarkdownBlocks,
  splitStreamingMarkdown,
  stabilizeStreamingTail,
} = await import("../components/chat");
const { outbox, pod, streamStore } = await import("../lib/helm");

const originalSocket = globalThis.WebSocket;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc> | undefined;

beforeEach(() => {
  resetNative();
  clearMarkdownCache();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  outbox.stop();
  streamStore.stop();
  await pod.forget();
  pod.stop();
  rpc?.restore();
  rpc = undefined;
  globalThis.WebSocket = originalSocket;
});

async function until(check: () => boolean, label = "condition") {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}. Screen: ${screen?.text().slice(-400)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("incremental streaming markdown & anti-flicker", () => {
  test("splits finished blocks cleanly without breaking fenced code or loose lists", () => {
    const md = [
      "## Summary",
      "",
      "First paragraph finished.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Streaming tail in progress",
    ].join("\n");
    const split = splitStreamingMarkdown(md);
    expect(split.committed).toEqual([
      "## Summary",
      "First paragraph finished.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    ]);
    expect(split.tail).toBe("Streaming tail in progress");
  });

  test("incomplete table header and separator parse as a table immediately without flickering", () => {
    const partialHeader = stabilizeStreamingTail("| Order | City | State |");
    expect(parseMarkdownBlocks(partialHeader)[0]?.type).toBe("table");

    const partialSep = stabilizeStreamingTail("| Order | City | State |\n|---|");
    expect(parseMarkdownBlocks(partialSep)[0]?.type).toBe("table");

    const partialRow = stabilizeStreamingTail("| Order | City | State |\n|---|---|---|\n| 1041 | Lis");
    const block = parseMarkdownBlocks(partialRow)[0];
    expect(block?.type).toBe("table");
    if (block?.type === "table") {
      expect(block.rows).toEqual([["1041", "Lis", ""]]);
    }
  });

  test("incomplete links, bold, code spans, list markers, and fence prefixes never flash raw syntax", () => {
    // Incomplete link hides partial URL cleanly.
    expect(stabilizeStreamingTail("See [Order 1042](https://example.com/ord")).toBe("See Order 1042");
    // Unclosed bold auto-closes cleanly.
    expect(stabilizeStreamingTail("Status is **shipped")).toBe("Status is **shipped**");
    // Dangling marker stripped.
    expect(stabilizeStreamingTail("Status is **")).toBe("Status is ");
    // Unclosed inline code auto-closes.
    expect(stabilizeStreamingTail("Run `bun test")).toBe("Run `bun test`");
    // Dangling list bullet stripped until text starts.
    expect(stabilizeStreamingTail("- Item one\n- ")).toBe("- Item one");
    // Dangling two-backtick fence prefix stripped until 3rd backtick arrives.
    expect(stabilizeStreamingTail("Before\n``")).toBe("Before");
    // Open code fence stays verbatim.
    const openCode = stabilizeStreamingTail("```ts\nconst x = 1;");
    expect(parseMarkdownBlocks(openCode)[0]).toEqual({
      type: "code",
      lang: "ts",
      code: "const x = 1;",
      open: true,
    });
  });

  test("finished paragraphs are parsed once and never re-parsed as later paragraphs stream", async () => {
    const p1 = "## Heading One";
    const p2 = "Finished paragraph with **bold** and `code`.";
    const p3 = "| A | B |\n|---|---|\n| 1 | 2 |";
    const committedPrefix = `${p1}\n\n${p2}\n\n${p3}\n\n`;

    let setText!: (next: string) => void;
    const React = await import("react");
    const StreamingHost = () => {
      const [text, update] = React.useState(`${committedPrefix}Start`);
      setText = update;
      return createElement(MarkdownText, { text, streaming: true });
    };

    markdownParseStats.reset();
    screen = await openScreen(createElement(StreamingHost));
    await until(() => screen!.text().includes("Start"), "initial stream");
    const initialBlocks = markdownParseStats.blocks;
    // p1, p2, p3 parse via Markdown; plain single-line "Start" hits the zero-parse fast path.
    expect(initialBlocks).toBe(3);

    // Now stream 10 more Markdown chunks into paragraph 4: ONLY the 1 tail block should parse each time (0 re-parses of p1/p2/p3).
    markdownParseStats.reset();
    for (let i = 0; i < 10; i++) {
      setText(`${committedPrefix}Start **chunk ${i}**`);
      await until(() => screen!.text().includes(`chunk ${i}`), `chunk ${i}`);
    }
    expect(markdownParseStats.blocks).toBe(10);
  });
});

describe("streaming row render isolation", () => {
  test("ChatConversation does 0 re-renders across 30 streamed text deltas while LiveMessageRow updates", async () => {
    const threadId = newId("thread") as ThreadId;
    const run = runFixture({ threadId, status: "running" });
    const history = Array.from({ length: 20 }, (_, i) =>
      messageFixture({
        threadId,
        authorType: i % 2 === 0 ? "owner" : "agent",
        content: `Settled message ${i}`,
      }),
    ).reverse();

    rpc = installRpc({
      "system.health": () => healthFixture(),
      "threads.messages": () => ({ items: history }),
      "runs.list": () => ({ items: [run] }),
      "chats.uis": () => ({ items: [] }),
      "threads.markRead": () => ({ ok: true }),
      "mesh.pods.list": () => ({ pods: [] }),
    });

    await pod.addPod("https://helm.example", "token");
    streamStore.start();
    pod.start();
    await until(() => pod.getSnapshot().state === "online", "pod online");

    let conversationHostRenders = 0;
    let subtreeCommits = 0;
    const TopContentProbe = () => {
      conversationHostRenders++;
      return null;
    };
    screen = await openScreen(
      createElement(
        Profiler,
        { id: "conversation", onRender: () => { subtreeCommits++; } },
        createElement(ThreadConversation, {
          threadId,
          roleName: "Helm",
          topContent: createElement(TopContentProbe),
        }),
      ),
    );
    await until(() => screen!.text().includes("Settled message 19"), "history rendered");

    // Start run and send first token to mount LiveMessageRow.
    const messageId = newId("message");
    streamStore.handle({ type: "run.started", run });
    streamStore.handle({ type: "message.delta", threadId, runId: run.id, messageId, delta: "Hello " });
    await until(() => screen!.text().includes("Hello"), "first streamed token");

    // Reset counters — subsequent text deltas must NOT re-render ThreadConversation or settled rows,
    // and LiveMessageRow must coalesce at ~50 ms cadence (far fewer commits than 30 deltas).
    conversationHostRenders = 0;
    subtreeCommits = 0;
    for (let i = 0; i < 30; i++) {
      streamStore.handle({ type: "message.delta", threadId, runId: run.id, messageId, delta: `tok${i} ` });
      await new Promise((r) => setTimeout(r, 2));
    }
    await until(() => screen!.text().includes("tok29"), "final streamed token");
    expect(conversationHostRenders).toBe(0);
    expect(subtreeCommits).toBeGreaterThan(0);
    expect(subtreeCommits).toBeLessThanOrEqual(8);
  });
});
