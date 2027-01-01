/** The hidden page's notices on their way to the system: see `electron/notices.ts` for what becomes of them. */
import type { Thread } from "@helm/protocol";
import type { Notice } from "../store/useHelmStore";
import type { HelmDesktopBridge } from "./desktop-bridge";

/** How long a reply waits for the page that shows its chat to say it was read. */
export const READ_WAIT_MS = 1500;
/** The answer comes a moment before the run is over. */
const READ_BEFORE_MS = 3000;

type Bridge = Pick<HelmDesktopBridge, "notice" | "noticeRead">;

export class AppNotices {
  /** When a chat's news was read, by this computer's clock. */
  private readonly read = new Map<string, number>();
  private unread = new Set<string>();
  /** `asks`: whether a chat waits for the person. Its notification stays, and a reply in it adds none. */
  constructor(private readonly bridge: () => Bridge | undefined, private readonly now = Date.now, private readonly asks: (chat: string) => boolean = () => false) {}

  send({ reply, ...notice }: Notice): void {
    const { at } = notice, chat = reply && at?.place === "chat" ? at.id : undefined;
    if (!chat) { this.bridge()?.notice?.(notice); return; }
    const since = this.now() - READ_BEFORE_MS;
    // A chat on screen marks its news as read at once. Whether Ardia is the app in front, only the main process knows.
    setTimeout(() => {
      if (this.asks(chat)) return;
      const read = !this.unread.has(chat) && (this.read.get(chat) ?? 0) >= since;
      this.bridge()?.notice?.({ ...notice, ...(read && { read }) });
    }, READ_WAIT_MS);
  }

  /** Chats whose news was read, here or on another device, need no notification any more. */
  threads(before: readonly Thread[], now: readonly Thread[]): void {
    if (before === now) return;
    this.unread = new Set(now.filter((thread) => thread.unreadCount > 0).map((thread) => thread.id));
    const unread = new Set(before.filter((thread) => thread.unreadCount > 0).map((thread) => thread.id));
    if (!unread.size) return;
    for (const thread of now) if (unread.has(thread.id) && (!thread.unreadCount || thread.status !== "active")) {
      this.read.set(thread.id, this.now());
      this.bridge()?.noticeRead?.(thread.id);
    }
  }
}
