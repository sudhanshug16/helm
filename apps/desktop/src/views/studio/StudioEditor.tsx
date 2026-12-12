import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from "react";
import {
  Check, ChevronDown, ChevronLeft, ChevronRight, CloudOff, Database, Ellipsis, Eye, FileText, GripVertical, History, House, Pencil, Plus, Radio,
  Rocket, Settings2, SlidersHorizontal, Sparkles, Trash2, TriangleAlert, Undo2,
} from "lucide-react";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  type McpServerConfig,
  type PageId,
  type StudioAppSummary,
  type StudioComponent,
  type StudioComponentType,
  type StudioConnectionMetadata,
  type StudioIssue,
  type StudioScalar,
  type StudioTextComponent,
  validateApp,
} from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import type { StudioApi, StudioGetResult } from "./api";
import { Builder, type AskState, type BuilderAnchor, type BuilderTab } from "./Builder";
import type { ConfigureContext } from "./Configure";
import { DataDialog, HistoryDialog, MenuButton, MenuItem, MenuSection, PublishDialog } from "./dialogs";
import { DraftController, type DraftState } from "./draft";
import {
  COMPONENT_LABEL,
  componentTitle,
  disconnectedPages,
  incomingLinks,
  newComponentFor,
  newComponentId,
  newPageId,
  orderedPages,
  pageOf,
  PALETTE,
  reconnectOptions,
  requiredParams,
} from "./model";
import { Callout, componentIcon, PageView, TextView, type ViewMode } from "./PageView";
import { PageRunner, type RunnerState } from "./runner";
import { STUDIO_SAMPLE_CONNECTION, studioConnections, studioSampleMetadata, studioSampleParams, usesSampleConnection } from "./starters";

/**
 * One open App: Edit (sample data, palette, selection, Builder), Preview (sample data, links and
 * filters work, actions dry-run) and Live (the published copy, real data through helmd). The draft
 * saves as you go through `DraftController`; Live never changes until Publish.
 */

export type EditorInitial = {
  mode?: ViewMode;
  pageId?: PageId;
  selected?: ComponentId;
  builder?: { anchor: BuilderAnchor; tab: BuilderTab; ask?: AskState };
  metadata?: Record<string, StudioConnectionMetadata | null>;
  dialog?: "publish" | "history" | "data";
  /** Live: params for the first page (harness/tests). */
  liveParams?: Record<string, StudioScalar>;
  now?: number;
};

export type EditorProps = {
  api: StudioApi;
  initial: StudioGetResult;
  apps: readonly StudioAppSummary[];
  servers: readonly McpServerConfig[];
  sites: readonly { id: string; name: string }[];
  onBack(): void;
  onDeleted(): void;
  onChanged(summary: StudioAppSummary): void;
  openSite?(siteId: string): boolean;
  openIntegrations?(): void;
  editorInitial?: EditorInitial;
};

const DRAG_TYPE = "application/x-helm-studio";
type DragPayload = { kind: "new"; type: StudioComponentType } | { kind: "move"; id: ComponentId };

function useRunnerState(runner: PageRunner): RunnerState {
  return useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot);
}

/** Width of an element, tracked with ResizeObserver (SSR: wide). */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(1200);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    ro.observe(el);
    setWidth(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

export function StudioEditor(props: EditorProps) {
  const { api, editorInitial: seed } = props;
  const controller = useMemo(() => new DraftController(api, props.initial), [api, props.initial]);
  useEffect(() => () => controller.dispose(), [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const draft = state.draft;
  const now = seed?.now ?? Date.now();
  const nowFn = useCallback(() => seed?.now ?? Date.now(), [seed?.now]);

  const [mode, setMode] = useState<ViewMode>(seed?.mode ?? "edit");
  const [pageId, setPageId] = useState<PageId>(seed?.pageId && draft.pages[seed.pageId] ? seed.pageId : draft.homePageId);
  const [selected, setSelected] = useState<ComponentId | undefined>(seed?.selected);
  const [builder, setBuilder] = useState<{ anchor: BuilderAnchor; tab: BuilderTab; ask?: AskState } | undefined>(seed?.builder);
  const [editingText, setEditingText] = useState<ComponentId>();
  const [dialog, setDialog] = useState<"publish" | "history" | "data" | "delete" | undefined>(seed?.dialog);
  const [metadata, setMetadata] = useState<Record<string, StudioConnectionMetadata | null>>(seed?.metadata ?? {});
  const [metadataErrors, setMetadataErrors] = useState<Record<string, string>>({});
  const [discovering, setDiscovering] = useState<ReadonlySet<string>>(new Set());
  const [rootRef, width] = useWidth<HTMLDivElement>();
  const narrow = width < 640;
  const otherDocs = useRef(new Map<AppId, AppDoc | null>());
  const latest = useRef(state);
  latest.current = state;

  // Keep the edit page valid when pages are removed (here or in another window).
  useEffect(() => { if (!draft.pages[pageId]) setPageId(draft.homePageId); }, [draft, pageId]);
  useEffect(() => { if (selected && !draft.components[selected]) setSelected(undefined); }, [draft, selected]);
  useEffect(() => { props.onChanged(state.summary); }, [state.summary]);

  // Cached metadata for connections the App uses (no MCP calls: refresh=false).
  useEffect(() => {
    for (const connection of studioConnections(draft)) {
      if (connection === STUDIO_SAMPLE_CONNECTION || connection in metadata) continue;
      api.metadata({ connection, refresh: false }).then((r) => {
        setMetadata((m) => ({ ...m, [connection]: r.metadata }));
        if (r.error) setMetadataErrors((e) => ({ ...e, [connection]: r.error as string }));
      }, () => {});
    }
  }, [studioConnections(draft).join("|")]);

  const discover = useCallback((connection: string) => {
    if (connection === STUDIO_SAMPLE_CONNECTION) return;
    setDiscovering((s) => new Set(s).add(connection));
    setMetadataErrors((e) => { const next = { ...e }; delete next[connection]; return next; });
    api.metadata({ connection, refresh: true }).then((r) => {
      setMetadata((m) => ({ ...m, [connection]: r.metadata }));
      if (r.error || !r.metadata) setMetadataErrors((e) => ({ ...e, [connection]: r.error ?? "The server returned no metadata." }));
    }, (error: unknown) => {
      setMetadataErrors((e) => ({ ...e, [connection]: `Couldn’t discover fields: ${error instanceof Error ? error.message : String(error)}` }));
    }).finally(() => setDiscovering((s) => { const next = new Set(s); next.delete(connection); return next; }));
  }, [api]);

  const metadataList = useMemo(() => {
    const list: StudioConnectionMetadata[] = [];
    for (const c of new Set([...studioConnections(draft), ...Object.keys(metadata)])) {
      const m = c === STUDIO_SAMPLE_CONNECTION ? studioSampleMetadata(c, now) : metadata[c];
      if (m) list.push(m);
    }
    if (!list.some((m) => m.connection === STUDIO_SAMPLE_CONNECTION) && usesSampleConnection(draft)) list.push(studioSampleMetadata(STUDIO_SAMPLE_CONNECTION, now));
    return list;
  }, [draft, metadata]);
  const metadataRef = useRef(metadataList);
  metadataRef.current = metadataList;

  const loadOther = useCallback(async (appId: AppId, which: "draft" | "published") => {
    const key = `${which}:${appId}` as AppId;
    if (otherDocs.current.has(key)) return otherDocs.current.get(key) ?? null;
    const result = await api.get(appId).catch(() => null);
    const doc = result ? (which === "draft" ? result.draft : result.published) : null;
    otherDocs.current.set(key, doc);
    return doc;
  }, [api]);

  // --- runners ---------------------------------------------------------------------
  const sampleDeps = (forEdit: boolean) => ({
    api,
    mode: "sample" as const,
    docFor: (appId: AppId) => appId === latest.current.draft.id ? latest.current.draft : otherDocs.current.get(`draft:${appId}` as AppId),
    ...(forEdit ? {} : { loadDoc: (appId: AppId) => loadOther(appId, "draft") }),
    metadata: () => metadataRef.current,
    now: nowFn,
  });
  const editRunner = useMemo(() => new PageRunner(sampleDeps(true), { appId: draft.id, pageId }), [controller]);
  const [previewKey, setPreviewKey] = useState(0);
  const previewRunner = useMemo(() => new PageRunner(sampleDeps(false), { appId: draft.id, pageId, params: studioSampleParams(draft, pageId, now) }), [controller, previewKey]);
  const [liveKey, setLiveKey] = useState(0);
  const liveRunner = useMemo(() => {
    const published = latest.current.published;
    const start = seed?.pageId && published?.pages[seed.pageId] ? seed.pageId : published?.homePageId ?? draft.homePageId;
    return new PageRunner({
      api, mode: "live",
      docFor: (appId) => appId === latest.current.draft.id ? latest.current.published : otherDocs.current.get(`published:${appId}` as AppId),
      loadDoc: (appId) => loadOther(appId, "published"),
      now: nowFn,
    }, { appId: draft.id, pageId: start, ...(seed?.liveParams ? { params: seed.liveParams } : {}) });
  }, [controller, liveKey, state.published?.revision]);
  useEffect(() => () => editRunner.dispose(), [editRunner]);
  useEffect(() => () => previewRunner.dispose(), [previewRunner]);
  useEffect(() => () => liveRunner.dispose(), [liveRunner]);
  const editState = useRunnerState(editRunner);
  const previewState = useRunnerState(previewRunner);
  const liveState = useRunnerState(liveRunner);

  // Each page opens at its top; Back returns to where the viewer left it.
  const mainRef = useRef<HTMLElement>(null);
  const activeState = mode === "edit" ? editState : mode === "preview" ? previewState : liveState;
  const activeRunner = mode === "edit" ? editRunner : mode === "preview" ? previewRunner : liveRunner;
  const activeTop = activeState.stack.at(-1);
  // Navigation can cross App boundaries. Keep the editor attached to the original draft,
  // but render the linked App's document and never expose the original App's edits there.
  const activeDoc = activeRunner.currentDocument ?? draft;
  const linkedApp = activeDoc.id !== draft.id;
  const navKey = `${mode}:${activeState.stack.length}:${activeTop?.appId}:${activeTop?.pageId}:${JSON.stringify(activeTop?.params ?? {})}`;
  useEffect(() => { if (mainRef.current) mainRef.current.scrollTop = activeTop?.scrollTop ?? 0; }, [navKey]);
  // Informational notices (undo, replayed edits) fade on their own; warnings stay until dismissed.
  useEffect(() => {
    if (state.notice?.tone !== "info") return;
    const timer = setTimeout(() => controller.dismissNotice(), 4500);
    return () => clearTimeout(timer);
  }, [state.notice, controller]);

  // Sample runners follow the draft; Edit follows the page picker.
  useEffect(() => { editRunner.refreshSample(); previewRunner.refreshSample(); }, [draft, metadataList]);
  useEffect(() => {
    if (editRunner.current.pageId !== pageId) editRunner.open(draft.id, pageId, studioSampleParams(draft, pageId, now));
  }, [pageId]);
  useEffect(() => { if (mode === "live" && state.published) void liveRunner.load(); }, [mode, liveRunner]);

  const switchMode = (next: ViewMode) => {
    if (next === mode || linkedApp || activeState.acting) return;
    if (state.notice?.tone === "info") controller.dismissNotice();
    if (next === "preview") setPreviewKey((k) => k + 1);
    if (next === "live") setLiveKey((k) => k + 1);
    setBuilder(undefined);
    setEditingText(undefined);
    setMode(next);
  };

  // --- edit actions -------------------------------------------------------------------
  const apply = useCallback((ops: Parameters<DraftController["apply"]>[0], label?: string) => controller.apply(ops, label), [controller]);
  const insert = (type: StudioComponentType, index?: number) => {
    const page = draft.pages[pageId];
    if (!page) return;
    const at = index ?? (selected && page.components.includes(selected) ? page.components.indexOf(selected) + 1 : page.components.length);
    const id = newComponentId();
    if (apply([{ op: "addComponent", pageId, componentId: id, component: newComponentFor(type, draft, pageId), index: at }], `Add ${COMPONENT_LABEL[type].toLowerCase()}`)) {
      setSelected(id);
      if (type === "text") setEditingText(id);
      else setBuilder(type === "table" || type === "detail" ? undefined : { anchor: { kind: "component", componentId: id }, tab: "configure" });
    }
  };
  const move = (id: ComponentId, index: number) => {
    const page = draft.pages[pageId];
    if (!page) return;
    const clamped = Math.max(0, Math.min(index, page.components.length - 1));
    if (page.components.indexOf(id) !== clamped) apply([{ op: "moveComponent", componentId: id, index: clamped }], `Move ${componentTitle(draft, id)}`);
  };
  const openBuilder = (componentId: ComponentId, tab: BuilderTab) => { setSelected(componentId); setEditingText(undefined); setBuilder({ anchor: { kind: "component", componentId }, tab }); };
  const goToPage = (next: PageId) => {
    setBuilder(undefined);
    setSelected(undefined);
    setEditingText(undefined);
    if (mode === "edit") setPageId(next);
    else if (linkedApp) {
      // A direct open would discard the route back to the original App.
      const sample = mode === "preview" ? studioSampleParams(activeDoc, next, now) : {};
      const params = Object.fromEntries(Object.entries(sample).map(([key, value]) => [key, { const: value }]));
      void activeRunner.follow({ kind: "page", pageId: next, params });
    }
    else if (mode === "preview") previewRunner.open(draft.id, next, studioSampleParams(draft, next, now));
    else if (state.published?.pages[next]) liveRunner.open(draft.id, next);
  };
  const goToIssue = (issue: StudioIssue) => {
    switchMode("edit");
    const target = issue.componentId ? pageOf(draft, issue.componentId) : issue.pageId ?? (issue.queryId ? draft.queries[issue.queryId]?.pageId : undefined);
    if (target) setPageId(target);
    if (issue.componentId) openBuilder(issue.componentId, "configure");
    else if (target) setBuilder({ anchor: { kind: "page", pageId: target }, tab: "configure" });
  };

  const ctx: ConfigureContext = {
    doc: draft, now, apply, metadata, metadataErrors, discovering, discover,
    servers: props.servers, apps: props.apps, sites: props.sites,
    loadApp: (appId) => loadOther(appId, "draft"),
    select: (id) => setSelected(id),
    openPage: (id) => { setPageId(id); setMode("edit"); },
    close: () => setBuilder(undefined),
  };

  // Keyboard: ⌘Z undo, Esc closes / deselects, / asks, Enter configures, Alt+↑↓ reorders.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    const typing = target.closest("input, textarea, select, [contenteditable=true]");
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey && !typing && mode === "edit") {
      e.preventDefault();
      void controller.undo();
      return;
    }
    if (mode !== "edit" || typing) return;
    if (e.key === "Escape") {
      if (builder) setBuilder(undefined);
      else setSelected(undefined);
      return;
    }
    if (!selected) return;
    if (e.key === "/") { e.preventDefault(); openBuilder(selected, "ask"); }
    else if (e.key === "Enter" && target.dataset.studioComponent) {
      e.preventDefault();
      if (draft.components[selected]?.type === "text") setEditingText(selected);
      else openBuilder(selected, "configure");
    } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const index = draft.pages[pageId]?.components.indexOf(selected) ?? -1;
      move(selected, index + (e.key === "ArrowUp" ? -1 : 1));
      requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>(`[data-studio-component="${selected}"]`)?.focus());
    }
  };

  // --- drag and drop ------------------------------------------------------------------
  const [drop, setDrop] = useState<{ index: number; y: number } | undefined>();
  const pageBox = useRef<HTMLDivElement>(null);
  const dropIndexAt = (clientY: number) => {
    const items = [...(pageBox.current?.querySelectorAll<HTMLElement>("[data-studio-component]") ?? [])];
    const box = pageBox.current?.getBoundingClientRect();
    if (!box) return { index: 0, y: 0 };
    for (let i = 0; i < items.length; i++) {
      const r = (items[i] as HTMLElement).getBoundingClientRect();
      if (clientY < r.top + r.height / 2) return { index: i, y: r.top - box.top - 16 };
    }
    const last = items.at(-1)?.getBoundingClientRect();
    return { index: items.length, y: last ? last.bottom - box.top + 14 : 24 };
  };
  const readPayload = (e: DragEvent): DragPayload | undefined => {
    try { return JSON.parse(e.dataTransfer.getData(DRAG_TYPE)) as DragPayload; } catch { return undefined; }
  };
  const dragHandlers = mode === "edit" ? {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = e.dataTransfer.effectAllowed === "move" ? "move" : "copy";
      setDrop(dropIndexAt(e.clientY));
    },
    onDragLeave: (e: DragEvent) => { if (!pageBox.current?.contains(e.relatedTarget as Node)) setDrop(undefined); },
    onDrop: (e: DragEvent) => {
      const payload = readPayload(e);
      const at = dropIndexAt(e.clientY).index;
      setDrop(undefined);
      if (!payload) return;
      e.preventDefault();
      if (payload.kind === "new") insert(payload.type, at);
      else {
        const from = draft.pages[pageId]?.components.indexOf(payload.id) ?? -1;
        if (from >= 0) move(payload.id, at > from ? at - 1 : at);
      }
    },
  } : {};

  const validation = useMemo(() => validateApp(draft, { metadata: metadataList }), [draft, metadataList]);
  const blockersByComponent = useMemo(() => {
    const map = new Map<ComponentId, StudioIssue[]>();
    for (const issue of validation.issues) if (issue.componentId && issue.severity !== "warning") map.set(issue.componentId, [...(map.get(issue.componentId) ?? []), issue]);
    return map;
  }, [validation]);
  const unreachable = disconnectedPages(draft);

  // --- render helpers ---------------------------------------------------------------------
  const builderNode = (anchor: BuilderAnchor, sheet: boolean) => builder && <Builder ctx={ctx} api={api} anchor={anchor} tab={builder.tab} sheet={sheet}
    onTab={(tab) => setBuilder({ ...builder, tab })} onClose={() => setBuilder(undefined)} metadata={metadataList}
    baseRevision={state.confirmed.revision} pending={state.pending} {...(builder.ask ? { initialAsk: builder.ask } : {})} />;

  const wrap = (componentId: ComponentId, component: StudioComponent, body: ReactNode) => {
    const isSelected = selected === componentId;
    const Icon = componentIcon(component.type);
    const issues = blockersByComponent.get(componentId);
    const unbound = (component.type === "table" || component.type === "detail") && !component.query;
    const label = `${COMPONENT_LABEL[component.type]} · ${unbound ? "draft" : componentTitle(draft, componentId)}`;
    const popover = builder?.anchor.kind === "component" && builder.anchor.componentId === componentId && !narrow;
    return <div key={componentId} data-studio-component={componentId} data-selected={isSelected || undefined} tabIndex={0} role="group"
      aria-label={`${COMPONENT_LABEL[component.type]}: ${componentTitle(draft, componentId)}${isSelected ? " (selected)" : ""}`}
      onClick={(e) => { e.stopPropagation(); if (selected !== componentId) { setSelected(componentId); if (builder?.anchor.kind === "component" && builder.anchor.componentId !== componentId) setBuilder(undefined); } }}
      onDoubleClick={() => component.type === "text" && setEditingText(componentId)}
      onFocus={(e) => { if (e.target === e.currentTarget) setSelected(componentId); }}
      className={cx("group/comp relative rounded-lg outline-none",
        "before:pointer-events-none before:absolute before:-inset-[7px] before:rounded-[10px] before:transition-shadow before:duration-100 before:content-['']",
        isSelected ? "before:shadow-[inset_0_0_0_1.5px_var(--c-info)]" : "hover:before:shadow-[inset_0_0_0_1px_var(--c-line-2)] focus-visible:before:shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--c-info)_60%,transparent)]",
        popover && "z-20")}>
      {isSelected && <span className="pointer-events-none absolute -top-[21px] -left-[7px] flex max-w-[60%] items-center gap-1 truncate text-[10.5px] leading-3 font-semibold tracking-[0.01em] text-info">
        <Icon size={11} />{label}{component.type === "text" && <span className="font-normal text-fg-3">· double-click to edit</span>}
      </span>}
      <div className={cx("absolute -top-[23px] -right-[10px] z-10 flex items-center gap-1", !isSelected && "opacity-0 group-hover/comp:opacity-100 group-focus-within/comp:opacity-100")}>
        {issues && <span className="grid size-5 place-items-center rounded-full bg-warn-soft text-warn" title={issues.map((i) => i.message).join("\n")}><TriangleAlert size={11} /><span className="sr-only">{issues.length} issue(s)</span></span>}
        {isSelected && <button type="button" onClick={(e) => { e.stopPropagation(); openBuilder(componentId, "configure"); }}
          className={cx("inline-flex h-[22px] items-center gap-1 rounded-full bg-raised px-2 text-[11.5px] font-medium text-fg-2 shadow-[0_0_0_1px_var(--c-line-2),0_6px_16px_-6px_rgb(0_0_0/0.35)] hover:text-fg", builder?.tab === "configure" && popover && "text-fg shadow-[0_0_0_1.5px_var(--c-info),0_6px_16px_-6px_rgb(0_0_0/0.35)]")}>
          <SlidersHorizontal size={11} /> Configure
        </button>}
        <button type="button" aria-label={`Ask Builder about this ${COMPONENT_LABEL[component.type].toLowerCase()}`} onClick={(e) => { e.stopPropagation(); openBuilder(componentId, "ask"); }}
          className={cx("inline-flex h-[22px] items-center gap-1.5 rounded-full text-[11.5px] font-medium",
            isSelected ? cx("bg-raised pr-1.5 pl-2 text-fg shadow-[0_0_0_1px_var(--c-line-2),0_6px_16px_-6px_rgb(0_0_0/0.35)]", builder?.tab === "ask" && popover && "shadow-[0_0_0_1.5px_var(--c-info),0_6px_16px_-6px_rgb(0_0_0/0.35)]") : "px-1.5 text-fg-2")}>
          <span className={cx("relative size-2 shrink-0 rounded-full bg-info shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-info)_22%,transparent)]")}>
            {unbound && <span className="absolute inset-0 animate-ping rounded-full bg-info motion-reduce:hidden" />}
          </span>
          {isSelected && <>Ask Builder<kbd className="kbd h-4 min-w-4 px-1 font-mono text-[10px]">/</kbd></>}
        </button>
      </div>
      <button type="button" draggable aria-label={`Drag to reorder ${componentTitle(draft, componentId)}. Or press Alt+Up or Alt+Down.`}
        onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: "move", id: componentId } satisfies DragPayload)); e.dataTransfer.effectAllowed = "move"; }}
        onDragEnd={() => setDrop(undefined)}
        className="absolute top-0 -left-[24px] grid h-6 w-4 cursor-grab place-items-center rounded text-fg-3 opacity-0 group-hover/comp:opacity-100 focus-visible:opacity-100 hover:text-fg @max-[560px]/studio:hidden">
        <GripVertical size={13} />
      </button>
      {body}
      {popover && <div className="absolute top-[6px] -right-[8px] z-30">{builderNode(builder.anchor, false)}</div>}
    </div>;
  };

  const textEditor = (componentId: ComponentId, component: StudioTextComponent) => editingText === componentId
    ? <InlineText value={component.text} onDone={(text) => {
        setEditingText(undefined);
        if (text !== component.text) apply([{ op: "updateComponent", componentId, component: { type: "text", text } }], "Edit text");
      }} />
    : <TextView component={component} />;

  const page = draft.pages[pageId];
  const publishedLabel = state.summary.publishedRevision === null ? "Not published" : state.summary.hasUnpublishedChanges ? `Live r${state.summary.publishedRevision} · draft has changes` : `Live r${state.summary.publishedRevision} · up to date`;
  const sampleMode = mode !== "live";
  const currentPageId = mode === "edit" ? pageId : activeTop?.pageId ?? pageId;
  const appNames = Object.fromEntries(props.apps.map((a) => [a.id, a.name]));
  appNames[draft.id] = (mode === "live" ? state.published?.name : undefined) ?? draft.name;
  appNames[activeDoc.id] = activeDoc.name;
  const siteNames = Object.fromEntries(props.sites.map((s) => [s.id, s.name]));

  return <div ref={rootRef} onKeyDown={onKeyDown} className="@container/studio relative flex min-h-0 flex-1 flex-col bg-canvas" data-studio-editor data-studio-mode={mode}>
    <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-1.5 border-b border-line pr-[calc(1.25rem+var(--wc-pad,0px))] pl-3 @max-[560px]/studio:pr-[calc(0.75rem+var(--wc-pad,0px))] @max-[560px]/studio:pl-2">
      <button type="button" className="btn btn-ghost h-7 gap-0.5 pr-2 pl-1 text-fg-2" onClick={props.onBack} aria-label="Back to Apps library">
        <ChevronLeft size={15} /><span className="@max-[720px]/studio:hidden">Apps</span>
      </button>
      <span aria-hidden className="mx-0.5 h-4 w-px bg-line @max-[560px]/studio:hidden" />
      <div data-drag-region className="flex min-w-0 flex-1 items-center gap-1.5">
      <AppName doc={activeDoc} onRename={mode === "edit" ? (name) => apply([{ op: "setApp", name }], `Rename App to “${name}”`) : undefined} />
      <ChevronRight size={14} className="shrink-0 text-fg-3 @max-[720px]/studio:hidden" aria-hidden />
      <PagePicker doc={activeDoc} current={currentPageId} mode={mode} unreachable={mode === "edit" ? unreachable : []}
        onGo={goToPage} apply={apply}
        onNewPage={(name) => {
          const id = newPageId();
          if (apply([{ op: "addPage", pageId: id, name, returnTo: draft.homePageId }], `Add page “${name}”`)) { switchMode("edit"); setPageId(id); setBuilder({ anchor: { kind: "page", pageId: id }, tab: "configure" }); }
        }}
        onSettings={(id) => { switchMode("edit"); setPageId(id); setSelected(undefined); setBuilder({ anchor: { kind: "page", pageId: id }, tab: "configure" }); }}
        onAsk={(id) => { switchMode("edit"); setPageId(id); setSelected(undefined); setBuilder({ anchor: { kind: "page", pageId: id }, tab: "ask" }); }} />
      </div>
      <div data-drag-region className="ml-auto flex shrink-0 items-center gap-1.5">
        {mode === "edit" && <SaveStatus state={state} onRetry={() => controller.retry()} />}
        {sampleMode
          ? <span role="note" className="pill pill-warn h-[22px] gap-1 rounded-full px-2" title="Edit and Preview use sample rows. Actions are simulated.">
            <Database size={11} /><span className="@max-[960px]/studio:hidden">Sample data</span><span className="hidden @max-[960px]/studio:inline">Sample</span>
          </span>
          : <span role="note" className="pill pill-ok h-[22px] gap-1 rounded-full px-2" title="Live runs the published version with your own access.">
            <Radio size={11} /><span>Live</span>{state.published && <span className="tnum @max-[560px]/studio:hidden">· r{activeDoc.revision}</span>}
          </span>}
        <div role="group" aria-label="Mode" className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-line bg-field p-0.5">
          {([["edit", "Edit", Pencil], ["preview", "Preview", Eye], ["live", "Live", Radio]] as const).map(([value, text, Icon]) => <button key={value} type="button" aria-pressed={mode === value}
            disabled={linkedApp || activeState.acting}
            title={linkedApp ? "Go back to the original App to change modes" : value === "live" ? publishedLabel : value === "preview" ? "Try the App on sample data" : "Edit the draft"} onClick={() => switchMode(value)}
            className={cx("inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-sm font-medium transition-colors", mode === value ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.04)_inset,0_1px_2px_rgb(0_0_0/0.25)]" : "text-fg-3 hover:text-fg-2")}>
            <Icon size={13} /><span className="@max-[960px]/studio:sr-only">{text}</span>
          </button>)}
        </div>
        {mode === "edit" && <button type="button" className="icon-btn @max-[560px]/studio:hidden" aria-label={state.undo.length ? `Undo: ${state.undo.at(-1)?.label}` : "Nothing to undo"} title={state.undo.length ? `Undo: ${state.undo.at(-1)?.label} (⌘Z)` : "Nothing to undo"}
          disabled={!state.undo.length} onClick={() => void controller.undo()}><Undo2 size={15} /></button>}
        {sampleMode && !linkedApp && <button type="button" className={cx("btn h-7 @max-[480px]/studio:hidden", state.summary.hasUnpublishedChanges || state.summary.publishedRevision === null ? "btn-primary" : "")}
          onClick={() => setDialog("publish")} title={publishedLabel}>
          <Rocket size={13} /><span className="@max-[640px]/studio:sr-only">{state.summary.publishedRevision !== null && !state.summary.hasUnpublishedChanges ? "Published" : "Publish"}</span>
        </button>}
        {mode === "edit" && <MenuButton label="More" align="right" width={260} buttonClassName="icon-btn" button={<Ellipsis size={16} />}>
          {(close) => <>
            <MenuItem icon={<Database size={14} />} title="Data connections" detail={studioConnections(draft).map((c) => c === STUDIO_SAMPLE_CONNECTION ? "Sample data" : c).join(", ") || "None yet"} onClick={() => { close(); setDialog("data"); }} />
            <div className="hidden @max-[480px]/studio:block"><MenuItem icon={<Rocket size={14} />} title="Publish" detail={publishedLabel} onClick={() => { close(); setDialog("publish"); }} /></div>
            <MenuItem icon={<Undo2 size={14} />} title="Undo" detail={state.undo.at(-1)?.label ?? "Nothing to undo"} disabled={!state.undo.length} onClick={() => { close(); void controller.undo(); }} />
            <MenuItem icon={<History size={14} />} title="History" detail="Restore an earlier revision" onClick={() => { close(); setDialog("history"); }} />
            <MenuItem icon={<Settings2 size={14} />} title="Page settings" detail={draft.pages[currentPageId]?.name} onClick={() => { close(); switchMode("edit"); setPageId(currentPageId); setBuilder({ anchor: { kind: "page", pageId: currentPageId }, tab: "configure" }); }} />
            <div className="my-1 h-px bg-line" />
            <MenuItem icon={<Trash2 size={14} />} title="Delete App" tone="bad" onClick={() => { close(); setDialog("delete"); }} />
          </>}
        </MenuButton>}
      </div>
    </header>

    {mode === "edit" && state.offline && <div className="px-3 pt-2"><Callout tone="bad" action={<button type="button" className="btn h-6 px-2 text-xs" onClick={() => controller.retry()}>Retry</button>}>{state.offline} Your edits are kept here.</Callout></div>}
    {mode === "edit" && state.notice && <div className="px-3 pt-2"><Callout tone={state.notice.tone === "bad" ? "bad" : state.notice.tone === "warn" ? "warn" : "info"} live onDismiss={() => controller.dismissNotice()}>{state.notice.text}</Callout></div>}

    {mode === "edit" && narrow && <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-3 pt-2.5 [scrollbar-width:none]" role="toolbar" aria-label="Insert">
      <span className="section-title mr-0.5">Insert</span>
      {PALETTE.map((type) => <PaletteButton key={type} type={type} compact onInsert={() => insert(type)} />)}
    </div>}

    <div className="flex min-h-0 flex-1 gap-2.5 p-2.5 pt-2.5 @max-[560px]/studio:p-2">
      {mode === "edit" && !narrow && <aside aria-label="Insert and layers" className="flex w-[148px] shrink-0 flex-col gap-0.5 overflow-y-auto pt-1">
        <div className="section-title px-2 pt-1 pb-1">Insert</div>
        {PALETTE.map((type) => <PaletteButton key={type} type={type} onInsert={() => insert(type)} />)}
        <p className="px-2 pt-1 pb-3 text-2xs leading-[14px] text-fg-3">Drag onto the page, or click to add after the selection.</p>
        <div className="section-title truncate px-2 pb-1">{page?.name}</div>
        {page?.components.length ? page.components.map((id) => {
          const c = draft.components[id];
          if (!c) return null;
          const Icon = componentIcon(c.type);
          const unbound = (c.type === "table" || c.type === "detail") && !c.query;
          return <button key={id} type="button" aria-current={selected === id || undefined} onClick={() => setSelected(id)}
            className={cx("flex h-[26px] items-center gap-1.5 rounded-md px-2 text-left text-xs", selected === id ? "bg-info-soft text-fg" : "text-fg-2 hover:bg-field hover:text-fg")}>
            <Icon size={12} className="shrink-0 text-fg-3" /><span className="truncate">{componentTitle(draft, id)}</span>
            {unbound ? <span className="ml-auto text-[10px] text-info">draft</span> : blockersByComponent.has(id) ? <TriangleAlert size={11} className="ml-auto shrink-0 text-warn" /> : null}
          </button>;
        }) : <p className="px-2 text-2xs text-fg-3">Empty page</p>}
      </aside>}

      <main ref={mainRef} className="relative min-h-0 min-w-0 flex-1 overflow-y-auto rounded-xl border border-line bg-surface shadow-card" aria-label={`${activeDoc.name} canvas`}
        onScroll={(e) => activeRunner.rememberScroll(e.currentTarget.scrollTop)}
        onClick={() => { if (mode === "edit") { setSelected(undefined); setBuilder(undefined); setEditingText(undefined); } }}>
        {mode === "live" && !state.published ? <NotPublished onPublish={() => setDialog("publish")} />
          : <div ref={pageBox} className="relative mx-auto w-full max-w-[1000px]" {...dragHandlers}>
            {mode === "live" && !linkedApp && state.summary.hasUnpublishedChanges && <div className="px-6 pt-4 @max-[560px]/studio:px-4">
              <Callout tone="info" action={<button type="button" className="btn h-6 px-2 text-xs" onClick={() => setDialog("publish")}>Publish</button>}>
                Live runs the version you published (r{state.summary.publishedRevision}). Draft changes since then aren’t live yet.
              </Callout>
            </div>}
            {mode === "edit" && builder?.anchor.kind === "page" && !narrow && <div className="sticky top-2 z-30 flex justify-end px-4"><div className="absolute top-0 right-4">{builderNode(builder.anchor, false)}</div></div>}
            {mode === "edit" && unreachable.includes(pageId) && <div className="px-6 pt-5"><UnreachableBanner doc={draft} pageId={pageId} apply={apply} onSettings={() => setBuilder({ anchor: { kind: "page", pageId }, tab: "configure" })} /></div>}
            <PageView appNames={appNames} siteNames={siteNames} mode={mode} runner={activeRunner} state={activeState}
              {...(mode === "edit" ? { wrap, textEditor, onConfigure: openBuilder } : {})}
              {...(props.openSite ? { openSite: props.openSite } : {})}
              {...(props.openIntegrations ? { openIntegrations: props.openIntegrations } : {})}
              empty={mode === "edit" ? <EmptyCanvas over={!!drop} onInsert={(type) => insert(type)} onAsk={() => setBuilder({ anchor: { kind: "page", pageId }, tab: "ask" })} /> : undefined} />
            {drop && mode === "edit" && (page?.components.length ?? 0) > 0 && <div aria-hidden className="pointer-events-none absolute right-5 left-5 h-0.5 rounded-full bg-info shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-info)_18%,transparent)]" style={{ top: drop.y }} />}
          </div>}
      </main>
    </div>

    {builder && narrow && mode === "edit" && <div className="absolute inset-x-0 bottom-0 z-40 flex justify-center px-0">{builderNode(builder.anchor, true)}</div>}

    {dialog === "publish" && <PublishDialog controller={controller} state={state} metadata={metadata} servers={props.servers} sites={props.sites.map((s) => s.id)}
      discover={discover} discovering={discovering} onGoTo={goToIssue} onOpenLive={() => switchMode("live")} onClose={() => setDialog(undefined)} />}
    {dialog === "history" && <HistoryDialog api={api} controller={controller} state={state} onClose={() => setDialog(undefined)} />}
    {dialog === "data" && <DataDialog controller={controller} state={state} servers={props.servers} metadata={metadata} metadataErrors={metadataErrors}
      discover={discover} discovering={discovering} onClose={() => setDialog(undefined)} />}
    {dialog === "delete" && <DeleteAppDialog name={draft.name} onCancel={() => setDialog(undefined)} onDelete={async () => {
      await api.remove(draft.id);
      setDialog(undefined);
      props.onDeleted();
    }} />}
  </div>;
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function PaletteButton({ type, onInsert, compact }: { type: StudioComponentType; onInsert(): void; compact?: boolean }) {
  const Icon = componentIcon(type);
  return <button type="button" draggable onClick={onInsert} title={`Add ${COMPONENT_LABEL[type].toLowerCase()} (or drag onto the page)`}
    onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: "new", type } satisfies DragPayload)); e.dataTransfer.effectAllowed = "copy"; }}
    className={compact
      ? "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line px-2.5 text-[12.5px] font-medium text-fg hover:border-line-2 hover:bg-field"
      : "group flex h-[30px] w-full cursor-grab items-center gap-2 rounded-md px-2 text-left text-[12.5px] text-fg hover:bg-field active:cursor-grabbing"}>
    <Icon size={compact ? 13 : 14} className="shrink-0 text-fg-2" />{COMPONENT_LABEL[type]}
    {!compact && <GripVertical size={12} className="ml-auto text-fg-3 opacity-0 group-hover:opacity-100" />}
  </button>;
}

function EmptyCanvas({ over, onInsert, onAsk }: { over: boolean; onInsert(type: StudioComponentType): void; onAsk(): void }) {
  return <div className={cx("flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-xl border-[1.5px] border-dashed px-5 py-8 text-center transition-colors",
    over ? "border-info bg-info-soft" : "border-line-2")}>
    <div><p className="text-sm font-medium text-fg">Drop a component here</p><p className="mt-0.5 text-xs text-fg-3">Or pick one. Tables start as a sketch until you bind them to data.</p></div>
    <div className="flex flex-wrap justify-center gap-1.5">{PALETTE.map((type) => <PaletteButton key={type} type={type} compact onInsert={() => onInsert(type)} />)}</div>
    <button type="button" className="inline-flex items-center gap-1.5 text-xs font-medium text-fg-2 hover:text-fg" onClick={(e) => { e.stopPropagation(); onAsk(); }}>
      <Sparkles size={12} className="text-info" /> Or describe the page to Builder
    </button>
  </div>;
}

function InlineText({ value, onDone }: { value: string; onDone(text: string): void }) {
  const [text, setText] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; }
  }, [text]);
  return <div className="flex flex-col gap-1">
    <textarea ref={ref} value={text} aria-label="Edit text" maxLength={4000} rows={2}
      onChange={(e) => setText(e.target.value)} onBlur={() => onDone(text)} onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); onDone(value); }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onDone(text); }
      }}
      className="w-full resize-none rounded-md bg-field px-2 py-1.5 text-[13px] leading-5 text-fg outline-none shadow-[inset_0_0_0_1px_var(--c-line-2)] focus:shadow-[inset_0_0_0_1.5px_var(--c-info)]" />
    <span className="text-2xs text-fg-3">“# ” starts a heading · ⌘↵ or click away to save · Esc cancels</span>
  </div>;
}

function AppName({ doc, onRename }: { doc: AppDoc; onRename?(name: string): void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(doc.name);
  useEffect(() => setText(doc.name), [doc.name]);
  const initial = doc.name.trim().charAt(0).toUpperCase() || "A";
  return <div className="flex min-w-0 shrink items-center gap-2 @max-[560px]/studio:hidden">
    <span aria-hidden className="grid size-[22px] shrink-0 place-items-center rounded-[6.5px] bg-primary text-[11px] font-bold tracking-[-0.02em] text-primary-ink @max-[560px]/studio:hidden">{initial}</span>
    {!onRename ? <span className="max-w-[220px] truncate px-1 text-[13.5px] font-semibold text-fg @max-[720px]/studio:hidden">{doc.name}</span>
      : editing ? <input autoFocus aria-label="App name" value={text} maxLength={120} className="field h-7 w-[180px] px-2 text-sm font-semibold"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => { setEditing(false); if (text.trim() && text.trim() !== doc.name) onRename(text.trim()); else setText(doc.name); }}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { setText(doc.name); setEditing(false); } }} />
      : <button type="button" className="min-w-0 max-w-[220px] truncate rounded-md px-1 text-[13.5px] font-semibold tracking-[-0.01em] text-fg hover:bg-field @max-[720px]/studio:hidden" title="Rename App" onClick={() => setEditing(true)}>{doc.name}</button>}
  </div>;
}

function SaveStatus({ state, onRetry }: { state: DraftState; onRetry(): void }) {
  if (state.offline) return <button type="button" className="inline-flex items-center gap-1 text-xs text-bad" onClick={onRetry} title={state.offline}><CloudOff size={13} /><span className="@max-[720px]/studio:sr-only">Not saved · Retry</span></button>;
  if (state.saving || state.pending) return <span className="inline-flex items-center gap-1 text-xs text-fg-3" role="status"><Spinner size={11} /><span className="@max-[720px]/studio:sr-only">Saving</span></span>;
  return <span className="inline-flex items-center gap-1 text-xs text-fg-3 @max-[560px]/studio:hidden" role="status" title={`Draft revision ${state.confirmed.revision}`}>
    <Check size={12} /><span className="@max-[1080px]/studio:sr-only">Saved · r{state.confirmed.revision}</span>
  </span>;
}

function PagePicker({ doc, current, mode, unreachable, onGo, onNewPage, onSettings, onAsk, apply }: {
  doc: AppDoc; current: PageId; mode: ViewMode; unreachable: readonly PageId[];
  onGo(pageId: PageId): void; onNewPage(name: string): void; onSettings(pageId: PageId): void; onAsk(pageId: PageId): void;
  apply(ops: Parameters<DraftController["apply"]>[0], label?: string): boolean;
}) {
  const [naming, setNaming] = useState<string | undefined>();
  const incoming = incomingLinks(doc);
  const page = doc.pages[current];
  const isHome = current === doc.homePageId;
  return <MenuButton label={`Page: ${page?.name ?? "Page"}`} width={320} className="min-w-0 max-w-full" buttonClassName="inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-[13px] font-medium text-fg hover:bg-field aria-expanded:bg-field"
    button={<>
      {isHome ? <House size={13} className="shrink-0 text-fg-3 @max-[480px]/studio:hidden" /> : <FileText size={13} className="shrink-0 text-fg-3 @max-[480px]/studio:hidden" />}
      {isHome && page?.name === doc.name
        ? <><span className="@max-[720px]/studio:hidden">Home</span><span className="truncate @min-[720px]/studio:hidden">{page.name}</span></>
        : <span className="truncate">{page?.name ?? "Page"}</span>}
      {unreachable.length > 0 && <span className="size-1.5 shrink-0 rounded-full bg-warn" title={`${unreachable.length} page(s) nothing links to`} />}
      <ChevronDown size={13} className="shrink-0 text-fg-3" />
    </>}>
    {(close) => <>
      <MenuSection>Pages in {doc.name}</MenuSection>
      {orderedPages(doc).map((id) => {
        const p = doc.pages[id];
        if (!p) return null;
        const home = id === doc.homePageId;
        const from = incoming.get(id)?.[0];
        const lost = unreachable.includes(id);
        const needsParams = requiredParams(doc, id).length > 0 && mode === "live";
        const fix = lost ? reconnectOptions(doc, id)[0] : undefined;
        return <div key={id}>
          <MenuItem current={id === current} disabled={needsParams}
            icon={home ? <House size={14} /> : <FileText size={14} />}
            title={p.name}
            detail={home ? "Home · opens first" : lost ? <span className="text-warn">Unreachable · nothing links here</span> : needsParams ? "Open it from a row" : from ? `From ${doc.pages[from.pageId]?.name} › ${from.where}` : "Linked"}
            meta={id === current ? <Check size={13} /> : lost ? <TriangleAlert size={13} className="text-warn" /> : undefined}
            onClick={() => { close(); onGo(id); }} />
          {lost && mode === "edit" && <div className="flex flex-wrap gap-1.5 pt-0.5 pr-2 pb-2 pl-[34px]">
            {fix && <button type="button" className="btn h-6 px-2 text-xs" title={fix.detail} onClick={() => { if (apply(fix.ops, fix.label)) close(); }}>Reconnect</button>}
            <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => { close(); onSettings(id); }}>Settings</button>
          </div>}
        </div>;
      })}
      {mode === "edit" && <>
        <div className="my-1 h-px bg-line" />
        {naming === undefined ? <MenuItem icon={<Plus size={14} />} title="New page" detail="Starts empty, with Back to Home" onClick={() => setNaming("")} />
          : <form className="flex items-center gap-1.5 px-2 py-1" onSubmit={(e) => { e.preventDefault(); if (naming.trim()) { onNewPage(naming.trim().slice(0, 80)); setNaming(undefined); close(); } }}>
            <input autoFocus aria-label="New page name" placeholder="Page name" className="field h-7 flex-1 text-sm" value={naming} onChange={(e) => setNaming(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setNaming(undefined); } }} />
            <button type="submit" className="btn btn-primary h-7" disabled={!naming.trim()}>Add</button>
          </form>}
        <MenuItem icon={<Settings2 size={14} />} title="Page settings" detail="Name, params, Back, Home" onClick={() => { close(); onSettings(current); }} />
        <MenuItem icon={<Sparkles size={14} />} title="Ask Builder about this page" onClick={() => { close(); onAsk(current); }} />
      </>}
    </>}
  </MenuButton>;
}

function UnreachableBanner({ doc, pageId, apply, onSettings }: { doc: AppDoc; pageId: PageId; apply(ops: Parameters<DraftController["apply"]>[0], label?: string): boolean; onSettings(): void }) {
  const options = reconnectOptions(doc, pageId);
  return <Callout tone="warn" action={<div className="flex shrink-0 gap-1.5">
    {options[0] && <button type="button" className="btn h-6 px-2 text-xs" title={options[0].detail} onClick={(e) => { e.stopPropagation(); apply(options[0]!.ops, options[0]!.label); }}>Reconnect</button>}
    <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={(e) => { e.stopPropagation(); onSettings(); }}>Options</button>
  </div>}>
    Nothing links to “{doc.pages[pageId]?.name}”, so people can’t reach it. {options[0] ? `Reconnect adds: ${options[0].label.replace(/^Add /, "")}.` : "Add a link to it from a reachable page."}
  </Callout>;
}

function NotPublished({ onPublish }: { onPublish(): void }) {
  return <div className="flex min-h-[320px] flex-col items-center justify-center gap-3 px-6 py-12 text-center">
    <span className="grid size-10 place-items-center rounded-xl border border-line bg-surface text-fg-2 shadow-card"><Radio size={18} strokeWidth={1.6} /></span>
    <div className="max-w-[360px]"><p className="text-base font-medium text-fg">Not published yet</p>
      <p className="mt-1 text-sm text-fg-3">Live runs only a published version, with real data and your own access. Publish when the draft is ready; editing continues separately.</p></div>
    <button type="button" className="btn btn-primary" onClick={onPublish}><Rocket size={13} /> Publish</button>
  </div>;
}

function DeleteAppDialog({ name, onCancel, onDelete }: { name: string; onCancel(): void; onDelete(): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return <Modal title={`Delete ${name}?`} description="Its drafts, published version and history are removed for good. Other Apps that link here show a disabled link." onClose={onCancel} width={440}>
    {error && <p className="mb-3 text-sm text-bad" role="alert">{error}</p>}
    <div className="flex justify-end gap-2">
      <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      <button type="button" className="btn btn-danger" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await onDelete(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
      }}>{busy && <Spinner size={12} />} Delete App</button>
    </div>
  </Modal>;
}
