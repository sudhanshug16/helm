import { AppWindow, Code2, LayoutGrid } from "lucide-react";
import type { ChatUi, ToolCall } from "@helm/protocol";
import { cx, Markdown, Pill, Spinner } from "../ui";

const kindLabel: Record<ChatUi["kind"], string> = {
  blocks: "View",
  html: "View",
  app: "App",
  mcp_app: "App",
};

/**
 * Inline UI card inside a chat answer.
 * Stub for C2 (shows the title and Markdown fallback cleanly); C4 replaces this file with
 * the live blocks renderer, sandboxed HTML iframe, and MCP Apps host.
 */
export function UiPart({ ui, call, compact = false }: {
  ui: ChatUi;
  call?: ToolCall;
  compact?: boolean;
}) {
  const Icon = ui.kind === "html" ? Code2 : ui.kind === "blocks" ? LayoutGrid : AppWindow;
  const working = call?.status === "running";
  return (
    <section
      data-chat-ui={ui.id}
      data-chat-ui-kind={ui.kind}
      data-citation-exclude
      aria-label={ui.title}
      className={cx(
        "my-2 flex min-w-0 max-w-full flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-card",
        compact ? "px-3 py-2.5" : "px-3.5 py-3",
      )}
    >
      <header className="mb-2 flex min-w-0 items-center gap-2 border-b border-line pb-2">
        <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-2">
          {working ? <Spinner size={12} className="text-info" /> : <Icon size={13} strokeWidth={1.8} />}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-fg">{ui.title}</span>
        <Pill tone="quiet" className="h-[18px] shrink-0 px-1.5">{kindLabel[ui.kind]}</Pill>
      </header>
      <div className="min-w-0 overflow-x-auto text-sm text-fg-2 [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap">
        <Markdown content={ui.fallback} className="markdown-chat" cached />
      </div>
    </section>
  );
}
