import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { ContextRingGauge, contextRingMetrics, DEFAULT_CONTEXT_LIMIT } from "../components/ContextRingGauge";
import { Composer, FOLLOWUP_SHORTCUT, type ComposerDelivery } from "../components/ui";
import {
  addQuoteDraft, clearAllQuoteDrafts, formatQuotesForMessage, getQuoteDrafts, QUOTE_STORAGE_PREFIX, updateQuoteComment,
} from "../lib/composer-quotes";
import { clearAllDrafts } from "../lib/drafts";
import { isMac } from "../lib/presentation";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

let dom: TestDom;

beforeAll(async () => { dom = await installDom(); });
afterEach(async () => {
  await dom.cleanup();
  clearAllQuoteDrafts();
  clearAllDrafts();
  sessionStorage.clear();
  localStorage.clear();
});
afterAll(() => dom.restore());

const fire = (node: EventTarget, event: Event) => act(async () => { node.dispatchEvent(event); });

describe("composer-quotes comments & serialization", () => {
  test("updateQuoteComment persists, updates, and clears comments in sessionStorage", async () => {
    addQuoteDraft("chat:1", { text: "Check staging", author: "Helm", messageId: "msg_1" });
    const id = getQuoteDrafts("chat:1")[0]!.id;

    updateQuoteComment("chat:1", id, "  Double check migrations  ");
    expect(getQuoteDrafts("chat:1")[0]!.comment).toBe("Double check migrations");
    const persisted = JSON.parse(sessionStorage.getItem(`${QUOTE_STORAGE_PREFIX}chat:1`)!);
    expect(persisted).toMatchObject([{ id, text: "Check staging", comment: "Double check migrations" }]);

    // Reloaded module restores the comment cleanly.
    const reloaded = await import(`../lib/composer-quotes?comment_reload=${Date.now()}`) as typeof import("../lib/composer-quotes");
    expect(reloaded.getQuoteDrafts("chat:1")).toEqual([{
      id, text: "Check staging", author: "Helm", messageId: "msg_1", comment: "Double check migrations",
    }]);

    // Clearing via blank string removes the comment field.
    updateQuoteComment("chat:1", id, "   ");
    expect(getQuoteDrafts("chat:1")[0]!.comment).toBeUndefined();
  });

  test("formatQuotesForMessage stays 100% backward compatible for plain quotes", () => {
    expect(formatQuotesForMessage([{ text: "q1" }], "body")).toBe("> q1\n\nbody");
    expect(formatQuotesForMessage([{ text: "q1" }, { text: "q2" }], "body")).toBe("> q1\n\n> q2\n\nbody");
    expect(formatQuotesForMessage([{ text: "q1", comment: "   " }], "body")).toBe("> q1\n\nbody");
    // Markdown links like [1](https://...) do not trigger citation numbering.
    expect(formatQuotesForMessage([{ text: "q1" }], "See [1](https://example.com)")).toBe("> q1\n\nSee [1](https://example.com)");
  });

  test("formatQuotesForMessage binds comments and [i] citation references clearly", () => {
    expect(formatQuotesForMessage([{ text: "Check staging", comment: "Check DB too" }], "Ready?")).toBe(
      "> Check staging\nNote: Check DB too\n\nReady?",
    );
    expect(formatQuotesForMessage([{ text: "Check staging", comment: "Check DB too" }], "")).toBe(
      "> Check staging\nNote: Check DB too",
    );
    expect(formatQuotesForMessage([
      { text: "Alpha\nBeta", comment: "Why Beta?" },
      { text: "Gamma" },
    ], "Please compare")).toBe(
      "[1]\n> Alpha\n> Beta\nNote: Why Beta?\n\n[2]\n> Gamma\n\nPlease compare",
    );
    expect(formatQuotesForMessage([
      { text: "Alpha" },
      { text: "Gamma" },
    ], "Compare [1] with [2]")).toBe(
      "[1]\n> Alpha\n\n[2]\n> Gamma\n\nCompare [1] with [2]",
    );
  });
});

describe("ComposerQuotes citation chips & popover", () => {
  test("renders numbered chips, annotates via popover, inserts [i], jumps to source, and sends commented markdown", async () => {
    const key = "thread:quotes";
    addQuoteDraft(key, { text: "Check staging first", author: "Helm", messageId: "msg_1" });
    addQuoteDraft(key, { text: "Then deploy to prod", author: "Asha", messageId: "msg_2" });
    const jumped: string[] = [];
    const sent: string[] = [];

    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        draftKey={key}
        onJumpToMessage={(id) => jumped.push(id)}
        send={async (text) => { sent.push(text); }}
      />,
    );

    const list = container.querySelector('ul[aria-label="Quotes"]');
    expect(list).not.toBeNull();
    const chips = [...container.querySelectorAll<HTMLElement>("[data-composer-quote]")];
    expect(chips).toHaveLength(2);
    expect(chips[0]!.querySelector("[data-quote-index]")?.textContent).toBe("1");
    expect(chips[1]!.querySelector("[data-quote-index]")?.textContent).toBe("2");
    expect(chips[0]!.getAttribute("data-has-comment")).toBeNull();

    // Open chip 1 popover.
    await click(chips[0]!.querySelector("button")!);
    const pop = container.querySelector<HTMLElement>("[data-quote-comment-popover]")!;
    expect(pop).not.toBeNull();
    expect(pop.textContent).toContain("1 of 2 quotes");
    expect(pop.textContent).toContain("Helm");
    expect(pop.textContent).toContain("Check staging first");
    expect(pop.textContent).toContain("Jump to source ↑");

    // Save a note with Enter.
    const noteInput = field(pop, "Note for quote") as HTMLInputElement;
    expect(noteInput.placeholder).toBe("Add a note for this quote…");
    await type(noteInput, "Verify migrations");
    await press(noteInput, "Enter");

    expect(container.querySelector("[data-quote-comment-popover]")).toBeNull();
    expect(chips[0]!.getAttribute("data-has-comment")).toBe("true");
    expect(chips[0]!.querySelector("[data-quote-note-indicator]")).not.toBeNull();
    expect(getQuoteDrafts(key)[0]!.comment).toBe("Verify migrations");

    // Re-open chip 1, test Escape closes without saving edits and restores focus to textarea.
    await click(chips[0]!.querySelector("button")!);
    const noteAgain = field(container, "Note for quote") as HTMLInputElement;
    await type(noteAgain, "Unsaved edit");
    await press(noteAgain, "Escape");
    expect(container.querySelector("[data-quote-comment-popover]")).toBeNull();
    expect(getQuoteDrafts(key)[0]!.comment).toBe("Verify migrations");
    const textarea = field(container, "Message Helm…") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);

    // Open chip 2, click Insert [2], verify [2] is inserted in textarea.
    await click(chips[1]!.querySelector("button")!);
    await click(button(container, "Insert [2]"));
    expect(container.querySelector("[data-quote-comment-popover]")).toBeNull();
    expect(textarea.value).toBe("[2]");

    // Open chip 1, click Jump to source ↑.
    await click(chips[0]!.querySelector("button")!);
    await click(button(container, "Jump to source ↑"));
    expect(jumped).toEqual(["msg_1"]);
    expect(container.querySelector("[data-quote-comment-popover]")).toBeNull();

    // Send and verify serialized output preserves comment and citation indices.
    await type(textarea, "Compare [1] and [2]");
    await press(textarea, "Enter");
    expect(sent).toEqual([
      "[1]\n> Check staging first\nNote: Verify migrations\n\n[2]\n> Then deploy to prod\n\nCompare [1] and [2]",
    ]);
  });

  test("Remove button inside popover removes quote and re-numbers remaining quotes", async () => {
    const key = "thread:remove";
    addQuoteDraft(key, { text: "First" });
    addQuoteDraft(key, { text: "Second" });
    const { container } = await dom.mount(<Composer placeholder="Message Helm…" draftKey={key} send={async () => {}} />);

    await click(container.querySelector("[data-composer-quote] button")!);
    expect(container.querySelector("[data-quote-comment-popover]")).not.toBeNull();
    await click(button(container, "Remove"));

    expect(container.querySelector("[data-quote-comment-popover]")).toBeNull();
    const remaining = [...container.querySelectorAll<HTMLElement>("[data-composer-quote]")];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.querySelector("[data-quote-index]")?.textContent).toBe("1");
    expect(remaining[0]!.textContent).toContain("Second");
  });
});

describe("ComposerSendSplit split Steer / Queue CTA", () => {
  test("toggles send mode menu, switches between Steer and Queue, and honors ⌘⇧↵ / Ctrl+Shift+↵", async () => {
    const sends: { text: string; delivery?: ComposerDelivery }[] = [];
    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        running
        send={async (text, opts) => { sends.push({ text, delivery: opts?.delivery }); }}
      />,
    );

    const textarea = field(container, "Message Helm…") as HTMLTextAreaElement;
    const toggle = () => container.querySelector<HTMLButtonElement>("[data-send-split-toggle]")!;
    expect(toggle().getAttribute("aria-label")).toBe("Send mode");
    expect(toggle().getAttribute("aria-haspopup")).toBe("menu");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    // Open menu and verify options.
    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const menu = container.querySelector<HTMLElement>("[data-send-split-menu]")!;
    expect(menu).not.toBeNull();
    expect(menu.textContent).toContain("SEND WHILE RUNNING");
    expect(menu.textContent).toContain("Steer at next step");
    expect(menu.textContent).toContain("Queue after current run");
    expect(menu.textContent).toContain(FOLLOWUP_SHORTCUT);

    // Choose Queue after current run.
    await click(menu.querySelector<HTMLButtonElement>('[data-send-mode="followup"]')!);
    expect(container.querySelector("[data-send-split-menu]")).toBeNull();
    expect(button(container, "Queue follow-up").getAttribute("data-delivery")).toBe("followup");
    expect(document.activeElement).toBe(textarea);

    // Send while Queue is selected -> delivery: "followup", then resets back to Steer.
    await type(textarea, "after this");
    await click(button(container, "Queue follow-up"));
    expect(sends).toEqual([{ text: "after this", delivery: "followup" }]);
    expect(button(container, "Steer").getAttribute("data-delivery")).toBe("steer");

    // Plain Enter sends steer.
    await type(textarea, "change course");
    await press(textarea, "Enter");
    expect(sends[1]).toEqual({ text: "change course", delivery: "steer" });

    // ⌘⇧↵ / Ctrl+Shift+↵ always queues follow-up even in Steer mode.
    await type(textarea, "queued shortcut");
    await fire(textarea, new KeyboardEvent("keydown", {
      key: "Enter", shiftKey: true, bubbles: true, cancelable: true, [isMac ? "metaKey" : "ctrlKey"]: true,
    }));
    expect(sends[2]).toEqual({ text: "queued shortcut", delivery: "followup" });
  });
});

describe("ContextRingGauge", () => {
  test("computes arc >= 1% for any non-zero usage and shifts tone at 65% and 85%", () => {
    const tiny = contextRingMetrics({ input: 10, cached: 0, output: 0, total: 10 });
    expect(tiny.limit).toBe(DEFAULT_CONTEXT_LIMIT);
    expect(tiny.arcPercent).toBe(1);
    expect(tiny.tone).toBe("info");
    expect(tiny.toneTextClass).toBe("text-info");

    const mid = contextRingMetrics({ input: 100_000, cached: 20_000, output: 10_000, total: 130_000 });
    expect(mid.rawPercent).toBe(65);
    expect(mid.tone).toBe("warn");
    expect(mid.toneTextClass).toBe("text-warn");

    const high = contextRingMetrics({ input: 150_000, cached: 20_000, output: 10_000, total: 180_000 });
    expect(high.rawPercent).toBe(90);
    expect(high.tone).toBe("bad");
    expect(high.toneTextClass).toBe("text-bad");
  });

  test("renders 20px SVG ring only when total > 0 and toggles breakdown popover", async () => {
    const empty = await dom.mount(<ContextRingGauge usage={{ input: 0, cached: 0, output: 0, total: 0 }} />);
    expect(empty.container.querySelector("[data-context-ring]")).toBeNull();
    await empty.unmount();

    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        contextUsage={{ input: 42_000, cached: 18_000, output: 4_000, total: 64_000, limit: 200_000 }}
        send={async () => {}}
      />,
    );

    const ringBtn = container.querySelector<HTMLButtonElement>("[data-context-ring]")!;
    expect(ringBtn).not.toBeNull();
    expect(ringBtn.getAttribute("data-context-tone")).toBe("info");
    const svg = ringBtn.querySelector("svg")!;
    expect(svg.getAttribute("width")).toBe("20");
    expect(svg.getAttribute("height")).toBe("20");

    await click(ringBtn);
    const pop = container.querySelector<HTMLElement>("[data-context-ring-popover]")!;
    expect(pop).not.toBeNull();
    expect(pop.textContent).toContain("42k");
    expect(pop.textContent).toContain("18k");
    expect(pop.textContent).toContain("4k");
    expect(pop.textContent).toContain("64k / 200k");

    // Escape closes popover.
    await fire(document, new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(container.querySelector("[data-context-ring-popover]")).toBeNull();
  });
});

describe("Inline failed-send recovery strip & shared composer props", () => {
  test("shows soft-rose recovery banner on send failure with Retry and Dismiss", async () => {
    const key = "thread:fail";
    addQuoteDraft(key, { text: "keep quote" });
    let shouldFail = true;
    const calls: { text: string; delivery?: ComposerDelivery }[] = [];

    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        draftKey={key}
        running
        send={async (text, opts) => {
          calls.push({ text, delivery: opts?.delivery });
          if (shouldFail) throw new Error("Network timeout");
        }}
      />,
    );

    const textarea = field(container, "Message Helm…") as HTMLTextAreaElement;
    await type(textarea, "ship it");
    await press(textarea, "Enter");

    const banner = container.querySelector<HTMLElement>("[data-failed-send]")!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain("Network timeout");
    expect(textarea.value).toBe("ship it");
    expect(getQuoteDrafts(key)).toHaveLength(1);

    // Retry succeeds -> banner, draft, and quotes clear.
    shouldFail = false;
    await click(button(banner, "Retry"));
    expect(container.querySelector("[data-failed-send]")).toBeNull();
    expect(textarea.value).toBe("");
    expect(getQuoteDrafts(key)).toHaveLength(0);
    expect(calls).toEqual([
      { text: "> keep quote\n\nship it", delivery: "steer" },
      { text: "> keep quote\n\nship it", delivery: "steer" },
    ]);

    // Dismiss button clears the banner without touching draft text.
    shouldFail = true;
    await type(textarea, "try again");
    await press(textarea, "Enter");
    expect(container.querySelector("[data-failed-send]")).not.toBeNull();
    await click(button(container, "Dismiss send error"));
    expect(container.querySelector("[data-failed-send]")).toBeNull();
    expect(textarea.value).toBe("try again");
  });

  test("renders bannerStack docked at the top and welcomeHalo class on the composer form", async () => {
    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        welcomeHalo
        bannerStack={<div data-test-banner>Live banner</div>}
        send={async () => {}}
      />,
    );

    const form = container.querySelector<HTMLFormElement>("[data-composer]")!;
    expect(form.className).toContain("composer-welcome-halo");
    const stack = form.querySelector<HTMLElement>("[data-composer-banner-stack]")!;
    expect(stack).not.toBeNull();
    expect(stack.className).toContain("border-b");
    expect(stack.className).toContain("border-line");
    expect(stack.querySelector("[data-test-banner]")?.textContent).toBe("Live banner");
  });
});
