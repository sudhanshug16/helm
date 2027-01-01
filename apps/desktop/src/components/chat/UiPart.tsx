import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, BookmarkPlus, ExternalLink, FileText, Maximize2, RefreshCw, RotateCcw, ShieldAlert } from "lucide-react";
import {
  CHAT_UI_MAX_HEIGHT,
  CHAT_UI_MIN_HEIGHT,
  mcpAppBlockedDomains,
  type AutomationUiBlock,
  type AutomationUiSpec,
  type ChatUi,
  type ChatUiAppRef,
  type DaemonSystemOutput,
  type ToolCall,
} from "@helm/protocol";
import { errorText, useHelmStore } from "../../store/useHelmStore";
import { AppSandboxFrame, type SandboxDisplayMode } from "../AppSandboxFrame";
import { AlertBlock, AppUiRenderer } from "../AppUiRenderer";
import { cx, Markdown, Modal, openExternal, Spinner } from "../ui";

export type UiActionOutcome = DaemonSystemOutput<"chats.uiAction">;
export type UiActionSummary = Extract<UiActionOutcome, { status: "confirm_required" }>["summary"];

export interface UiPartProps {
  ui: ChatUi;
  /** Optional tool call that produced this UI (used when streaming or showing metadata). */
  call?: ToolCall;
  /** Compact spacing for side chats or narrow panes. */
  compact?: boolean;
  /** Place a follow-up message from an interactive HTML / MCP App into the composer as a draft (never auto-sent). */
  onDraftMessage?: (text: string) => void;
  /** Override opening an external URL after the person explicitly clicks Helm's "Open" button. */
  onOpenLink?: (url: string) => void | Promise<void>;
  /** Override action RPC (defaults to `chats.uiAction` on the active pod). */
  onRunAction?: (input: {
    uiId: ChatUi["id"];
    action: string;
    arguments: Record<string, unknown>;
    confirmed: boolean;
  }) => Promise<UiActionOutcome>;
  /** Override "Keep as app" RPC (defaults to `apps.keep` on the active pod). */
  onKeepAsApp?: (ui: ChatUi) => Promise<DaemonSystemOutput<"apps.keep">>;
  /** Override live refresh for `kind: "app"` (defaults to `studio.live.page` on the active pod). */
  onRefreshApp?: (app: ChatUiAppRef) => Promise<{ snapshot: unknown; snapshotAt: string }>;
  /** Override payload blob hydration (defaults to `chats.uis`). */
  onHydrateUi?: (uiId: ChatUi["id"]) => Promise<ChatUi | undefined>;
}

/* ------------------------------ error boundary ------------------------------ */

class UiPartErrorBoundary extends Component<
  { resetKey: string; onError: (message: string) => void; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  override componentDidCatch(error: unknown) {
    this.props.onError(error instanceof Error ? error.message : String(error));
  }
  override componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }
  override render() {
    return this.state.hasError ? null : this.props.children;
  }
}

/* ------------------------------ helpers ------------------------------ */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Strip per-block `confirm` so every chat UI action uses Helm's unified summary modal instead of two modals. */
function blocksWithoutInlineConfirm(blocks: readonly AutomationUiBlock[]): AutomationUiBlock[] {
  return blocks.map((block) => {
    if (block.type === "table" && block.rowActions?.length) {
      return { ...block, rowActions: block.rowActions.map(({ confirm: _, ...rest }) => rest) };
    }
    if ((block.type === "header" || block.type === "detail") && block.actions?.length) {
      return { ...block, actions: block.actions.map(({ confirm: _, ...rest }) => rest) };
    }
    if (block.type === "form" && block.confirm) {
      const { confirm: _, ...rest } = block;
      return rest;
    }
    return block;
  });
}

/** Format snapshot timestamp in plain words: "2 January" (same year) or "2 January 2026". */
export function formatSnapshotDate(iso?: string): string {
  if (!iso) return "an earlier time";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(d);
}

/** Format an argument value cleanly as plain text for Helm's confirmation summary. */
export function formatActionValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "—";
  if (typeof value === "string") return value.length > 240 ? `${value.slice(0, 239)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const json = JSON.stringify(value, null, 2);
    return json.length > 320 ? `${json.slice(0, 319)}…` : json;
  } catch {
    return String(value);
  }
}

/**
 * Convert a stored `kind: "app"` snapshot (`StudioLivePageResult` or plain object) into
 * displayable blocks when structured rows/records exist; otherwise returns `undefined`
 * so `UiPart` renders the clean Markdown fallback alongside the snapshot timestamp.
 */
function snapshotToBlocks(snapshot: unknown): AutomationUiBlock[] | undefined {
  if (!isRecord(snapshot)) return undefined;
  if (snapshot.draftOnly || snapshot.unavailable || snapshot.truncated) return undefined;
  if (Array.isArray(snapshot.blocks) && snapshot.blocks.length > 0) {
    return snapshot.blocks as AutomationUiBlock[];
  }
  const blocks: AutomationUiBlock[] = [];
  const data = isRecord(snapshot.data) ? snapshot.data : snapshot;
  const sources = isRecord(data.sources) ? data.sources : data;
  for (const [sourceKey, entry] of Object.entries(sources)) {
    if (blocks.length >= 6) break;
    const rows = Array.isArray(entry)
      ? entry
      : isRecord(entry) && Array.isArray(entry.rows)
        ? entry.rows
        : isRecord(entry) && Array.isArray(entry.items)
          ? entry.items
          : undefined;
    if (rows && rows.length > 0 && isRecord(rows[0])) {
      const keys = Object.keys(rows[0]).slice(0, 6);
      blocks.push({
        type: "table",
        title: sourceKey,
        rowIdKey: keys.includes("id") ? "id" : keys[0]!,
        columns: keys.map((k) => {
          const sample = (rows[0] as Record<string, unknown>)[k];
          const lower = k.toLowerCase();
          const kind = typeof sample === "number"
            ? "number" as const
            : /^(status|state)$/.test(lower)
              ? "badge" as const
              : /^(id|.*_id|key|code)$/.test(lower)
                ? "mono" as const
                : "text" as const;
          return { key: k, label: k.replace(/[_-]+/g, " "), kind };
        }),
        rows: rows.filter(isRecord),
      });
    }
  }
  return blocks.length ? blocks : undefined;
}

/* ------------------------------ confirmation modal ------------------------------ */

export function UiActionConfirmModal({
  summary,
  busy,
  onConfirm,
  onCancel,
}: {
  summary: UiActionSummary;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const entries = Object.entries(summary.arguments ?? {});
  const targetLabel = summary.server === "helm"
    ? (summary.toolTitle ? `${summary.toolTitle} (${summary.tool})` : summary.tool)
    : `${summary.server} / ${summary.tool}`;

  return (
    <Modal title="Confirm action" width={460} onClose={onCancel}>
      <div className="flex flex-col gap-3.5" data-helm-action-confirm-modal>
        <div className="flex items-start gap-2.5 rounded-lg border border-line bg-field px-3 py-2.5">
          <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          <p className="text-sm text-fg-2">
            Helm asks before taking any action that can make changes. Review what will be called below.
          </p>
        </div>

        <dl className="flex flex-col gap-2 rounded-lg border border-line bg-surface px-3.5 py-3 text-sm">
          <div className="grid grid-cols-[96px_minmax(0,1fr)] gap-2">
            <dt className="text-xs text-fg-3">Action</dt>
            <dd className="font-medium text-fg [overflow-wrap:anywhere]">{summary.action}</dd>
          </div>
          <div className="grid grid-cols-[96px_minmax(0,1fr)] gap-2">
            <dt className="text-xs text-fg-3">Will call</dt>
            <dd className="font-mono text-xs text-fg [overflow-wrap:anywhere]">{targetLabel}</dd>
          </div>
          {summary.description && (
            <div className="grid grid-cols-[96px_minmax(0,1fr)] gap-2">
              <dt className="text-xs text-fg-3">Details</dt>
              <dd className="text-xs text-fg-2 [overflow-wrap:anywhere]">{summary.description}</dd>
            </div>
          )}
        </dl>

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-fg-3">Values to send</span>
          {entries.length > 0 ? (
            <dl className="max-h-52 overflow-y-auto rounded-lg border border-line bg-code px-3 py-2.5 text-xs">
              {entries.map(([key, val]) => (
                <div key={key} className="grid grid-cols-[minmax(80px,36%)_minmax(0,1fr)] gap-2 border-b border-line py-1.5 last:border-0">
                  <dt className="truncate font-mono text-fg-3" title={key}>{key}</dt>
                  <dd className="whitespace-pre-wrap font-mono text-fg [overflow-wrap:anywhere]">{formatActionValue(val)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="rounded-lg border border-line bg-field px-3 py-2 text-xs text-fg-3">No values</p>
          )}
        </div>

        <div className="mt-1 flex justify-end gap-2">
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            autoFocus
            disabled={busy}
            data-helm-confirm-action="confirm"
            className="btn btn-primary"
            onClick={onConfirm}
          >
            {busy ? "Working…" : "Confirm"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------ fallback view ------------------------------ */

function UiFallbackBody({
  fallback,
  brokenReason,
  onRetry,
}: {
  fallback: string;
  brokenReason?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 p-3.5 @min-[480px]:p-4" data-ui-fallback>
      {brokenReason !== undefined && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-transparent bg-warn-soft px-3 py-2 text-xs">
          <AlertTriangle size={14} className="shrink-0 text-warn" aria-hidden />
          <div className="min-w-0 flex-1">
            <span className="font-medium text-fg">Something in this view broke</span>
            {brokenReason && <span className="ml-1.5 text-fg-2">({brokenReason})</span>}
          </div>
          {onRetry && (
            <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={onRetry}>
              <RotateCcw size={11} /> Show again
            </button>
          )}
        </div>
      )}
      <Markdown content={fallback} />
    </div>
  );
}

/* ------------------------------ UiPart ------------------------------ */

interface PendingConfirmation {
  action: string;
  arguments: Record<string, unknown>;
  summary: UiActionSummary;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export function UiPart({
  ui: initialUi,
  compact = false,
  onDraftMessage,
  onOpenLink,
  onRunAction,
  onKeepAsApp,
  onRefreshApp,
  onHydrateUi,
}: UiPartProps) {
  const [ui, setUi] = useState<ChatUi>(initialUi);
  const [hydrating, setHydrating] = useState(false);
  const [brokenReason, setBrokenReason] = useState<string | undefined>();
  const [showText, setShowText] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [lastHeight, setLastHeight] = useState(() =>
    Math.max(CHAT_UI_MIN_HEIGHT, Math.min(CHAT_UI_MAX_HEIGHT, initialUi.payload.height ?? 240)),
  );
  const isSandboxedKind = ui.kind === "html" || ui.kind === "mcp_app";
  const hasIO = typeof IntersectionObserver === "function";
  const [sandboxActive, setSandboxActive] = useState(() => !hasIO);
  const cardRef = useRef<HTMLElement>(null);

  // Action state & confirmation queue
  const [actionBusy, setActionBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "neutral" | "ok" | "warn" | "danger"; text: string } | undefined>();
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | undefined>();

  // Keep-as-app state
  const [keepBusy, setKeepBusy] = useState(false);
  const [keepStatus, setKeepStatus] = useState<{ text: string; appId?: string } | undefined>();

  // App snapshot refresh state
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [appSnapshot, setAppSnapshot] = useState<{ data: unknown; at?: string }>(() => ({
    data: initialUi.payload.snapshot,
    at: initialUi.payload.snapshotAt ?? initialUi.createdAt,
  }));

  const prevUiId = useRef(initialUi.id);
  useEffect(() => {
    setUi(initialUi);
    if (prevUiId.current !== initialUi.id) {
      prevUiId.current = initialUi.id;
      setBrokenReason(undefined);
      setLastHeight(Math.max(CHAT_UI_MIN_HEIGHT, Math.min(CHAT_UI_MAX_HEIGHT, initialUi.payload.height ?? 240)));
    }
    setAppSnapshot({
      data: initialUi.payload.snapshot,
      at: initialUi.payload.snapshotAt ?? initialUi.createdAt,
    });
  }, [initialUi]);

  // Mount sandboxed iframes only near the scroll viewport and unmount them far offscreen so
  // chats with dozens of views scroll smoothly (<50 ms frames) and release iframe memory.
  useEffect(() => {
    if (!isSandboxedKind || !hasIO) {
      setSandboxActive(true);
      return;
    }
    const el = cardRef.current;
    if (!el) return;
    let firstCallback = true;
    let mountTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        if (mountTimer) { clearTimeout(mountTimer); mountTimer = undefined; }
        if (visible) {
          if (firstCallback) {
            setSandboxActive(true);
          } else {
            mountTimer = setTimeout(() => {
              mountTimer = undefined;
              setSandboxActive(true);
            }, 120);
          }
        } else {
          setSandboxActive(false);
        }
        firstCallback = false;
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(el);
    return () => {
      if (mountTimer) clearTimeout(mountTimer);
      observer.disconnect();
    };
  }, [isSandboxedKind, hasIO, ui.id]);

  // Hydrate >64 KB payloads spilled to the attachment store.
  const needsBlob = Boolean(
    ui.payload.blob && !ui.payload.blocks && !ui.payload.html && !ui.payload.app,
  );
  useEffect(() => {
    if (!needsBlob) return;
    let active = true;
    setHydrating(true);
    const load = onHydrateUi
      ? onHydrateUi(ui.id)
      : useHelmStore.getState().callSystem("chats.uis", { ids: [ui.id], includePayloads: true }).then((res) => res.items[0]);
    void load
      .then((resolved) => {
        if (!active) return;
        if (resolved && !resolved.payload.blob) setUi(resolved);
        else setBrokenReason("The full view data is not on this computer yet.");
      })
      .catch(() => {
        if (active) setBrokenReason("Could not load the full view right now.");
      })
      .finally(() => {
        if (active) setHydrating(false);
      });
    return () => { active = false; };
  }, [needsBlob, ui.id, onHydrateUi]);

  const callUiAction = useCallback(
    async (action: string, args: Record<string, unknown>, confirmed: boolean): Promise<UiActionOutcome> => {
      const input = { uiId: ui.id, action, arguments: args, confirmed };
      if (onRunAction) return onRunAction(input);
      return useHelmStore.getState().callSystem("chats.uiAction", input);
    },
    [onRunAction, ui.id],
  );

  // Unified action handler: NEVER passes confirmed=true directly; waits for Helm's parent modal on non-read-only!
  const runActionWithConfirm = useCallback(async (action: string, rawArgs: Record<string, unknown> = {}): Promise<unknown> => {
    // Defense in depth: strip any spoofed confirmation keys from callers/iframes.
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (k === "confirmed" || k === "__helmConfirmed") continue;
      args[k] = v;
    }
    setActionBusy(true);
    setNotice(undefined);
    try {
      const first = await callUiAction(action, args, false);
      if (first.status === "ok") {
        setNotice({ tone: "ok", text: `Ran “${action}”.` });
        return first.result;
      }
      // Daemon requires explicit user confirmation with Helm's own summary.
      setActionBusy(false);
      return await new Promise<unknown>((resolve, reject) => {
        setPendingConfirm({ action, arguments: args, summary: first.summary, resolve, reject });
      });
    } catch (err) {
      const msg = errorText(err);
      setNotice({ tone: "danger", text: msg });
      throw err;
    } finally {
      setActionBusy(false);
    }
  }, [callUiAction]);

  const confirmPending = useCallback(async () => {
    if (!pendingConfirm) return;
    const current = pendingConfirm;
    setActionBusy(true);
    try {
      const res = await callUiAction(current.action, current.arguments, true);
      setPendingConfirm(undefined);
      if (res.status === "ok") {
        setNotice({ tone: "ok", text: `Ran “${current.action}”.` });
        current.resolve(res.result);
      } else {
        const err = new Error("Action still requires confirmation.");
        setNotice({ tone: "warn", text: err.message });
        current.reject(err);
      }
    } catch (err) {
      setPendingConfirm(undefined);
      const msg = errorText(err);
      setNotice({ tone: "danger", text: msg });
      current.reject(err instanceof Error ? err : new Error(msg));
    } finally {
      setActionBusy(false);
    }
  }, [callUiAction, pendingConfirm]);

  const cancelPending = useCallback(() => {
    if (!pendingConfirm) return;
    const current = pendingConfirm;
    setPendingConfirm(undefined);
    current.reject(new Error("Action cancelled."));
  }, [pendingConfirm]);

  const handleKeepAsApp = useCallback(async () => {
    setKeepBusy(true);
    setKeepStatus(undefined);
    try {
      const res = onKeepAsApp
        ? await onKeepAsApp(ui)
        : await useHelmStore.getState().callSystem("apps.keep", { chatUiId: ui.id, name: ui.title });
      const savedName = res.summary?.name ?? res.doc?.name ?? ui.title;
      setKeepStatus({ text: `Kept as “${savedName}”.`, appId: res.summary?.id });
    } catch (err) {
      setKeepStatus({ text: errorText(err) });
    } finally {
      setKeepBusy(false);
    }
  }, [onKeepAsApp, ui]);

  const handleRefreshApp = useCallback(async () => {
    const ref = ui.payload.app;
    if (!ref) return;
    setRefreshBusy(true);
    setNotice(undefined);
    try {
      if (onRefreshApp) {
        const fresh = await onRefreshApp(ref);
        setAppSnapshot({ data: fresh.snapshot, at: fresh.snapshotAt });
      } else {
        const snapPageId = isRecord(appSnapshot.data) && typeof appSnapshot.data.pageId === "string"
          ? appSnapshot.data.pageId as NonNullable<ChatUiAppRef["pageId"]>
          : undefined;
        let pageId = ref.pageId ?? snapPageId;
        if (!pageId) {
          const rec = await useHelmStore.getState().callSystem("apps.get", { appId: ref.appId });
          pageId = rec.doc.homePageId ?? (Object.keys(rec.doc.pages)[0] as NonNullable<ChatUiAppRef["pageId"]> | undefined);
        }
        if (!pageId) throw new Error("No page available to refresh.");
        const live = await useHelmStore.getState().callSystem("apps.page", {
          appId: ref.appId,
          pageId,
          ...(ref.params ? { params: ref.params as Record<string, string | number | boolean> } : {}),
        });
        setAppSnapshot({ data: live, at: new Date().toISOString() });
      }
      setNotice({ tone: "ok", text: "Updated just now." });
    } catch {
      setNotice({ tone: "warn", text: "Could not refresh right now — showing the saved snapshot." });
    } finally {
      setRefreshBusy(false);
    }
  }, [onRefreshApp, ui.payload.app]);

  const blockedDomains = useMemo(
    () => (ui.kind === "mcp_app" ? mcpAppBlockedDomains(ui.payload.csp) : []),
    [ui.kind, ui.payload.csp],
  );

  const sanitizedBlocks = useMemo(
    () => (ui.payload.blocks ? blocksWithoutInlineConfirm(ui.payload.blocks) : undefined),
    [ui.payload.blocks],
  );

  const appSnapshotBlocks = useMemo(
    () => (ui.kind === "app" ? snapshotToBlocks(appSnapshot.data) : undefined),
    [ui.kind, appSnapshot.data],
  );

  const mcpData = useMemo(() => {
    if (ui.kind !== "mcp_app" || !isRecord(ui.payload.data)) return {};
    const args = isRecord(ui.payload.data.arguments) ? ui.payload.data.arguments : undefined;
    const result = ui.payload.data.result;
    return { toolInput: args, toolResult: result };
  }, [ui.kind, ui.payload.data]);

  const resetKey = `${ui.id}-${retrySeq}`;
  const retry = () => { setBrokenReason(undefined); setShowText(false); setRetrySeq((n) => n + 1); };
  const handleError = useCallback((msg: string) => { setBrokenReason(msg || "Unexpected error"); }, []);
  const handleDisplayModeChange = useCallback((mode: SandboxDisplayMode): SandboxDisplayMode => {
    setExpanded(mode === "fullscreen");
    return mode;
  }, []);

  const hasActions = Boolean((ui.payload.actions?.length ?? 0) > 0 || ui.kind === "mcp_app");

  const renderContent = (mode: SandboxDisplayMode) => {
    if (hydrating) {
      return <div className="flex items-center gap-2 px-4 py-6 text-xs text-fg-3"><Spinner /> Loading view…</div>;
    }
    if (showText || brokenReason !== undefined) {
      return <UiFallbackBody fallback={ui.fallback} brokenReason={showText ? undefined : brokenReason} onRetry={brokenReason ? retry : undefined} />;
    }

    if (ui.kind === "blocks") {
      if (!sanitizedBlocks?.length) {
        return <UiFallbackBody fallback={ui.fallback} brokenReason="This view has no blocks." />;
      }
      const spec: AutomationUiSpec = { title: ui.title, blocks: sanitizedBlocks };
      return (
        <div className={cx(compact ? "p-3" : "p-3.5 @min-[480px]:p-4")}>
          <AppUiRenderer
            spec={spec}
            hideTitle
            busy={actionBusy}
            draftKeyPrefix={`chat.ui.${ui.id}`}
            onAction={(action, payload) => { void runActionWithConfirm(action, payload ?? {}).catch(() => undefined); }}
            onParamsChange={() => undefined}
          />
        </div>
      );
    }

    if (ui.kind === "html" || ui.kind === "mcp_app") {
      if (!ui.payload.html?.trim()) {
        return <UiFallbackBody fallback={ui.fallback} brokenReason="This view has no HTML content." />;
      }
      if (mode === "inline" && !sandboxActive) {
        return (
          <div
            data-ui-sandbox-placeholder
            className="w-full bg-surface"
            style={{ height: lastHeight }}
            aria-hidden
          />
        );
      }
      return (
        <AppSandboxFrame
          key={`${resetKey}-${mode}`}
          automationId={ui.id}
          automationName={ui.title}
          html={ui.payload.html}
          initialData={ui.payload.data}
          toolInput={mcpData.toolInput}
          toolResult={mcpData.toolResult}
          autoHeight={mode === "inline"}
          initialHeight={mode === "inline" ? lastHeight : ui.payload.height}
          displayMode={mode}
          hasTools={hasActions}
          className="block w-full border-0 bg-transparent"
          onToolCall={runActionWithConfirm}
          onOpenLink={onOpenLink ?? ((url) => void openExternal(url))}
          onDraftMessage={onDraftMessage}
          onDisplayModeChange={handleDisplayModeChange}
          onHeightChange={(h) => { if (mode === "inline") setLastHeight(h); }}
          onToast={(text) => setNotice({ tone: "neutral", text })}
          onError={handleError}
        />
      );
    }

    if (ui.kind === "app") {
      const snapLabel = `Showing what it was on ${formatSnapshotDate(appSnapshot.at)}`;
      return (
        <div className="flex flex-col">
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-field px-3.5 py-2 text-xs text-fg-2">
            <span>{snapLabel}</span>
            {ui.payload.app && (
              <>
                <span aria-hidden className="text-fg-3">·</span>
                <button
                  type="button"
                  disabled={refreshBusy}
                  className="inline-flex items-center gap-1 font-medium text-fg hover:underline disabled:opacity-50"
                  onClick={() => void handleRefreshApp()}
                >
                  <RefreshCw size={11} className={cx(refreshBusy && "animate-spin")} />
                  {refreshBusy ? "Refreshing…" : "Refresh"}
                </button>
              </>
            )}
          </div>
          {appSnapshotBlocks ? (
            <div className={cx(compact ? "p-3" : "p-3.5 @min-[480px]:p-4")}>
              <AppUiRenderer
                spec={{ title: ui.title, blocks: appSnapshotBlocks }}
                hideTitle
                busy={actionBusy || refreshBusy}
                draftKeyPrefix={`chat.ui.${ui.id}`}
                draftOwner={ui.payload.app ? {
                  appId: ui.payload.app.appId,
                  ...(ui.payload.app.appId.startsWith("app_h") ? { company: "company" } : {}),
                } : undefined}
                onAction={(action, payload) => { void runActionWithConfirm(action, payload ?? {}).catch(() => undefined); }}
                onParamsChange={() => undefined}
              />
            </div>
          ) : (
            <div className={cx(compact ? "p-3" : "p-3.5 @min-[480px]:p-4")}>
              <Markdown content={ui.fallback} />
            </div>
          )}
        </div>
      );
    }

    return <UiFallbackBody fallback={ui.fallback} brokenReason="Unsupported view type." />;
  };

  const titleMeta = useRef<HTMLDivElement>(null);

  return (
    <section
      ref={cardRef}
      className="@container my-2 flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-card"
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: `auto ${lastHeight + 56}px`,
        contain: "layout style paint",
      }}
      aria-label={ui.title}
      data-ui-part={ui.id}
      data-ui-kind={ui.kind}
    >
      <header ref={titleMeta} className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-fg" title={ui.title}>{ui.title}</h3>
          {ui.kind === "mcp_app" && ui.payload.mcpServer && (
            <span className="text-2xs text-fg-3">From {ui.payload.mcpServer}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-xs"
            onClick={() => setShowText((v) => !v)}
            title={showText ? "Show view" : "Show plain text"}
          >
            <FileText size={12} />
            <span className="hidden @min-[420px]:inline">{showText ? "View" : "Text"}</span>
          </button>
          {keepStatus?.appId ? (
            <button
              type="button"
              className="btn btn-primary h-7 px-2.5 text-xs"
              onClick={() => {
                useHelmStore.getState().openStudioApp(keepStatus.appId!);
              }}
              data-ui-open-app
            >
              <ExternalLink size={12} />
              <span>Open app</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost h-7 px-2 text-xs"
              disabled={keepBusy}
              onClick={() => void handleKeepAsApp()}
              data-ui-keep-as-app
            >
              <BookmarkPlus size={12} />
              <span>{keepBusy ? "Keeping…" : "Keep as app"}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-xs"
            onClick={() => setExpanded(true)}
            aria-label="Expand view"
            data-ui-expand
          >
            <Maximize2 size={12} />
            <span className="hidden @min-[420px]:inline">Expand</span>
          </button>
        </div>
      </header>

      {blockedDomains.length > 0 && (
        <div className="border-b border-line bg-field px-3.5 py-2 text-xs text-fg-2" data-mcp-network-refused>
          External network addresses requested by <span className="font-medium text-fg">{ui.payload.mcpServer ?? "this view"}</span> are blocked in this version ({blockedDomains.join(", ")}).
        </div>
      )}

      {keepStatus && !keepStatus.appId && (
        <div className="flex items-center justify-between gap-2 border-b border-line bg-bad-soft px-3.5 py-2 text-xs text-bad" role="alert" data-ui-keep-status>
          <span>{keepStatus.text}</span>
        </div>
      )}

      {notice && (
        <div className="border-b border-line px-3.5 py-2">
          <AlertBlock tone={notice.tone} message={notice.text} />
        </div>
      )}

      <UiPartErrorBoundary resetKey={resetKey} onError={handleError}>
        {renderContent("inline")}
      </UiPartErrorBoundary>

      {expanded && (
        <Modal title={ui.title} width={1100} onClose={() => setExpanded(false)}>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-end gap-2">
              {keepStatus?.appId ? (
                <button
                  type="button"
                  className="btn btn-primary h-7 px-2.5 text-xs"
                  onClick={() => {
                    setExpanded(false);
                    useHelmStore.getState().openStudioApp(keepStatus.appId!);
                  }}
                >
                  <ExternalLink size={12} /> Open app
                </button>
              ) : (
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-xs"
                  disabled={keepBusy}
                  onClick={() => void handleKeepAsApp()}
                >
                  <BookmarkPlus size={12} /> {keepBusy ? "Keeping…" : "Keep as app"}
                </button>
              )}
            </div>
            {blockedDomains.length > 0 && (
              <AlertBlock
                tone="neutral"
                message={`External network addresses requested by ${ui.payload.mcpServer ?? "this view"} are blocked in this version (${blockedDomains.join(", ")}).`}
              />
            )}
            <div className={cx(ui.kind === "html" || ui.kind === "mcp_app" ? "h-[min(70vh,680px)] overflow-hidden rounded-lg border border-line" : "")}>
              <UiPartErrorBoundary resetKey={`${resetKey}-modal`} onError={handleError}>
                {renderContent("fullscreen")}
              </UiPartErrorBoundary>
            </div>
          </div>
        </Modal>
      )}

      {pendingConfirm && (
        <UiActionConfirmModal
          summary={pendingConfirm.summary}
          busy={actionBusy}
          onConfirm={() => void confirmPending()}
          onCancel={cancelPending}
        />
      )}
    </section>
  );
}
