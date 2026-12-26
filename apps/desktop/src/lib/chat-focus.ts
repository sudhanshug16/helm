import { useHelmStore } from "../store/useHelmStore";
import { isEditing } from "./presentation";

/** Controls and pinned status strips a click belongs to, so clicking them never moves focus to the composer. */
const INTERACTIVE = [
  "button", "a", "input", "textarea", "select", "label", "summary", "audio", "video", "dialog", "[contenteditable=true]",
  "[data-composer-banner-stack]", "[data-background-work]", "[data-active-run-stack]", "[data-run-bar]", "[data-t3-run-bar]", "[data-pinned-secrets]",
  "[data-quote-popover]", "[data-citation-comment-popover]",
  ...["button", "link", "checkbox", "switch", "radio", "option", "menuitem", "menuitemradio", "tab", "textbox"].map((role) => `[role=${role}]`),
].join(", ");

/** Controls Space activates while they have focus. */
const SPACE_ACTIVATED = [
  "button", "a", "summary", "select",
  ...["button", "link", "checkbox", "switch", "radio", "option", "menuitem", "menuitemradio", "tab"].map((role) => `[role=${role}]`),
].join(", ");

const within = (target: EventTarget | null, selector: string) => target instanceof Element && !!target.closest(selector);

/** Whether a click in a chat landed on empty space (or plain text), not on a control or a text selection. */
export function clickFocusesComposer(event: { target: EventTarget | null; currentTarget: Element; defaultPrevented: boolean }): boolean {
  // React also bubbles clicks from portals (menus, dialogs) that are not really inside the chat.
  if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return false;
  if (event.defaultPrevented || (window.getSelection()?.toString() ?? "")) return false;
  return !within(event.target, INTERACTIVE);
}

/** The chat that owns the keyboard: the one in the open task sheet, which covers any other. */
function activeChatPane(): HTMLElement | undefined {
  const sheet = [...document.querySelectorAll<HTMLElement>("[data-task-sheet]")].at(-1);
  return [...(sheet ?? document).querySelectorAll<HTMLElement>("[data-chat-pane]")].filter((pane) => !pane.closest("[hidden]")).at(-1);
}

/**
 * The chat a key press outside any field starts a message in, or `undefined` when the key means something else
 * (a shortcut, Space on a focused button, typing elsewhere, an open dialog). Global single-letter shortcuts
 * such as `C` check this too, so typing "can you…" in a chat doesn't trigger them.
 */
export function chatPaneForTyping(event: KeyboardEvent): HTMLElement | undefined {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return undefined;
  if (event.key.length !== 1 || isEditing(event.target)) return undefined;
  if (within(event.target, "[data-citation-comment-popover], [data-quote-popover]")) return undefined;
  if (event.key === " " && within(event.target, SPACE_ACTIVATED)) return undefined;
  if (useHelmStore.getState().overlayModalCount > 0 || document.querySelector("dialog[open]")) return undefined;
  const pane = activeChatPane();
  if (!pane || pane.hasAttribute("data-chat-readonly")) return undefined;
  // `[` / `]` step through tasks in the task sheet.
  if ((event.key === "[" || event.key === "]") && pane.closest("[data-task-sheet]")) return undefined;
  return pane;
}
