import { getPendingAttachments } from "../lib/attachments";
import { browse, useCanBrowse } from "../lib/browser-tab-flag";
import { getDraft, isSending, MAX_STORED_DRAFT_LENGTH } from "../lib/drafts";

/** Typed text comes back with the tab. Files are only in this page, very long text is not stored, and a message on its way turns this page into its chat. */
export const losesDraft = (draftKey: string) =>
  isSending(draftKey) || getPendingAttachments(draftKey).length > 0 || (getDraft(draftKey)?.length ?? 0) > MAX_STORED_DRAFT_LENGTH;

/** "Browse  Chat" on the empty New Chat page inside Ardia. The plugin draws the same pair on Ardia's New Tab. */
export function BrowseChat({ draftKey }: { draftKey: string }) {
  const can = useCanBrowse(true);
  if (!can) return null;
  return <div role="group" aria-label="New tab" data-browse-chat className="mt-[11px] flex shrink-0 items-center gap-1 text-[13px]">
    <button type="button" data-browse onClick={() => {
      // Ardia keeps this page alive behind its New Tab: coming back, the cursor is in the field and not on this button.
      document.querySelector<HTMLElement>("[data-draft-chat] textarea")?.focus();
      browse(losesDraft(draftKey));
    }}
      className="h-8 w-[77px] rounded-lg text-fg-2 hover:bg-fg/5 focus-visible:outline-fg-2">Browse</button>
    <span aria-current="page" className="flex h-8 w-[60px] items-center justify-center rounded-lg bg-raised font-medium text-fg shadow-[0_1px_4px_rgb(0_0_0/0.15),0_2px_8px_rgb(0_0_0/0.06)] dark:bg-hover">Chat</span>
  </div>;
}
