import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  CloudOff,
  History,
  MessageSquare,
  Plus,
  Redo2,
  RotateCcw,
  Share2,
  ShieldCheck,
  Undo2,
  X,
} from "lucide-react";
import {
  type AppDoc,
  type AppsActionResult,
  type AppsPageResult,
  type AppSummary,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioCatalogType,
  type StudioOp,
  applyStudioEdit,
  componentParentMap,
  createStudioComponent,
  hashAppDoc,
  newStudioId,
} from "@helm/protocol";
import { ResizeHandle, useResizablePane } from "../../components/ResizeHandle";
import { cx, Spinner } from "../../components/ui";
import type { AppsApi } from "../../lib/helm-client";
import { AppChatAdapter, type AppChatAdapterProps } from "./AppChatAdapter";
import { AppPageCanvas } from "./AppPageCanvas";
import {
  clearWorkingCopy,
  menuPages,
  partLabel,
  plainError,
  readWorkingCopy,
  reconcileWorkingCopy,
  writeWorkingCopy,
} from "./app-helpers";

export interface AppEditorProps {
  api: AppsApi;
  summary: AppSummary;
  doc: AppDoc;
  pageId: PageId;
  pageData?: AppsPageResult;
  pageLoading?: boolean;
  offline?: boolean;
  initialSelectedId?: ComponentId;
  /** Prompt passed from Apps home "What should it do?" or an error's "Ask Helm to fix it". */
  initialPrompt?: { text: string; autoSend?: boolean; nonce: number };
  /** Optional custom send hook for played-agent tests. */
  customChatSend?: AppChatAdapterProps["customSend"];
  onSelectPage(pageId: PageId): void;
  onDocUpdated(next: { summary: AppSummary; doc: AppDoc }): void;
  onRefreshPage(draftDoc?: AppDoc): void;
  onOpenShare(): void;
  onOpenHistory(): void;
  onDone(): void;
  onBack(): void;
  onFiltersChange?(filters: Record<string, unknown>): void;
  filters?: Record<string, unknown>;
  onPageChange?(queryId: QueryId, page: number, sort?: { field: string; dir: "asc" | "desc" }): void;
  onRunDryAction?(input: {
    actionKey: string;
    componentId: ComponentId;
    label: string;
    row?: Record<string, unknown>;
    rowIds?: string[];
    args?: Record<string, unknown>;
    confirmed?: boolean;
    requestId: string;
  }, draftDoc: AppDoc): Promise<AppsActionResult>;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    const val = (target as HTMLInputElement | HTMLTextAreaElement).value ?? "";
    // Allow Undo/Redo to bubble when the chat box is empty (fixes Fault #17).
    return val.length > 0;
  }
  return target.isContentEditable;
}

export function AppEditor({
  api,
  summary,
  doc: serverDoc,
  pageId,
  pageData,
  pageLoading,
  offline = false,
  initialSelectedId,
  initialPrompt,
  customChatSend,
  onSelectPage,
  onDocUpdated,
  onRefreshPage,
  onOpenShare,
  onOpenHistory,
  onDone,
  onBack,
  onFiltersChange,
  filters,
  onPageChange,
  onRunDryAction,
}: AppEditorProps) {
  // Check if there's an un-flushed working copy from a previous closed window or offline session.
  const recovered = useMemo(() => {
    const snap = readWorkingCopy(serverDoc.id);
    if (!snap) return undefined;
    return hashAppDoc({ ...snap.doc, revision: 0 }) !== hashAppDoc({ ...serverDoc, revision: 0 }) ? snap : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- inspect once on mount for this app
  }, [serverDoc.id]);

  const [workingDoc, setWorkingDoc] = useState<AppDoc>(() => recovered?.doc ?? serverDoc);
  const [baseDoc, setBaseDoc] = useState<AppDoc>(() => recovered?.baseDoc ?? serverDoc);
  const [recoveredNotice, setRecoveredNotice] = useState<boolean>(Boolean(recovered));
  const [undoStack, setUndoStack] = useState<AppDoc[]>([]);
  const [redoStack, setRedoStack] = useState<AppDoc[]>([]);
  const [selectedId, setSelectedId] = useState<ComponentId | undefined>(initialSelectedId);
  const [saving, setSaving] = useState(false);
  const [unsaved, setUnsaved] = useState<boolean>(Boolean(recovered));
  const [notice, setNotice] = useState<string>();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(workingDoc.name);
  const [addingPage, setAddingPage] = useState(false);
  const [newPageName, setNewPageName] = useState("");
  const [chatPrompt, setChatPrompt] = useState(initialPrompt);
  const [mobileChatOpen, setMobileChatOpen] = useState(Boolean(initialPrompt));

  const chatPane = useResizablePane("app-editor-chat", { defaultSize: 360, min: 280, max: 520 });
  const workingRef = useRef(workingDoc);
  workingRef.current = workingDoc;
  const baseRef = useRef(baseDoc);
  baseRef.current = baseDoc;
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;

  useEffect(() => {
    if (initialPrompt) {
      setChatPrompt(initialPrompt);
      setMobileChatOpen(true);
    }
  }, [initialPrompt?.nonce]);

  // Sync external server updates (e.g. from agent tools or another computer) without clobbering unsaved local edits.
  useEffect(() => {
    if (serverDoc.revision === baseRef.current.revision && hashAppDoc(serverDoc) === hashAppDoc(baseRef.current)) {
      return;
    }
    if (!unsaved) {
      setWorkingDoc(serverDoc);
      setBaseDoc(serverDoc);
      setNameDraft(serverDoc.name);
      return;
    }
    const { merged, summary: msg } = reconcileWorkingCopy(baseRef.current, workingRef.current, serverDoc);
    setWorkingDoc(merged);
    setBaseDoc(serverDoc);
    setNotice(msg);
  }, [serverDoc, unsaved]);

  // Persist working copy if the user closes the window while offline or mid-save.
  useEffect(() => {
    const persistIfDirty = () => {
      if (unsavedRef.current) {
        writeWorkingCopy({
          appId: workingRef.current.id,
          doc: workingRef.current,
          baseDoc: baseRef.current,
          savedAt: new Date().toISOString(),
        });
      }
    };
    window.addEventListener("beforeunload", persistIfDirty);
    return () => {
      window.removeEventListener("beforeunload", persistIfDirty);
      persistIfDirty();
    };
  }, []);

  // Keep selectedId valid if part was removed.
  useEffect(() => {
    if (selectedId && !workingDoc.components[selectedId]) setSelectedId(undefined);
  }, [selectedId, workingDoc]);

  // Persist a set of ops to the pod, with 3-way conflict reconciliation if another window changed the app.
  const commitOps = useCallback(
    async (ops: StudioOp[], wordsText: string, nextLocalDoc: AppDoc) => {
      setSaving(true);
      setUnsaved(true);
      setNotice(undefined);
      writeWorkingCopy({
        appId: nextLocalDoc.id,
        doc: nextLocalDoc,
        baseDoc: baseRef.current,
        savedAt: new Date().toISOString(),
      });
      try {
        const res = await api.edit({
          appId: nextLocalDoc.id,
          baseRevision: baseRef.current.revision,
          ops,
          by: "me",
          words: wordsText,
        });
        if (res.ok) {
          setWorkingDoc(res.doc);
          setBaseDoc(res.doc);
          unsavedRef.current = false;
          setUnsaved(false);
          setRecoveredNotice(false);
          clearWorkingCopy(res.doc.id);
          onDocUpdated({ summary: res.summary, doc: res.doc });
          onRefreshPage(res.doc);
          return;
        }
        if (res.reason === "conflict" && res.currentDoc) {
          const { merged, summary: msg } = reconcileWorkingCopy(baseRef.current, nextLocalDoc, res.currentDoc);
          const saved = await api.saveDoc({
            appId: merged.id,
            doc: merged,
            by: "me",
            words: wordsText,
          });
          if (saved.ok) {
            setWorkingDoc(saved.doc);
            setBaseDoc(saved.doc);
            unsavedRef.current = false;
            setUnsaved(false);
            setRecoveredNotice(false);
            clearWorkingCopy(saved.doc.id);
            setNotice(msg);
            onDocUpdated({ summary: saved.summary, doc: saved.doc });
            onRefreshPage(saved.doc);
            return;
          }
          setNotice(saved.message);
          return;
        }
        setNotice(res.message);
      } catch (err) {
        setNotice(`${plainError(err)} Your changes are kept here until you're back online.`);
      } finally {
        setSaving(false);
      }
    },
    [api, onDocUpdated, onRefreshPage],
  );

  /** Flush any locally recovered or offline working copy via `apps.saveDoc`. */
  const flushWorkingCopy = useCallback(async (): Promise<boolean> => {
    if (!unsaved) return true;
    setSaving(true);
    setNotice(undefined);
    try {
      const saved = await api.saveDoc({
        appId: workingRef.current.id,
        doc: workingRef.current,
        by: "me",
        words: "Saved changes",
      });
      if (saved.ok) {
        setWorkingDoc(saved.doc);
        setBaseDoc(saved.doc);
        unsavedRef.current = false;
        setUnsaved(false);
        setRecoveredNotice(false);
        clearWorkingCopy(saved.doc.id);
        onDocUpdated({ summary: saved.summary, doc: saved.doc });
        return true;
      }
      setNotice(saved.message);
      return false;
    } catch (err) {
      setNotice(`${plainError(err)} Your changes stay saved on this computer.`);
      return false;
    } finally {
      setSaving(false);
    }
  }, [api, onDocUpdated, unsaved]);

  const applyLocalOps = useCallback(
    (ops: StudioOp[], wordsText: string) => {
      const prev = workingRef.current;
      const applied = applyStudioEdit(prev, { baseRevision: prev.revision, ops });
      if (!applied.ok) {
        setNotice(applied.message);
        return;
      }
      setUndoStack((stack) => [...stack.slice(-49), prev]);
      setRedoStack([]);
      setWorkingDoc(applied.doc);
      void commitOps(ops, wordsText, applied.doc);
    },
    [commitOps],
  );

  const handleInsertPart = useCallback(
    (type: StudioCatalogType, index: number, parentId?: ComponentId) => {
      const componentId = newStudioId("component");
      const component = createStudioComponent(type, pageId);
      setSelectedId(componentId);
      applyLocalOps(
        [{ op: "addComponent", pageId, componentId, component, ...(parentId ? { parentId } : {}), index }],
        `Added ${partLabel(component)}`,
      );
    },
    [applyLocalOps, pageId],
  );

  const handleMovePart = useCallback(
    (componentId: ComponentId, direction: "up" | "down") => {
      const doc = workingRef.current;
      const placement = componentParentMap(doc).get(componentId);
      if (!placement) return;
      const p = placement.parent;
      let siblingCount = 0;
      if (p.kind === "page") siblingCount = doc.pages[p.pageId]?.components.length ?? 0;
      else if (p.kind === "column") {
        const container = doc.components[p.containerId];
        if (container?.type === "columns") siblingCount = container.columns.find((c) => c.id === p.slotId)?.children.length ?? 0;
      } else if (p.kind === "tab") {
        const container = doc.components[p.containerId];
        if (container?.type === "tabs") siblingCount = container.tabs.find((t) => t.id === p.slotId)?.children.length ?? 0;
      } else {
        const container = doc.components[p.containerId];
        if (container?.type === "section" || container?.type === "dialog") siblingCount = container.children.length;
      }
      const nextIndex = direction === "up" ? placement.index - 1 : placement.index + 1;
      if (nextIndex < 0 || nextIndex >= siblingCount) return;
      const comp = doc.components[componentId];
      applyLocalOps(
        [{ op: "moveComponent", componentId, index: nextIndex }],
        `Moved ${comp ? partLabel(comp) : "part"} ${direction}`,
      );
    },
    [applyLocalOps],
  );

  const handleDuplicatePart = useCallback(
    (componentId: ComponentId) => {
      const prev = workingRef.current;
      const comp = prev.components[componentId];
      const existingIds = new Set(Object.keys(prev.components));
      const applied = applyStudioEdit(prev, {
        baseRevision: prev.revision,
        ops: [{ op: "duplicateComponent", sourceComponentId: componentId }],
      });
      if (!applied.ok) {
        setNotice(applied.message);
        return;
      }
      const placement = componentParentMap(prev).get(componentId);
      const newIds = (Object.keys(applied.doc.components) as ComponentId[]).filter((id) => !existingIds.has(id));
      const dupRoot = newIds.find((id) => {
        const np = componentParentMap(applied.doc).get(id);
        return np && placement && np.parent.kind === placement.parent.kind && np.index === placement.index + 1;
      }) ?? newIds[0];
      if (dupRoot) setSelectedId(dupRoot);
      setUndoStack((stack) => [...stack.slice(-49), prev]);
      setRedoStack([]);
      setWorkingDoc(applied.doc);
      void commitOps(
        [{ op: "duplicateComponent", sourceComponentId: componentId }],
        `Duplicated ${comp ? partLabel(comp) : "part"}`,
        applied.doc,
      );
    },
    [commitOps],
  );

  const handleRemovePart = useCallback(
    (componentId: ComponentId) => {
      const comp = workingRef.current.components[componentId];
      if (selectedId === componentId) setSelectedId(undefined);
      applyLocalOps(
        [{ op: "removeComponent", componentId }],
        `Removed ${comp ? partLabel(comp) : "part"}`,
      );
    },
    [applyLocalOps, selectedId],
  );

  const handleUndo = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setNotice(undefined);
    try {
      if (undoStack.length > 0) {
        const target = undoStack[undoStack.length - 1]!;
        const current = workingRef.current;
        setUndoStack((s) => s.slice(0, -1));
        setRedoStack((s) => [...s.slice(-49), current]);
        setWorkingDoc(target);
        const saved = await api.saveDoc({ appId: target.id, doc: target, by: "me", words: "Undid last change" });
        if (saved.ok) {
          setWorkingDoc(saved.doc);
          setBaseDoc(saved.doc);
          setUnsaved(false);
          clearWorkingCopy(saved.doc.id);
          onDocUpdated({ summary: saved.summary, doc: saved.doc });
          onRefreshPage(saved.doc);
        }
      } else {
        const current = workingRef.current;
        const undone = await api.undo(current.id);
        setRedoStack((s) => [...s.slice(-49), current]);
        setWorkingDoc(undone.doc);
        setBaseDoc(undone.doc);
        setUnsaved(false);
        clearWorkingCopy(undone.doc.id);
        onDocUpdated({ summary: undone.summary, doc: undone.doc });
        onRefreshPage(undone.doc);
      }
    } catch (err) {
      setNotice(plainError(err, "Nothing earlier to undo."));
    } finally {
      setSaving(false);
    }
  }, [api, onDocUpdated, onRefreshPage, saving, undoStack]);

  const handleRedo = useCallback(async () => {
    if (saving || redoStack.length === 0) return;
    const target = redoStack[redoStack.length - 1]!;
    const current = workingRef.current;
    setSaving(true);
    setNotice(undefined);
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s.slice(-49), current]);
    setWorkingDoc(target);
    try {
      const saved = await api.saveDoc({ appId: target.id, doc: target, by: "me", words: "Redid change" });
      if (saved.ok) {
        setWorkingDoc(saved.doc);
        setBaseDoc(saved.doc);
        setUnsaved(false);
        clearWorkingCopy(saved.doc.id);
        onDocUpdated({ summary: saved.summary, doc: saved.doc });
        onRefreshPage(saved.doc);
      }
    } catch (err) {
      setNotice(plainError(err));
    } finally {
      setSaving(false);
    }
  }, [api, onDocUpdated, onRefreshPage, redoStack, saving]);

  // Global keyboard shortcuts: Cmd/Ctrl+Z Undo, Cmd/Ctrl+Shift+Z or Ctrl+Y Redo.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || isTypingTarget(e.target)) return;
      if (e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        void handleUndo();
      } else if ((e.key.toLowerCase() === "z" && e.shiftKey) || e.key.toLowerCase() === "y") {
        e.preventDefault();
        void handleRedo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleRedo, handleUndo]);

  // When the side-chat agent finishes a turn, reload the app from the pod so agent edits show live!
  const handleAgentFinished = useCallback(async () => {
    try {
      const fresh = await api.get(workingRef.current.id);
      if (hashAppDoc(fresh.doc) !== hashAppDoc(workingRef.current)) {
        setUndoStack((s) => [...s.slice(-49), workingRef.current]);
        setRedoStack([]);
        setWorkingDoc(fresh.doc);
        setBaseDoc(fresh.doc);
        setUnsaved(false);
        clearWorkingCopy(fresh.doc.id);
        onDocUpdated({ summary: fresh.summary, doc: fresh.doc });
        onRefreshPage(fresh.doc);
      }
    } catch { /* ignore transient offline errors */ }
  }, [api, onDocUpdated, onRefreshPage]);

  const handleDone = async () => {
    await flushWorkingCopy();
    onDone();
  };

  const pages = useMemo(() => menuPages(workingDoc), [workingDoc]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas" data-app-editor={workingDoc.id}>
      {/* Compact Changing header: back, editable title, undo/redo, dry-run badge, share, history, Done */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-3 py-1.5 sm:px-4">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to Apps"
          className="icon-btn size-8 shrink-0"
        >
          <ChevronLeft size={16} />
        </button>

        {editingName ? (
          <form
            className="flex min-w-0 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = nameDraft.trim();
              setEditingName(false);
              if (trimmed && trimmed !== workingDoc.name) {
                applyLocalOps([{ op: "setApp", name: trimmed }], `Renamed app to ${trimmed}`);
              }
            }}
          >
            <input
              autoFocus
              aria-label="App name"
              className="field h-7 w-44 text-sm font-semibold sm:w-56"
              value={nameDraft}
              maxLength={120}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => setEditingName(false)}
              onKeyDown={(e) => { if (e.key === "Escape") { setNameDraft(workingDoc.name); setEditingName(false); } }}
            />
          </form>
        ) : (
          <button
            type="button"
            title="Click to rename"
            onClick={() => { setNameDraft(workingDoc.name); setEditingName(true); }}
            className="min-w-0 max-w-[200px] min-h-7 truncate rounded-md px-1.5 py-1 text-left text-sm font-semibold text-fg hover:bg-hover sm:max-w-[260px]"
          >
            {workingDoc.name}
          </button>
        )}

        <span
          className="pill pill-info hidden items-center gap-1 text-2xs md:inline-flex"
          data-dry-run-badge
        >
          <ShieldCheck size={11} />
          Trying out: nothing is sent
        </span>

        <div className="ml-auto flex items-center gap-1.5">
          {saving && <Spinner size={13} />}
          <button
            type="button"
            aria-label="Undo"
            title="Undo (⌘Z)"
            disabled={saving}
            onClick={() => void handleUndo()}
            className="icon-btn size-8"
          >
            <Undo2 size={14} />
          </button>
          <button
            type="button"
            aria-label="Redo"
            title="Redo (⌘⇧Z)"
            disabled={saving || redoStack.length === 0}
            onClick={() => void handleRedo()}
            className="icon-btn size-8 disabled:opacity-35"
          >
            <Redo2 size={14} />
          </button>
          <button
            type="button"
            aria-label="History"
            title="History"
            onClick={onOpenHistory}
            className="icon-btn size-8 hidden sm:grid"
          >
            <History size={14} />
          </button>
          <button
            type="button"
            onClick={onOpenShare}
            className="btn hidden h-8 px-2.5 text-xs sm:inline-flex"
          >
            <Share2 size={13} />
            {summary.origin ? "Share new version" : "Share"}
          </button>
          <button
            type="button"
            onClick={() => void handleDone()}
            className="btn btn-primary h-8 px-3 text-xs"
          >
            <Check size={13} />
            Done
          </button>
        </div>
      </header>

      {/* Narrow dry-run + offline / recovery notices */}
      <div className="flex flex-col">
        <div className="flex items-center gap-1.5 border-b border-line bg-info-soft/40 px-3 py-1 text-2xs text-fg-2 md:hidden">
          <ShieldCheck size={11} className="shrink-0 text-info" />
          <span>Trying out: nothing is sent</span>
        </div>

        {offline && (
          <div role="status" className="flex items-center gap-2 border-b border-warn/25 bg-warn-soft px-4 py-1.5 text-xs text-fg">
            <CloudOff size={13} className="shrink-0 text-warn" />
            <span className="min-w-0 flex-1">You're offline. Changes are saved on this computer until you're back.</span>
          </div>
        )}

        {recoveredNotice && (
          <div role="status" className="flex flex-wrap items-center gap-2 border-b border-info/25 bg-info-soft px-4 py-2 text-xs text-fg">
            <RotateCcw size={13} className="shrink-0 text-info" />
            <span className="min-w-0 flex-1">We kept your unsaved changes from earlier.</span>
            <button type="button" className="btn btn-primary h-6 px-2.5 text-2xs" onClick={() => void flushWorkingCopy()}>
              Save now
            </button>
            <button
              type="button"
              className="btn btn-ghost h-6 px-2 text-2xs"
              onClick={() => {
                setWorkingDoc(serverDoc);
                setBaseDoc(serverDoc);
                unsavedRef.current = false;
                setUnsaved(false);
                setRecoveredNotice(false);
                clearWorkingCopy(serverDoc.id);
              }}
            >
              Discard
            </button>
          </div>
        )}

        {notice && (
          <div role="status" className="flex items-center gap-2 border-b border-line bg-raised px-4 py-2 text-xs text-fg-2">
            <span className="min-w-0 flex-1">{notice}</span>
            {unsaved && !offline && (
              <button type="button" className="btn h-6 px-2 text-2xs" onClick={() => void flushWorkingCopy()}>
                Save now
              </button>
            )}
            <button type="button" aria-label="Dismiss" className="icon-btn size-5" onClick={() => setNotice(undefined)}>
              <X size={12} />
            </button>
          </div>
        )}
      </div>

      {/* Pages strip (when multiple pages or adding one) */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-line bg-canvas px-4 py-1.5">
        {pages.map((p) => {
          const active = p.id === pageId;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => onSelectPage(p.id)}
              aria-current={active ? "page" : undefined}
              className={cx(
                "h-7 shrink-0 rounded-md px-2.5 text-xs font-medium transition-colors",
                active ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2",
              )}
            >
              {p.name}
            </button>
          );
        })}
        {addingPage ? (
          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = newPageName.trim();
              setAddingPage(false);
              setNewPageName("");
              if (!trimmed) return;
              const newId = newStudioId("page");
              applyLocalOps([{ op: "addPage", pageId: newId, name: trimmed }], `Added page "${trimmed}"`);
              onSelectPage(newId);
            }}
          >
            <input
              autoFocus
              aria-label="New page name"
              placeholder="Page name…"
              className="field h-7 w-32 text-xs"
              value={newPageName}
              onChange={(e) => setNewPageName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { setAddingPage(false); setNewPageName(""); } }}
            />
            <button type="submit" className="btn h-7 px-2 text-xs">Add</button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setAddingPage(true)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-fg-3 hover:bg-hover hover:text-fg"
          >
            <Plus size={12} /> Add page
          </button>
        )}
      </div>

      {/* Main split: large live canvas on the left, resizable chat column on the side (bottom on narrow screens) */}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pt-5 pb-28 sm:px-6">
          <div className="mx-auto flex w-full max-w-[960px] flex-col gap-3">
            <AppPageCanvas
              doc={workingDoc}
              pageId={pageId}
              pageData={pageData}
              origin={summary.origin}
              loading={pageLoading}
              offline={offline}
              editing
              fromCompany={Boolean(summary.origin)}
              selectedId={selectedId}
              onSelectPart={setSelectedId}
              onInsertPart={handleInsertPart}
              onMovePart={handleMovePart}
              onDuplicatePart={handleDuplicatePart}
              onRemovePart={handleRemovePart}
              onNavigate={(link) => {
                if (link.kind === "page" && workingDoc.pages[link.pageId]) onSelectPage(link.pageId);
              }}
              onRefresh={() => onRefreshPage(workingDoc)}
              onFiltersChange={onFiltersChange}
              filters={filters}
              onPageChange={onPageChange}
              onRunAction={
                onRunDryAction
                  ? (req) => onRunDryAction(req, workingDoc)
                  : undefined
              }
              onAskHelmFix={(detail, cid) => {
                if (cid) setSelectedId(cid);
                setChatPrompt({ text: detail, autoSend: false, nonce: Date.now() });
                setMobileChatOpen(true);
              }}
            />
          </div>
        </main>

        {/* Desktop resize handle + side chat column */}
        <ResizeHandle
          orientation="vertical"
          edge="start"
          size={chatPane.size}
          min={280}
          max={520}
          defaultSize={360}
          onResize={chatPane.setSize}
          onReset={chatPane.reset}
          onDraggingChange={chatPane.setDragging}
          label="Resize app chat"
          className="hidden md:block"
        />
        <aside
          aria-label="App chat"
          style={{ "--chat-w": `${chatPane.size}px` } as CSSProperties}
          className="hidden min-h-0 shrink-0 flex-col border-l border-line md:flex md:w-[var(--chat-w)]"
        >
          <AppChatAdapter
            doc={workingDoc}
            pageId={pageId}
            selectedId={selectedId}
            onClearSelected={() => setSelectedId(undefined)}
            initialPrompt={chatPrompt}
            onAgentFinished={() => void handleAgentFinished()}
            customSend={customChatSend}
          />
        </aside>

        {/* Narrow (<760px / 420px phone) docked footer toggle + collapsible chat */}
        <div className="flex shrink-0 flex-col border-t border-line bg-rail md:hidden" data-mobile-editor-chat>
          <button
            type="button"
            aria-expanded={mobileChatOpen}
            onClick={() => setMobileChatOpen((v) => !v)}
            className="flex h-10 items-center justify-between px-4 text-xs font-medium text-fg"
          >
            <span className="flex items-center gap-2">
              <MessageSquare size={14} className="text-info" />
              Chat with Helm
              {selectedId && workingDoc.components[selectedId] && (
                <span className="pill pill-info">{partLabel(workingDoc.components[selectedId]!)}</span>
              )}
            </span>
            {mobileChatOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
          {mobileChatOpen && (
            <div className="flex h-[320px] min-h-0 flex-col border-t border-line">
              <AppChatAdapter
                doc={workingDoc}
                pageId={pageId}
                selectedId={selectedId}
                onClearSelected={() => setSelectedId(undefined)}
                initialPrompt={chatPrompt}
                onAgentFinished={() => void handleAgentFinished()}
                customSend={customChatSend}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
