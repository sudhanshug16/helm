const MAX_UI_MESSAGE_CHARS = 8_000;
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
