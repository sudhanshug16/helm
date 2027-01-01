import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { messageParts, type MessageId } from "@helm/protocol";
import type { ActiveCitationEdit } from "../components/ComposerQuotes";
import { Composer, FOLLOWUP_SHORTCUT, type ComposerDelivery } from "../components/ui";
import {
  addQuoteDraft,
  citationLabel,
  clearAllQuoteDrafts,
  createCitationTextSelector,
  findCitationText,
  formatQuotesForMessage,
  getQuoteDrafts,
  QUOTE_STORAGE_PREFIX,
  resolveCitationCommentDismissal,
  updateQuoteComment,
  type MessageCitation,
} from "../lib/composer-quotes";
import { clearAllDrafts } from "../lib/drafts";
import { isMac } from "../lib/presentation";
import { resolveSelectionToolbarPosition } from "../lib/selection-actions";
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
const commentPopover = () => document.body.querySelector<HTMLElement>("[data-citation-comment-popover]");

describe("composer-quotes selectors, dismissal, and <helm_citations> serialization", () => {
  test("updateQuoteComment persists, updates, preserves selector offsets, and clears comments in sessionStorage", async () => {
    const created = addQuoteDraft("chat:1", {
      text: "Check staging",
      author: "Helm",
      messageId: "msg_1",
      start: 6,
      end: 19,
      prefix: "First ",
      suffix: " before deploy",
    })!;
    expect(created.id).toBeTruthy();

    updateQuoteComment("chat:1", created.id, "  Double check migrations  ");
    expect(getQuoteDrafts("chat:1")[0]!.comment).toBe("Double check migrations");
    const persisted = JSON.parse(sessionStorage.getItem(`${QUOTE_STORAGE_PREFIX}chat:1`)!);
    expect(persisted).toMatchObject([{
      id: created.id,
      text: "Check staging",
      start: 6,
      end: 19,
      prefix: "First ",
      suffix: " before deploy",
      comment: "Double check migrations",
    }]);

    // Reloaded module restores selector fields and comment cleanly.
    const reloaded = await import(`../lib/composer-quotes?comment_reload=${Date.now()}`) as typeof import("../lib/composer-quotes");
    expect(reloaded.getQuoteDrafts("chat:1")).toEqual([{
      id: created.id,
      text: "Check staging",
      author: "Helm",
      messageId: "msg_1",
      start: 6,
      end: 19,
      prefix: "First ",
      suffix: " before deploy",
      comment: "Double check migrations",
    }]);

    // Clearing via blank string removes the comment field while keeping selector offsets.
    updateQuoteComment("chat:1", created.id, "   ");
    expect(getQuoteDrafts("chat:1")[0]!.comment).toBeUndefined();
    expect(getQuoteDrafts("chat:1")[0]!.prefix).toBe("First ");
  });

  test("createCitationTextSelector & findCitationText disambiguate duplicate quotes by prefix/suffix", () => {
    const body = "Alpha check beta. Gamma check delta.";
    const secondIndex = body.lastIndexOf("check");
    const selector = createCitationTextSelector(body, secondIndex, secondIndex + 5)!;
    expect(selector).toEqual({
      text: "check",
      start: secondIndex,
      end: secondIndex + 5,
      prefix: "Alpha check beta. Gamma ",
      suffix: " delta.",
    });
    expect(findCitationText(body, selector)).toEqual({ start: secondIndex, end: secondIndex + 5 });

    // Falls back cleanly to a unique quote even if surrounding prose changed slightly.
    expect(findCitationText("Unrelated check only", selector)).toEqual({ start: 10, end: 15 });
  });

  test("citationLabel prefers comment over text and truncates cleanly at 64 chars", () => {
    expect(citationLabel({ text: "Check staging", comment: "Verify DB" })).toBe("Verify DB");
    expect(citationLabel({ text: "Check\n  staging" })).toBe("Check staging");
    expect(citationLabel({ text: "a".repeat(70) })).toBe(`${"a".repeat(64)}…`);
  });

  test("resolveCitationCommentDismissal commits changed notes on outside click and discards on Escape", () => {
    expect(resolveCitationCommentDismissal({ reason: "escape-key", draft: "note", savedComment: undefined }))
      .toEqual({ kind: "discard" });
    expect(resolveCitationCommentDismissal({ reason: "outside-press", draft: "note", savedComment: undefined }))
      .toEqual({ kind: "commit", comment: "note" });
    expect(resolveCitationCommentDismissal({ reason: "outside-press", draft: "  same ", savedComment: "same" }))
      .toEqual({ kind: "close" });
    expect(resolveCitationCommentDismissal({ reason: "outside-press", draft: "x".repeat(8_001), savedComment: undefined }))
      .toEqual({ kind: "keep-open" });
  });

  test("resolveSelectionToolbarPosition places Cite under drag release and drops below near right edge", () => {
    const bounds = { left: 100, top: 50, right: 800, bottom: 600 };
    const viewport = { width: 1000, height: 700 };
    const size = { width: 72, height: 34 };

    // Normal drag release -> first action lands right under cursor (release - RELEASE_INSET).
    expect(resolveSelectionToolbarPosition({
      bounds, viewport, selection: { top: 200, bottom: 220 }, anchorLeft: 140,
      release: { x: 300, y: 210 }, size,
    })).toEqual({ x: 284, y: 196 });

    // Near right edge -> clamps x and drops cleanly below release so no later action sits under cursor.
    expect(resolveSelectionToolbarPosition({
      bounds, viewport, selection: { top: 200, bottom: 220 }, anchorLeft: 140,
      release: { x: 785, y: 210 }, size,
    })).toEqual({ x: 720, y: 216 });

    // Multi-click / keyboard (release: null) -> sits above selection at anchorLeft.
    expect(resolveSelectionToolbarPosition({
      bounds, viewport, selection: { top: 200, bottom: 220 }, anchorLeft: 140,
      release: null, size,
    })).toEqual({ x: 140, y: 160 });
  });

  test("formatQuotesForMessage & messageParts round-trip multiple quotes and comments cleanly", () => {
    const wire = formatQuotesForMessage([
      { text: "Alpha\nBeta", author: "Helm", messageId: "msg_1", prefix: "Start ", suffix: " end", start: 6, end: 16, comment: "Why Beta?" },
      { text: "Gamma", author: "Asha", messageId: "msg_2" },
    ], "Please compare");
    const parts = messageParts({ id: "msg_w" as MessageId, authorType: "owner", authorId: "owner", authorName: "Owner", content: wire, attachments: [], toolCalls: [] });
    expect(parts).toEqual([
      { kind: "text", markdown: "Please compare" },
      { kind: "citation", id: "quote-1", quote: "Alpha\nBeta", author: "Helm", messageId: "msg_1", anchor: { prefix: "Start ", suffix: " end", start: 6, end: 16 }, comment: "Why Beta?" },
      { kind: "citation", id: "quote-2", quote: "Gamma", author: "Asha", messageId: "msg_2" },
    ]);
  });
});

describe("ComposerQuotes T3-style citation chips & floating comment editor", () => {
  test("chip label jumps directly to source; Pencil opens floating editor with Save ↵, Send ⌘↵, discard guard, and outside-click auto-commit", async () => {
    const key = "thread:quotes";
    addQuoteDraft(key, { text: "Check staging first", author: "Helm", messageId: "msg_1", prefix: "", suffix: "." });
    addQuoteDraft(key, { text: "Then deploy to prod", author: "Asha", messageId: "msg_2", prefix: "", suffix: "." });
    const jumped: MessageCitation[] = [];
    const sent: string[] = [];

    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        draftKey={key}
        onJumpToCitation={(citation) => jumped.push(citation)}
        send={async (text) => { sent.push(text); }}
      />,
    );

    const chips = [...container.querySelectorAll<HTMLElement>("[data-composer-quote]")];
    expect(chips).toHaveLength(2);
    expect(chips[0]!.textContent).toContain("Check staging first");
    expect(chips[0]!.getAttribute("data-has-comment")).toBeNull();

    // Clicking chip label jumps straight to the cited source (no modal detour).
    await click(chips[0]!.querySelector<HTMLButtonElement>("[data-citation-chip-jump]")!);
    expect(jumped).toHaveLength(1);
    expect(jumped[0]!.messageId).toBe("msg_1");
    expect(commentPopover()).toBeNull();

    // Clicking Pencil opens the floating portal comment editor.
    await click(chips[0]!.querySelector<HTMLButtonElement>('[data-citation-comment-trigger="true"]')!);
    expect(commentPopover()).not.toBeNull();
    const noteInput = field(commentPopover()!, "Comment on selected text") as HTMLTextAreaElement;
    expect(noteInput.placeholder).toBe("Add an optional comment...");
    await type(noteInput, "Verify migrations");
    await press(noteInput, "Enter");

    expect(commentPopover()).toBeNull();
    expect(chips[0]!.getAttribute("data-has-comment")).toBe("true");
    expect(chips[0]!.textContent).toContain("Verify migrations");
    expect(getQuoteDrafts(key)[0]!.comment).toBe("Verify migrations");

    // Re-open Pencil, type dirty edit, press Escape -> asks "Discard your comment?", Discard reverts cleanly.
    await click(chips[0]!.querySelector<HTMLButtonElement>('[data-citation-comment-trigger="true"]')!);
    const noteAgain = field(commentPopover()!, "Comment on selected text") as HTMLTextAreaElement;
    await type(noteAgain, "Unsaved edit");
    await press(noteAgain, "Escape");
    expect(commentPopover()?.textContent).toContain("Discard your comment?");
    await click(button(commentPopover()!, "Keep editing"));
    expect(commentPopover()?.textContent).not.toContain("Discard your comment?");
    await press(noteAgain, "Escape");
    await click(button(commentPopover()!, "Discard"));
    expect(commentPopover()).toBeNull();
    expect(getQuoteDrafts(key)[0]!.comment).toBe("Verify migrations");

    // Re-open chip 2, type a comment, and click outside -> auto-commits without losing notes!
    await click(chips[1]!.querySelector<HTMLButtonElement>('[data-citation-comment-trigger="true"]')!);
    const note2 = field(commentPopover()!, "Comment on selected text") as HTMLTextAreaElement;
    await type(note2, "Rollout carefully");
    await fire(document.body, new MouseEvent("mousedown", { bubbles: true }));
    expect(commentPopover()).toBeNull();
    expect(getQuoteDrafts(key)[1]!.comment).toBe("Rollout carefully");

    // Send via ⌘Enter / Ctrl+Enter directly from the floating comment editor!
    await click(chips[1]!.querySelector<HTMLButtonElement>('[data-citation-comment-trigger="true"]')!);
    const note2Again = field(commentPopover()!, "Comment on selected text") as HTMLTextAreaElement;
    await type(note2Again, "Rollout carefully with canary");
    await fire(note2Again, new KeyboardEvent("keydown", {
      key: "Enter",
      [isMac ? "metaKey" : "ctrlKey"]: true,
      bubbles: true,
      cancelable: true,
    }));
    expect(commentPopover()).toBeNull();
    expect(sent).toHaveLength(1);
    expect(messageParts({ id: "msg_w" as MessageId, authorType: "owner", authorId: "owner", authorName: "Owner", content: sent[0]!, attachments: [], toolCalls: [] })).toEqual([
      { kind: "citation", id: "quote-1", quote: "Check staging first", author: "Helm", messageId: "msg_1", anchor: { prefix: "", suffix: "." }, comment: "Verify migrations" },
      { kind: "citation", id: "quote-2", quote: "Then deploy to prod", author: "Asha", messageId: "msg_2", anchor: { prefix: "", suffix: "." }, comment: "Rollout carefully with canary" },
    ]);
  });

  test("saving, cancelling or removing a citation puts the cursor back in the composer, new citations included", async () => {
    const key = "thread:focus";
    const Harness = () => {
      const [edit, setEdit] = useState<ActiveCitationEdit | null>(null);
      return <>
        <button type="button" onClick={() => setEdit({ quoteId: addQuoteDraft(key, { text: "Cited text" })!.id, isNew: true })}>Cite</button>
        <Composer placeholder="Message Helm…" draftKey={key} send={async () => {}} activeCitationEdit={edit} onActiveCitationEditChange={setEdit} />
      </>;
    };
    const { container } = await dom.mount(<Harness />);
    const textarea = field(container, "Message Helm…");
    const editor = () => document.querySelector<HTMLElement>("[data-citation-comment-popover]")!;
    const cite = async () => {
      await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Cite")!);
      const note = field(editor(), "Comment on selected text") as HTMLTextAreaElement;
      expect(document.activeElement).toBe(note);
      return note;
    };

    const note = await cite();
    await type(note, "why?");
    await press(note, "Enter");
    expect(getQuoteDrafts(key)[0]!.comment).toBe("why?");
    expect(document.activeElement).toBe(textarea);

    await press(await cite(), "Escape");
    expect(getQuoteDrafts(key)).toHaveLength(1);
    expect(document.activeElement).toBe(textarea);

    (textarea as HTMLElement).blur();
    await click(button(container, "Remove quote"));
    expect(document.activeElement).toBe(textarea);
  });

  test("Remove button on chip removes quote cleanly", async () => {
    const key = "thread:remove";
    addQuoteDraft(key, { text: "First" });
    addQuoteDraft(key, { text: "Second" });
    const { container } = await dom.mount(<Composer placeholder="Message Helm…" draftKey={key} send={async () => {}} />);

    await click(button(container, "Remove quote"));
    const remaining = [...container.querySelectorAll<HTMLElement>("[data-composer-quote]")];
    expect(remaining).toHaveLength(1);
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

describe("Composer clean footer", () => {
  test("does not render a context ring gauge or formatting toolbar toggle", async () => {
    const { container } = await dom.mount(
      <Composer
        placeholder="Message Helm…"
        send={async () => {}}
      />,
    );

    expect(container.querySelector("[data-context-ring]")).toBeNull();
    expect(container.querySelector("[data-context-ring-popover]")).toBeNull();
    expect(container.querySelector("[data-format-toggle]")).toBeNull();
    expect(container.querySelector("[data-composer-format-bar]")).toBeNull();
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
    expect(calls).toHaveLength(2);
    expect(calls[0]!.delivery).toBe("steer");
    expect(calls[1]!.delivery).toBe("steer");
    expect(messageParts({ id: "msg_w" as MessageId, authorType: "owner", authorId: "owner", authorName: "Owner", content: calls[0]!.text, attachments: [], toolCalls: [] })).toEqual([
      { kind: "text", markdown: "ship it" },
      { kind: "citation", id: "quote-1", quote: "keep quote" },
    ]);
    expect(calls[1]!.text).toBe(calls[0]!.text);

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
