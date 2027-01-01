const MAX_UI_MESSAGE_CHARS = 8_000;
export const MAX_VIEW_ISSUE_CHARS = 500;
const SPAM_IGNORE_LIMIT = 2;

export interface PendingLinkRequest {
  href: string;
  host: string;
}

export function validWebUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export function parseLinkHost(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}

/** Append text suggested by an inline view below what the person already typed, never replacing it. */
export function appendDraftFromView(existing: string, incoming: string): string {
  const clean = incoming.trim();
  if (!clean) return existing;
  if (!existing.trim()) return clean;
  return `${existing.replace(/\s+$/, "")}\n${clean}`;
}

export interface ViewLinkGate {
  request(rawUrl: string): { kind: "invalid" } | { kind: "ignored" } | { kind: "prompt"; link: PendingLinkRequest };
  confirm(): string | undefined;
  cancel(): void;
  noteUserClick(): void;
  pending(): PendingLinkRequest | null;
  isMuted(): boolean;
}

/**
 * Enforces the link-opening rule for untrusted views on mobile:
 * - A view never opens an address by itself.
 * - At most one address waits for confirmation at a time.
 * - After Open or Cancel, the view may ask again at most after the person's own tap on the view.
 * - A view that keeps asking without waiting is muted and ignored.
 */
export function createViewLinkGate(): ViewLinkGate {
  let current: PendingLinkRequest | null = null;
  let awaitingClick = false;
  let ignoredCount = 0;
  let muted = false;

  return {
    request(rawUrl: string) {
      const href = validWebUrl(rawUrl);
      if (!href) return { kind: "invalid" };
      if (muted) return { kind: "ignored" };
      if (current !== null || awaitingClick) {
        ignoredCount += 1;
        if (ignoredCount >= SPAM_IGNORE_LIMIT) muted = true;
        return { kind: "ignored" };
      }
      current = { href, host: parseLinkHost(href) };
      return { kind: "prompt", link: current };
    },
    confirm() {
      if (!current) return undefined;
      const href = current.href;
      current = null;
      awaitingClick = true;
      return href;
    },
    cancel() {
      if (!current) return;
      current = null;
      awaitingClick = true;
    },
    noteUserClick() {
      if (!muted && current === null) awaitingClick = false;
    },
    pending: () => current,
    isMuted: () => muted,
  };
}

export interface ViewDraftGate {
  request(rawText: string): { kind: "invalid" } | { kind: "ignored" } | { kind: "draft"; text: string };
  noteUserClick(): void;
  isMuted(): boolean;
}

/**
 * Enforces the message-drafting rule for untrusted views on mobile:
 * - A view never sends a message by itself; text is placed in the composer as a draft.
 * - At most one draft is accepted per user tap; a view that floods drafts is muted and ignored.
 */
export function createViewDraftGate(): ViewDraftGate {
  let awaitingClick = false;
  let ignoredCount = 0;
  let muted = false;

  return {
    request(rawText: string) {
      const text = rawText.trim().slice(0, MAX_UI_MESSAGE_CHARS);
      if (!text) return { kind: "invalid" };
      if (muted) return { kind: "ignored" };
      if (awaitingClick) {
        ignoredCount += 1;
        if (ignoredCount >= SPAM_IGNORE_LIMIT) muted = true;
        return { kind: "ignored" };
      }
      awaitingClick = true;
      return { kind: "draft", text };
    },
    noteUserClick() {
      if (!muted) awaitingClick = false;
    },
    isMuted: () => muted,
  };
}

export interface PendingIssueRequest {
  text: string;
  title?: string;
}

export interface ViewIssueGate {
  request(raw: unknown): { kind: "invalid" } | { kind: "ignored" } | { kind: "prompt"; issue: PendingIssueRequest };
  confirm(editedText: string): { text: string; title: string } | undefined;
  cancel(): void;
  noteUserClick(): void;
  pending(): PendingIssueRequest | null;
  isMuted(): boolean;
}

/**
 * Enforces the issue-reporting rule for untrusted views on mobile:
 * - A view never sends a report by itself.
 * - It proposes at most 500 characters into Helm's own "Tell the owner" line, which the person reads and sends.
 * - At most one note waits at a time; a view that keeps asking without waiting is muted and ignored.
 */
export function createViewIssueGate(): ViewIssueGate {
  let current: PendingIssueRequest | null = null;
  let awaitingClick = false;
  let ignoredCount = 0;
  let muted = false;

  return {
    request(raw: unknown) {
      let title = "";
      let desc = "";
      if (typeof raw === "string") {
        desc = raw.replace(/\s+/g, " ").trim();
      } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        if (typeof rec.title === "string") title = rec.title.replace(/\s+/g, " ").trim().slice(0, 200);
        if (typeof rec.description === "string") desc = rec.description.replace(/\s+/g, " ").trim();
      }
      const combined = title && desc && title !== desc ? `${title}: ${desc}` : (desc || title);
      const text = combined.trim().slice(0, MAX_VIEW_ISSUE_CHARS);
      if (!text) return { kind: "invalid" };
      if (muted) return { kind: "ignored" };
      if (current !== null || awaitingClick) {
        ignoredCount += 1;
        if (ignoredCount >= SPAM_IGNORE_LIMIT) muted = true;
        return { kind: "ignored" };
      }
      current = { text, ...(title ? { title } : {}) };
      return { kind: "prompt", issue: current };
    },
    confirm(editedText: string) {
      if (!current) return undefined;
      const text = editedText.trim().slice(0, MAX_VIEW_ISSUE_CHARS);
      if (!text) return undefined;
      const title = (current.title || text).slice(0, 200);
      current = null;
      awaitingClick = true;
      return { text, title };
    },
    cancel() {
      if (!current) return;
      current = null;
      awaitingClick = true;
    },
    noteUserClick() {
      if (!muted && current === null) awaitingClick = false;
    },
    pending: () => current,
    isMuted: () => muted,
  };
}
