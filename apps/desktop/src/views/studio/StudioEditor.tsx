import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from "react";
import {
  ArrowDown, ArrowUp, Columns2, Copy, Check, ChevronDown, ChevronLeft, ChevronRight, CloudOff, Database, Ellipsis, Eye, FileText, GripVertical, History, House, Pencil, Plus, Radio,
  Rocket, Sparkles, Trash2, TriangleAlert, Undo2,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  type McpServerConfig,
  type PageId,
  type StudioAppSummary,
  type StudioComponent,
  type StudioAskTurn,
  type StudioConnectionMetadata,
  type StudioIssue,
  type StudioTextComponent,
  STUDIO_LIMITS,
  studioAttachedIds,
  validateApp,
} from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import { SidebarDrawerTrigger } from "../../components/WorkSidebar";
import { isMac } from "../../lib/presentation";
import { findSplitForKey, otherSplitSide, splitSideOfKey } from "../../lib/split-tabs";
import { useHelmStore } from "../../store/useHelmStore";
import type { StudioApi, StudioGetResult } from "./api";
import { type Anchor, anchorKey, attachmentTarget, pageChat, useAsk, working } from "./ask";
import { Builder, ChatToggle } from "./Builder";
import { HistoryDialog, MenuButton, MenuItem, MenuSection, PUBLISH_DESCRIPTION, PublishError, type PublishResult } from "./dialogs";
import { catalogEntry, catalogIcon, catalogLabel, DRAG_TYPE, type DragPayload, type InsertItem, insertOps, InsertPalette, NameDefinition, PaletteButton } from "./InsertPalette";
import { duplicateOps, duplicateReason } from "./duplicate";
import { DraftController, type DraftState } from "./draft";
import {
  componentTitle,
  disconnectedPages,
  incomingLinks,
  newPageId,
  orderedPages,
  pageOf,
  reconnectOptions,
  requiredParams,
} from "./model";
import { Callout, PageView, TextView, type ViewMode } from "./PageView";
import { PageRunner, type RunnerState } from "./runner";
import { STUDIO_SAMPLE_CONNECTION, studioConnections, studioSampleMetadata, studioSampleParams } from "./starters";

/**
 * One open App: Edit (sample data, palette, selection, Builder), Preview (sample data, links and
 * filters work, actions dry-run) and Live (the published copy, real data through helmd). The draft
 * saves as you go through `DraftController`; Live never changes until Publish.
 */

export type EditorInitial = {
  mode?: ViewMode;
  pageId?: PageId;
  selected?: ComponentId;
  builder?: Anchor;
  turns?: StudioAskTurn[];
  now?: number;
};

export type EditorProps = {
  api: StudioApi;
  pod: string;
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
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const draft = state.draft;
  const now = seed?.now ?? Date.now();
  const nowFn = useCallback(() => seed?.now ?? Date.now(), [seed?.now]);

  const [mode, setMode] = useState<ViewMode>(seed?.mode ?? (state.published ? "live" : "edit"));
  const [pageId, setPageId] = useState<PageId>(seed?.pageId && draft.pages[seed.pageId] ? seed.pageId : draft.homePageId);
  const [selected, setSelected] = useState<ComponentId | undefined>(seed?.selected);
  const [target, setBuilder] = useState<Anchor | undefined>(seed?.builder);
  const [publishHelp, setPublishHelp] = useState<string>();
  const ask = useAsk(props.pod, api, controller, mode === "edit", seed?.turns);
  const chat = pageChat(draft, pageId, ask);
  const resumeTarget = (id: PageId): Anchor => {
    const saved = pageChat(draft, id, ask).drafts.findLast((d) => d.anchor.kind === "component" &&
      studioAttachedIds(d.anchor).every((cid) => draft.pages[id]?.components.includes(cid)));
    return saved?.anchor ?? { kind: "page", pageId: id };
  };
  const builder = target ?? resumeTarget(pageId);
  const attached = studioAttachedIds(builder);
  const [editingText, setEditingText] = useState<ComponentId>();
  const [dialog, setDialog] = useState<"history" | "delete" | undefined>();
  const [publishResult, setPublishResult] = useState<PublishResult>();
  const [publishing, setPublishing] = useState(false);
  const [metadata, setMetadata] = useState<Record<string, StudioConnectionMetadata | null>>({});
  const [rootRef, width] = useWidth<HTMLDivElement>();
  const narrow = width < 600;
  const [palette, setPalette] = useState(false);
  const [customAt, setCustomAt] = useState<number>();
  const [managePage, setManagePage] = useState<PageId>();
  const otherDocs = useRef(new Map<AppId, AppDoc | null>());
  const latest = useRef(state);
  latest.current = state;

  // Keep the edit page valid when pages are removed (here or in another window).
  useEffect(() => { if (!draft.pages[pageId]) setPageId(draft.homePageId); }, [draft, pageId]);
  useEffect(() => {
    if (selected && !draft.pages[pageId]?.components.includes(selected)) setSelected(undefined);
    if (!target) return;
    const ids = studioAttachedIds(target);
    const remaining = ids.filter((id) => draft.pages[pageId]?.components.includes(id));
    if (ids.length !== remaining.length || (target.kind === "page" && target.pageId !== pageId)) {
      const next = attachmentTarget(pageId, remaining);
      if (draft.pages[pageId]) ask.retarget(target, next, pageId);
      setBuilder(next);
      setPublishHelp(undefined);
    }
  }, [draft, pageId, selected, target]);
  useEffect(() => { props.onChanged(state.summary); }, [state.summary]);

  // Cached metadata for connections the App uses (no MCP calls: refresh=false).
  useEffect(() => {
    for (const connection of studioConnections(draft)) {
      if (connection === STUDIO_SAMPLE_CONNECTION || metadata[connection]) continue;
      api.metadata({ connection, refresh: false }).then((r) => {
        setMetadata((m) => ({ ...m, [connection]: r.metadata }));
      }, () => {});
    }
  }, [studioConnections(draft).join("|"), state.epoch]);

  const metadataList = useMemo(() => {
    const list: StudioConnectionMetadata[] = [];
    for (const c of new Set([...studioConnections(draft), ...Object.keys(metadata)])) {
      const m = c === STUDIO_SAMPLE_CONNECTION ? studioSampleMetadata(c, now) : metadata[c];
      if (m) list.push(m);
    }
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
  const liveRunner = useMemo(() => {
    const published = latest.current.published;
    const start = seed?.pageId && published?.pages[seed.pageId] ? seed.pageId : published?.homePageId ?? draft.homePageId;
    return new PageRunner({
      api, mode: "live",
      docFor: (appId) => appId === latest.current.draft.id ? latest.current.published : otherDocs.current.get(`published:${appId}` as AppId),
      loadDoc: (appId) => loadOther(appId, "published"),
      now: nowFn,
    }, { appId: draft.id, pageId: start });
  }, [controller, state.published?.revision, mode === "live"]);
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
    setBuilder(undefined);
    setEditingText(undefined);
    setPublishResult(undefined);
    setPalette(false);
    setMode(next);
  };

  // --- edit actions -------------------------------------------------------------------
  const apply = useCallback((ops: Parameters<DraftController["apply"]>[0], label?: string) => controller.apply(ops, label), [controller]);
  const showComponent = (id: ComponentId) => {
    setSelected(id);
    requestAnimationFrame(() => pageBox.current?.querySelector<HTMLElement>(`[data-studio-component="${id}"]`)?.scrollIntoView({ block: "nearest" }));
  };
  const openBuilder = (target: Anchor, message?: string) => {
    const targetPage = target.kind === "page" ? target.pageId : target.kind === "component" ? pageOf(draft, target.componentId) ?? pageId : pageId;
    if (!message && targetPage === pageId) ask.retarget(builder, target, pageId);
    setPublishHelp(message);
    setEditingText(undefined);
    setPalette(false);
    if (targetPage !== pageId) setPageId(targetPage);
    if (target.kind === "component") showComponent(target.componentId);
    else setSelected(undefined);
    setBuilder(target);
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLTextAreaElement>("[data-studio-builder] textarea")?.focus());
  };
  const askComponent = (componentId: ComponentId) => {
    openBuilder(attachmentTarget(pageId, [componentId, ...attached]));
  };
  const askPage = (id: PageId) => openBuilder({ kind: "page", pageId: id });
  const page = draft.pages[pageId];
  const pageFull = (page?.components.length ?? 0) >= STUDIO_LIMITS.maxComponentsPerPage;
  const insert = (item: InsertItem, index?: number, name?: string) => {
    const entry = catalogEntry(item.type);
    if (!page || !entry || pageFull) return;
    const at = index ?? (selected && page.components.includes(selected) ? page.components.indexOf(selected) + 1 : page.components.length);
    if (item.type === "custom" && !item.definitionId && !name) { setCustomAt(at); return; }
    const { ops, componentId } = insertOps(draft, pageId, item, at, name);
    if (apply(ops, `Add ${entry.label.toLowerCase()}`)) {
      setPalette(false);
      if (item.type !== "text") askComponent(componentId);
      else {
        showComponent(componentId);
        setBuilder(undefined);
        setEditingText(componentId);
      }
    }
  };
  const move = (id: ComponentId, index: number) => {
    if (!page) return;
    const clamped = Math.max(0, Math.min(index, page.components.length - 1));
    if (page.components.indexOf(id) !== clamped) apply([{ op: "moveComponent", componentId: id, index: clamped }], `Move ${componentTitle(draft, id)}`);
  };
  const goToPage = (next: PageId) => {
    const target = mode === "edit" ? resumeTarget(next) : undefined;
    setBuilder(target);
    setSelected(target?.kind === "component" ? target.componentId : undefined);
    setPublishHelp(undefined);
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
  const publish = async () => {
    if (publishing) return;
    setPublishing(true);
    setPublishHelp(undefined);
    setPublishResult(undefined);
    const result = await controller.publish();
    setPublishResult(result);
    setPublishing(false);
  };
  const askAboutIssue = (issue?: StudioIssue) => {
    if (!publishResult || publishResult.ok) return;
    const target = issue?.pageId ?? (issue?.queryId ? draft.queries[issue.queryId]?.pageId : undefined);
    const anchor: Anchor = issue?.componentId && draft.components[issue.componentId]
      ? { kind: "component", componentId: issue.componentId }
      : { kind: "page", pageId: target && draft.pages[target] ? target : pageId };
    const message = issue?.message ?? publishResult.message;
    // Keep diagnostics out of requests. A quoted server name can be interpreted as a binding instruction.
    setPublishResult(undefined);
    switchMode("edit");
    openBuilder(anchor, message);
  };

  // Keyboard: ⌘Z undo, Esc closes / deselects, / asks, Alt+↑↓ reorders.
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
      setSelected(undefined);
      if (attached.length) askPage(pageId);
      return;
    }
    if (e.key === "/") { e.preventDefault(); if (selected) askComponent(selected); else askPage(pageId); return; }
    if (!selected) return;
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const index = draft.pages[pageId]?.components.indexOf(selected) ?? -1;
      move(selected, index + (e.key === "ArrowUp" ? -1 : 1));
      requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>(`[data-studio-component="${selected}"] [data-attach-component]`)?.focus());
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
      if (pageFull && e.dataTransfer.effectAllowed !== "move") { setDrop(undefined); return; }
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
      if (payload.kind === "new") insert(payload, at);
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
  const wrap = (componentId: ComponentId, component: StudioComponent, body: ReactNode) => {
    const isSelected = selected === componentId;
    const Icon = catalogIcon(component);
    const issues = blockersByComponent.get(componentId);
    const unbound = (component.type === "table" || component.type === "detail") && !component.query;
    const name = catalogLabel(component);
    const label = `${name} · ${unbound ? "draft" : componentTitle(draft, componentId)}`;
    const turn = ask.turns.findLast((t) => studioAttachedIds(t.anchor).includes(componentId));
    const running = ask.turns.some((t) => studioAttachedIds(t.anchor).includes(componentId) && working(t));
    const failed = turn?.status === "failed";
    const editing = editingText === componentId;
    const active = attached.includes(componentId);
    return <div key={componentId} data-studio-component={componentId} data-selected={isSelected || undefined} role="group"
      aria-label={`${name}: ${componentTitle(draft, componentId)}${isSelected ? " (selected)" : ""}`}
      onClick={(e) => e.stopPropagation()}
      className={cx("group/comp relative isolate scroll-mt-7 scroll-mb-2 rounded-lg outline-none",
        "before:pointer-events-none before:absolute before:-inset-[7px] before:rounded-[10px] before:transition-shadow before:duration-100 before:content-['']",
        isSelected || active ? "before:shadow-[inset_0_0_0_1.5px_var(--c-info)]" : "hover:before:shadow-[inset_0_0_0_1px_var(--c-line-2)] focus-within:before:shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--c-info)_60%,transparent)]",
        isSelected && "z-20")}>
      {isSelected && <span className="pointer-events-none absolute -top-[21px] -left-[7px] flex max-w-[calc(100%-132px)] items-center gap-1 truncate text-[10.5px] leading-3 font-semibold tracking-[0.01em] text-info">
        <Icon size={11} />{label}{component.type === "text" && <span className="font-normal text-fg-3">· double-click to edit</span>}
      </span>}
      <div className={cx("absolute -top-[23px] -right-[10px] z-10 flex items-center gap-1", !isSelected && !active && !unbound && !running && !failed && !ask.drafts[componentId] && "opacity-0 group-hover/comp:opacity-100 group-focus-within/comp:opacity-100")}>
        {issues && <span className="grid size-5 place-items-center rounded-full bg-warn-soft text-warn" title={issues.map((i) => i.message).join("\n")}><TriangleAlert size={11} /><span className="sr-only">{issues.length} issue(s)</span></span>}
        {isSelected && <ComponentMenu doc={draft} pageId={pageId} id={componentId} component={component}
          onMove={move} onText={() => { setBuilder(undefined); setEditingText(componentId); }} apply={apply}
          onSelect={(next) => {
            if (next) askComponent(next);
            else setSelected(undefined);
          }} />}
        {running && <Spinner size={12} />}
        {failed && <TriangleAlert size={12} className="text-bad" aria-label="Edit failed" />}
      </div>
      <button type="button" draggable aria-label={`Drag to reorder ${componentTitle(draft, componentId)}. Or press Alt+Up or Alt+Down.`}
        onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: "move", id: componentId } satisfies DragPayload)); e.dataTransfer.effectAllowed = "move"; }}
        onDragEnd={() => setDrop(undefined)}
        className="absolute top-0 -left-[24px] grid h-6 w-4 cursor-grab place-items-center rounded text-fg-3 opacity-0 group-hover/comp:opacity-100 focus-visible:opacity-100 hover:text-fg @max-[560px]/studio:hidden">
        <GripVertical size={13} />
      </button>
      {/* In Edit the entire rendered component is one hit target, including disabled controls.
          Inline text editing, the drag handle and the component menu remain independent. */}
      <div inert={!editing} className="relative z-0">{body}</div>
      {!editing && <button type="button" data-attach-component aria-label={`Attach ${label} to chat`} aria-pressed={active}
        className="absolute inset-0 z-[1] min-h-3 cursor-pointer rounded-lg focus-visible:outline-none"
        onFocus={() => setSelected(componentId)}
        onClick={() => askComponent(componentId)}
        onDoubleClick={() => { if (component.type === "text") { setBuilder(undefined); setEditingText(componentId); } }} />}
    </div>;
  };

  const textEditor = (componentId: ComponentId, component: StudioTextComponent) => editingText === componentId
    ? <InlineText value={component.text} onDone={(text) => {
        setEditingText(undefined);
        if (text !== component.text) apply([{ op: "updateComponent", componentId, component: { type: "text", text } }], "Edit text");
      }} />
    : <TextView component={component} />;

  const sources = studioConnections(draft).filter((id) => id !== STUDIO_SAMPLE_CONNECTION).map((id) => props.servers.find((s) => s.id === id)?.name ?? id).join(", ");
  const publishedLabel = state.summary.publishedRevision === null ? "Not published" : state.summary.hasUnpublishedChanges ? `Live r${state.summary.publishedRevision} · draft has changes` : `Live r${state.summary.publishedRevision} · up to date`;
  const sampleMode = mode !== "live";
  const currentPageId = mode === "edit" ? pageId : activeTop?.pageId ?? pageId;
  const appNames = Object.fromEntries(props.apps.map((a) => [a.id, a.name]));
  appNames[draft.id] = (mode === "live" ? state.published?.name : undefined) ?? draft.name;
  appNames[activeDoc.id] = activeDoc.name;
  const siteNames = Object.fromEntries(props.sites.map((s) => [s.id, s.name]));

  const { studioAskOpen, studioSplitKind, isPopout } = useHelmStore(useShallow((s) => {
    if (s.popoutTarget) return { studioAskOpen: false, studioSplitKind: undefined, isPopout: true };
    const hit = findSplitForKey(s.splitGroups, `studio:${draft.id}`);
    if (!hit) return { studioAskOpen: false, studioSplitKind: undefined, isPopout: false };
    const side = splitSideOfKey(hit, `studio:${draft.id}`);
    if (!side) return { studioAskOpen: false, studioSplitKind: undefined, isPopout: false };
    const peer = hit[otherSplitSide(side)];
    return {
      studioAskOpen: peer.kind === "chat" || peer.kind === "draft",
      studioSplitKind: peer.kind,
      isPopout: false,
    };
  }));
  const studioPickerOpen = studioSplitKind === "picker";
  const toggleStudioAsk = () => {
    useHelmStore.getState().openAskSplitForTarget({ kind: "studio", studioAppId: draft.id, title: draft.name });
  };
  const toggleStudioSplit = () => {
    useHelmStore.getState().openSplitPicker({ kind: "studio", studioAppId: draft.id, title: draft.name });
  };

  return <div ref={rootRef} onKeyDown={onKeyDown} className="@container/studio relative flex min-h-0 flex-1 flex-col bg-canvas" data-studio-editor data-studio-mode={mode}>
    <header data-drag-region className="flex h-[44px] shrink-0 items-center gap-1.5 border-b border-line px-3 @max-[560px]/studio:px-2">
      <SidebarDrawerTrigger />
      <button type="button" data-no-drag className="no-drag btn btn-ghost h-7 gap-0.5 pr-2 pl-1 text-fg-2" onClick={async () => {
        await controller.settled();
        if (controller.getSnapshot().offline) switchMode("edit");
        else props.onBack();
      }} aria-label="Back to Apps library">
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
          if (apply([{ op: "addPage", pageId: id, name, returnTo: draft.homePageId }], `Add page “${name}”`)) goToPage(id);
        }}
        onSettings={setManagePage} />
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
        {!isPopout && (!studioSplitKind || studioPickerOpen) && (
          <button
            type="button"
            data-no-drag
            data-toolbar-split-view
            aria-pressed={studioPickerOpen}
            title={studioPickerOpen ? "Cancel split view" : `Open in split view (${isMac ? "⇧⌘\\" : "Ctrl+Shift+\\"})`}
            onClick={toggleStudioSplit}
            className={cx(
              "no-drag inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[6px] border px-2 text-xs font-medium transition-colors",
              studioPickerOpen
                ? "border-[color-mix(in_srgb,var(--c-info)_42%,transparent)] bg-[color-mix(in_srgb,var(--c-info)_14%,transparent)] text-info"
                : "border-line-2 bg-surface text-fg-2 hover:bg-hover hover:text-fg",
            )}
          >
            <Columns2 size={12} className={studioPickerOpen ? "text-info" : "text-fg-3"} />
            <span className="@max-[720px]/studio:hidden">Split</span>
          </button>
        )}
        <button
          type="button"
          data-no-drag
          data-studio-ask-helm
          aria-pressed={studioAskOpen}
          title={studioAskOpen ? "Hide Ask Helm" : "Ask Helm about this app"}
          onClick={toggleStudioAsk}
          className={cx(
            "no-drag inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[6px] border px-2 text-xs font-medium transition-colors",
            studioAskOpen
              ? "border-[color-mix(in_srgb,var(--c-info)_42%,transparent)] bg-[color-mix(in_srgb,var(--c-info)_14%,transparent)] text-info"
              : "border-line-2 bg-surface text-fg-2 hover:bg-hover hover:text-fg",
          )}
        >
          <Sparkles size={12} className={studioAskOpen ? "text-info" : "text-fg-3"} />
          <span className="@max-[720px]/studio:hidden">Ask Helm</span>
        </button>
        {sampleMode && !linkedApp && <button type="button" className={cx("btn h-7 @max-[480px]/studio:hidden", state.summary.hasUnpublishedChanges || state.summary.publishedRevision === null ? "btn-primary" : "")}
          onClick={() => void publish()} disabled={publishing} title={`${PUBLISH_DESCRIPTION} ${publishedLabel}`}>
          {publishing ? <Spinner size={13} /> : <Rocket size={13} />}<span className="@max-[640px]/studio:sr-only">{publishing ? "Publishing…" : "Publish"}</span>
        </button>}
        {mode === "edit" && <MenuButton label="More" align="right" width={260} buttonClassName="icon-btn" button={<Ellipsis size={16} />}>
          {(close) => <>
            <div className="hidden @max-[480px]/studio:block"><MenuItem icon={<Rocket size={14} />} title="Publish" disabled={publishing} detail={PUBLISH_DESCRIPTION} onClick={() => { close(); void publish(); }} /></div>
            <MenuItem icon={<Undo2 size={14} />} title="Undo" detail={state.undo.at(-1)?.label ?? "Nothing to undo"} disabled={!state.undo.length} onClick={() => { close(); void controller.undo(); }} />
            <MenuItem icon={<History size={14} />} title="History" detail="Restore an earlier revision" onClick={() => { close(); setDialog("history"); }} />
            <MenuItem icon={<Pencil size={14} />} title="Manage page" detail={draft.pages[currentPageId]?.name} onClick={() => { close(); setManagePage(pageId); }} />
            <div className="my-1 h-px bg-line" />
            <MenuItem icon={<Trash2 size={14} />} title="Delete App" tone="bad" onClick={() => { close(); setDialog("delete"); }} />
          </>}
        </MenuButton>}
      </div>
    </header>

    {mode === "edit" && state.offline && <div className="px-3 pt-2"><Callout tone="bad" action={<button type="button" className="btn h-6 px-2 text-xs" onClick={() => controller.retry()}>Retry</button>}>{state.offline} Your edits are kept here.</Callout></div>}
    {mode === "edit" && state.notice && <div className="px-3 pt-2"><Callout tone={state.notice.tone} live onDismiss={() => controller.dismissNotice()}>{state.notice.text}</Callout></div>}

    {publishResult?.ok && <div className="px-3 pt-2"><Callout tone="ok" live onDismiss={() => setPublishResult(undefined)}
      action={mode !== "live" && <button type="button" className="btn h-6 px-2 text-xs" onClick={() => switchMode("live")}>Open Live</button>}>
      Published revision {publishResult.published.revision} on this pod.{sources && ` Connected to ${sources}.`}
      {publishResult.issues.length > 0 && <p className="text-xs">{publishResult.issues[0]?.message}</p>}
    </Callout></div>}

    <div className="relative flex min-h-0 flex-1 flex-col gap-2.5 p-2.5 @max-[560px]/studio:p-2">
      <main ref={mainRef} className="relative min-h-0 min-w-0 flex-1 overflow-y-auto rounded-xl border border-line bg-surface shadow-card" aria-label={`${activeDoc.name} canvas`}
        onScroll={(e) => activeRunner.rememberScroll(e.currentTarget.scrollTop)}
        onClick={() => { if (mode === "edit") { setSelected(undefined); if (attached.length) askPage(pageId); setEditingText(undefined); setPalette(false); } }}>
        {mode === "live" && !state.published ? <NotPublished onPublish={() => void publish()} />
          : <div ref={pageBox} className="relative mx-auto w-full max-w-[1000px]" {...dragHandlers}>
            {mode === "live" && !linkedApp && state.summary.hasUnpublishedChanges && <div className="px-6 pt-4 @max-[560px]/studio:px-4">
              <Callout tone="info" action={<button type="button" className="btn h-6 px-2 text-xs" onClick={() => switchMode("edit")}>Edit draft</button>}>
                Live runs the version you published (r{state.summary.publishedRevision}). Draft changes since then aren’t live yet.
              </Callout>
            </div>}
            {mode === "edit" && unreachable.includes(pageId) && <div className="px-6 pt-5"><UnreachableBanner doc={draft} pageId={pageId} apply={apply} onSettings={() => setManagePage(pageId)} /></div>}
            <PageView key={mode} appNames={appNames} siteNames={siteNames} mode={mode} runner={activeRunner} state={activeState}
              {...(mode === "edit" ? { wrap, textEditor, onAsk: askComponent } : {})}
              {...(props.openSite ? { openSite: props.openSite } : {})}
              {...(props.openIntegrations ? { openIntegrations: props.openIntegrations } : {})}
              empty={mode === "edit" ? <EmptyCanvas over={!!drop} onInsert={(item) => insert(item)} /> : undefined} />
            {drop && mode === "edit" && (page?.components.length ?? 0) > 0 && <div aria-hidden className="pointer-events-none absolute right-5 left-5 h-0.5 rounded-full bg-info shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-info)_18%,transparent)]" style={{ top: drop.y }} />}
          </div>}
      </main>
      {mode === "edit" && <div data-studio-dock className="flex min-h-0 flex-1 flex-col gap-1.5">
        {narrow && <div role="toolbar" aria-label="Draft tools" className="flex items-center gap-1">
          <ChatToggle chat={chat} open={!palette} onClick={() => setPalette(false)} />
          <button type="button" aria-pressed={palette} className={cx("btn h-7 px-2 text-xs", !palette && "btn-ghost")} onClick={() => setPalette(true)}><Plus size={12} />Insert</button>
        </div>}
        <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-1 gap-2.5 @max-[600px]/studio:grid-cols-1">
          {(!narrow || !palette) && <Builder key={pageId} pageId={pageId} doc={draft} ask={ask} target={builder}
            publishMessage={publishHelp} onOpen={openBuilder} onSent={(sent) => {
              setBuilder((current) => current && anchorKey(current) !== anchorKey(sent) ? current : undefined);
              setSelected(undefined);
            }} />}
          {(!narrow || palette) && <InsertPalette doc={draft} pageId={pageId} selected={selected}
            sources={sources} onSelect={askComponent} onInsert={(item) => insert(item)} />}
        </div>
      </div>}

    </div>

    {publishResult && !publishResult.ok && <PublishError result={publishResult} onAsk={askAboutIssue} onRetry={() => void publish()} onClose={() => setPublishResult(undefined)} />}
    {customAt !== undefined && <NameDefinition onClose={() => setCustomAt(undefined)} onCreate={(name) => { setCustomAt(undefined); insert({ type: "custom" }, customAt, name); }} />}
    {managePage && draft.pages[managePage] && <ManagePage doc={draft} pageId={managePage} apply={apply} onClose={() => setManagePage(undefined)} />}
    {dialog === "history" && <HistoryDialog api={api} controller={controller} state={state} onClose={() => setDialog(undefined)} />}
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

function EmptyCanvas({ over, onInsert }: { over: boolean; onInsert(item: InsertItem): void }) {
  return <div className={cx("flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-xl border-[1.5px] border-dashed px-5 py-8 text-center transition-colors",
    over ? "border-info bg-info-soft" : "border-line-2")}>
    <div><p className="text-sm font-medium text-fg">Drop a component here</p><p className="mt-0.5 text-xs text-fg-2">Pick a starting point or describe the page in Chat.</p></div>
    <div className="flex flex-wrap justify-center gap-1.5">{(["table", "text", "filters", "barChart", "map"] as const).map((type) => <PaletteButton key={type} item={{ type }} compact onInsert={onInsert} />)}</div>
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

function PagePicker({ doc, current, mode, unreachable, onGo, onNewPage, onSettings, apply }: {
  doc: AppDoc; current: PageId; mode: ViewMode; unreachable: readonly PageId[];
  onGo(pageId: PageId): void; onNewPage(name: string): void; onSettings(pageId: PageId): void;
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
            <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => { close(); onSettings(id); }}>Manage page</button>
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
        <MenuItem icon={<Pencil size={14} />} title="Manage page" detail="Rename, Back, Home or delete" onClick={() => { close(); onSettings(current); }} />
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
      <p className="mt-1 text-sm text-fg-3">{PUBLISH_DESCRIPTION} Live uses real data with your own access.</p></div>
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

type Apply = DraftController["apply"];

function ComponentMenu({ doc, id, pageId, component, onMove, onText, onSelect, apply }: {
  doc: AppDoc; id: ComponentId; pageId: PageId; component: StudioComponent; apply: Apply;
  onMove(id: ComponentId, index: number): void; onText(): void; onSelect(next?: ComponentId): void;
}) {
  const page = doc.pages[pageId];
  const index = page?.components.indexOf(id) ?? -1;
  const label = componentTitle(doc, id);
  const reason = duplicateReason(doc, pageId, component);
  const title = component.type === "table" ? component.title ?? "" : "label" in component ? component.label : undefined;
  return <MenuButton label={`${label} actions`} align="right" width={205}
    buttonClassName="grid h-[22px] w-7 place-items-center rounded-full bg-raised text-fg-2 shadow-[0_0_0_1px_var(--c-line-2)] hover:text-fg" button={<Ellipsis size={14} />}>
    {(close) => <>
      {title !== undefined && <form className="p-1" onSubmit={(e) => {
        e.preventDefault();
        const text = String(new FormData(e.currentTarget).get("title")).trim();
        if (text !== title && (text || component.type === "table")) {
          const next = component.type === "table" ? { ...component, title: text } : { ...component, label: text };
          apply([{ op: "updateComponent", componentId: id, component: next }], "Edit title");
        }
        close();
      }}>
        <label className="label">Title
          <span className="flex items-center gap-1">
            <input className="field h-7 text-xs" name="title" maxLength={component.type === "table" ? 120 : 80} defaultValue={title} required={component.type !== "table"} />
            <button className="icon-btn" aria-label="Save title" type="submit"><Check size={14} /></button>
          </span>
        </label>
      </form>}
      {component.type === "text" && <MenuItem icon={<Pencil size={13} />} title="Edit text" onClick={() => { close(); onText(); }} />}
      <MenuItem icon={<ArrowUp size={13} />} title="Move up" disabled={index <= 0} onClick={() => { close(); onMove(id, index - 1); }} />
      <MenuItem icon={<ArrowDown size={13} />} title="Move down" disabled={index >= (page?.components.length ?? 0) - 1} onClick={() => { close(); onMove(id, index + 1); }} />
      <MenuItem icon={<Copy size={13} />} title="Duplicate" disabled={!!reason} detail={reason} onClick={() => {
        close();
        const copy = duplicateOps(doc, pageId, component, index + 1);
        if (copy && apply(copy.ops, `Duplicate ${label}`)) onSelect(copy.componentId);
      }} />
      <MenuItem icon={<Trash2 size={13} />} title="Delete" tone="bad" onClick={() => {
        close();
        if (apply([{ op: "removeComponent", componentId: id }], `Delete ${label}`)) onSelect();
      }} />
    </>}
  </MenuButton>;
}

function ManagePage({ doc, pageId, apply, onClose }: { doc: AppDoc; pageId: PageId; apply: Apply; onClose(): void }) {
  const page = doc.pages[pageId]!;
  const home = pageId === doc.homePageId;
  const [name, setName] = useState(page.name);
  const [deleting, setDeleting] = useState(false);
  const [back, setBack] = useState(page.returnTo ?? "");
  const [makeHome, setMakeHome] = useState(home);
  return <Modal title="Manage page" width={420} onClose={onClose}>
    {deleting ? <>
      <p className="mb-4 text-sm text-fg-2">Delete “{page.name}” and its components? Links to this page will also be removed.</p>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={() => setDeleting(false)}>Cancel</button>
        <button type="button" className="btn btn-danger" onClick={() => { if (apply([{ op: "removePage", pageId }], `Delete ${page.name}`)) onClose(); }}>Delete page</button>
      </div>
    </> : <form className="flex flex-col gap-3" onSubmit={(e) => {
      e.preventDefault();
      const ops: Parameters<Apply>[0] = [];
      if (name.trim() !== page.name) ops.push({ op: "updatePage", pageId, name: name.trim() });
      if (!home && makeHome) ops.push({ op: "setHome", pageId });
      if (!home && !makeHome && (page.returnTo ?? "") !== back) ops.push({ op: "updatePage", pageId, returnTo: (back || null) as PageId | null });
      if (apply(ops, `Update ${page.name}`)) onClose();
    }}>
      <label className="label">Page name<input autoFocus className="field" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
      {!home && <>
        {!makeHome && <label className="label">Back to
          <select className="field" value={back} onChange={(e) => setBack(e.target.value)}>
            <option value="">No Back control</option>
            {orderedPages(doc).filter((id) => id !== pageId && !requiredParams(doc, id).length).map((id) => <option key={id} value={id}>{doc.pages[id]?.name}</option>)}
          </select>
        </label>}
        {requiredParams(doc, pageId).length === 0 ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={makeHome} onChange={(e) => setMakeHome(e.target.checked)} />Make Home</label>
          : <p className="text-xs text-fg-2">A page with required inputs can’t be Home.</p>}
      </>}
      <div className="flex flex-wrap gap-1.5">
        {!home && <button type="button" className="btn btn-danger" onClick={() => setDeleting(true)}>Delete page</button>}
        <button type="submit" className="btn btn-primary" disabled={!name.trim()}>Save</button>
      </div>
    </form>}
  </Modal>;
}
