import {
  type AppDoc,
  type AppId,
  buildBatchActionCall,
  type ComponentId,
  isRowSelectable,
  type PageId,
  type QueryId,
  resolveLink,
  type StudioConnectionMetadata,
  type StudioInputValue,
  type StudioLink,
  type StudioPageState,
  type StudioRow,
  type StudioScalar,
  type StudioToolCall,
  rowIdOf,
} from "@helm/protocol";
import type { StudioApi } from "./api";
import { effectiveSort, type PageRun, rowKey, samplePageRun } from "./model";

/**
 * Runs pages of an App for the canvas. One runner per mode:
 *
 * - `sample` (Edit and Preview) computes rows locally from the draft with `samplePageRun`. It never
 *   calls the daemon for records and never runs an action: confirming shows the resolved call as a
 *   dry run. Cross-App links read the other App's draft through `studio.get` (documents only).
 * - `live` runs the published copy with `studio.live.page` (server-driven filters, sort and one-based
 *   paging with `hasMore`) and `studio.live.action` (one confirmed call with the selected ids).
 *
 * Navigation is a stack. Following a link pushes the target with its params; the source entry keeps
 * its filters, page, sort, selection, scroll and the row it came from, so Back restores all of it.
 */

export type RunnerMode = "sample" | "live";

export type NavEntry = {
  appId: AppId;
  pageId: PageId;
  params: Record<string, StudioScalar>;
  state: StudioPageState;
  /** Selected row ids per table component. */
  selection: Partial<Record<ComponentId, (string | number)[]>>;
  /** Row the viewer left from (re-highlighted on Back). */
  focusRow?: string;
  scrollTop?: number;
  run?: PageRun;
};

export type ConfirmState = { componentId: ComponentId; revision: number; ids: (string | number)[]; call?: StudioToolCall; dryRun: boolean };

export type RunnerState = {
  mode: RunnerMode;
  stack: NavEntry[];
  loading: boolean;
  error?: string;
  /** Inline notice, e.g. after an action or when a link cannot open. */
  notice?: { tone: "ok" | "warn" | "bad" | "info"; text: string; componentId?: ComponentId };
  confirm?: ConfirmState;
  acting: boolean;
  actionError?: { componentId: ComponentId; message: string };
};

export type RunnerDeps = {
  api: StudioApi;
  mode: RunnerMode;
  /** The document a page runs on: the draft (sample) or the published copy (live). Null when it has none. */
  docFor(appId: AppId): AppDoc | null | undefined;
  /** Load another App's document for a cross-App link (sample: draft, live: published). */
  loadDoc?(appId: AppId): Promise<AppDoc | null>;
  metadata?(): readonly StudioConnectionMetadata[];
  now?(): number;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class PageRunner {
  private state: RunnerState;
  private readonly listeners = new Set<() => void>();
  private loadSeq = 0;
  private debounce?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly deps: RunnerDeps, root: { appId: AppId; pageId: PageId; params?: Record<string, StudioScalar> }) {
    this.state = { mode: deps.mode, stack: [this.entry(root.appId, root.pageId, root.params ?? {})], loading: false, acting: false };
    if (deps.mode === "sample") this.state = { ...this.state, stack: [this.sampleRun(this.top(this.state))] };
  }

  getSnapshot = (): RunnerState => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose() {
    this.disposed = true;
    clearTimeout(this.debounce);
    this.listeners.clear();
  }

  get current(): NavEntry {
    return this.top(this.state);
  }

  get currentDocument(): AppDoc | null | undefined {
    return this.deps.docFor(this.current.appId);
  }

  private top(state: RunnerState): NavEntry {
    return state.stack[state.stack.length - 1] as NavEntry;
  }

  private entry(appId: AppId, pageId: PageId, params: Record<string, StudioScalar>): NavEntry {
    return { appId, pageId, params, state: {}, selection: {} };
  }

  private set(patch: Partial<RunnerState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private replaceTop(next: NavEntry, patch: Partial<RunnerState> = {}) {
    this.set({ ...patch, stack: [...this.state.stack.slice(0, -1), next] });
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private sampleRun(entry: NavEntry): NavEntry {
    const doc = this.deps.docFor(entry.appId);
    if (!doc) return { ...entry, run: { revision: 0, now: this.now(), params: {}, results: {}, actions: {}, pageError: "This App is not available." } };
    const run = samplePageRun(doc, entry.pageId, { params: entry.params, state: entry.state, now: this.now(), metadata: this.deps.metadata?.() ?? [] });
    return { ...entry, run, selection: pruneSelection(doc, entry, run) };
  }

  /** A cached layout must never label rows or confirmations from another published version. */
  private rejectRevision(appId: AppId) {
    this.set({
      stack: this.state.stack.map((entry) => entry.appId === appId ? { ...entry, run: undefined, selection: {} } : entry),
      loading: false, confirm: undefined, actionError: undefined, notice: undefined,
      error: "This App was republished. Reopen it from Apps to see the latest version.",
    });
  }

  /** (Re)load the current page. Live keeps the previous rows on screen while the next ones load. */
  async load(): Promise<void> {
    if (this.disposed) return;
    clearTimeout(this.debounce);
    const seq = ++this.loadSeq;
    const entry = this.current;
    if (this.state.mode === "sample") {
      this.replaceTop(this.sampleRun(entry), { loading: false, error: undefined });
      return;
    }
    const revision = this.deps.docFor(entry.appId)?.revision;
    this.set({ loading: true, error: undefined, confirm: undefined });
    try {
      const result = await this.deps.api.livePage({ appId: entry.appId, pageId: entry.pageId, params: entry.params, state: entry.state });
      if (seq !== this.loadSeq || this.disposed) return;
      const doc = this.deps.docFor(entry.appId);
      if (!doc || result.revision !== revision || result.revision !== doc.revision) return this.rejectRevision(entry.appId);
      if (result.appId !== entry.appId || result.pageId !== entry.pageId) throw new Error("The server returned a different page.");
      const run: PageRun = { revision, now: new Date(result.now).getTime(), params: result.params, results: result.results, actions: result.actions };
      const current = this.current;
      this.replaceTop({ ...current, run, selection: pruneSelection(doc, current, run) }, { loading: false });
    } catch (error) {
      if (seq !== this.loadSeq || this.disposed) return;
      this.set({ loading: false, error: errorText(error) });
    }
  }

  /** Re-run the current page in sample mode after the draft changed. */
  refreshSample() {
    if (this.state.mode === "sample") this.replaceTop(this.sampleRun(this.current));
  }

  /** Jump to a page directly (Edit's page picker). Clears the stack. */
  open(appId: AppId, pageId: PageId, params: Record<string, StudioScalar> = {}) {
    const entry = this.entry(appId, pageId, params);
    this.set({ stack: [entry], confirm: undefined, actionError: undefined, notice: undefined });
    void this.load();
  }

  private updateState(mutate: (state: StudioPageState) => StudioPageState, debounceMs = 0) {
    const entry = this.current;
    this.replaceTop({ ...entry, state: mutate(entry.state) }, { confirm: undefined });
    clearTimeout(this.debounce);
    if (this.state.mode === "sample") {
      void this.load();
      return;
    }
    if (debounceMs > 0) {
      // The old response is obsolete as soon as the filter changes, even before the next RPC starts.
      this.loadSeq++;
      this.set({ loading: true });
      this.debounce = setTimeout(() => void this.load(), debounceMs);
    } else void this.load();
  }

  /**
   * A filter field or standalone control changed (`key` is `value`, or `start`/`end` for a date range).
   * Text inputs debounce in Live; every list goes back to page 1. Empty values (undefined, "", [])
   * remove the key so the query omits that filter.
   */
  setInput(componentId: ComponentId, key: string, value: StudioInputValue | undefined, opts: { debounce?: boolean } = {}) {
    this.updateState((state) => {
      const inputs = { ...(state.inputs ?? {}) };
      const values = { ...(inputs[componentId] ?? {}) };
      if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) delete values[key];
      else values[key] = Array.isArray(value) ? [...value] : value;
      if (Object.keys(values).length) inputs[componentId] = values;
      else delete inputs[componentId];
      return { ...state, inputs, pages: {} };
    }, opts.debounce ? 350 : 0);
  }

  clearInputs(componentId: ComponentId) {
    this.updateState((state) => {
      const inputs = { ...(state.inputs ?? {}) };
      delete inputs[componentId];
      return { ...state, inputs, pages: {} };
    });
  }

  /** Reset every filter and control on the current page (a Reset button or "Clear filters"). */
  resetInputs() {
    if (!Object.keys(this.current.state.inputs ?? {}).length) return;
    this.updateState((state) => ({ ...state, inputs: {}, pages: {} }));
  }

  /** Re-run the current page's queries with its current inputs, page and sort (a Refresh button). */
  refresh(): Promise<void> {
    if (this.state.acting) return Promise.resolve();
    return this.load();
  }

  setPage(queryId: QueryId, page: number) {
    this.updateState((state) => ({ ...state, pages: { ...(state.pages ?? {}), [queryId]: Math.max(1, Math.floor(page)) } }));
  }

  /** Reverse the displayed default column. Other columns cycle ascending, descending, default. */
  toggleSort(queryId: QueryId, field: string) {
    const doc = this.currentDocument;
    const query = doc?.queries[queryId];
    if (!doc || query?.kind !== "list") return;
    this.updateState((state) => {
      const sorts = { ...(state.sorts ?? {}) };
      const current = effectiveSort(doc, queryId, state) ?? query.sort;
      const isDefault = query.sort?.field === field;
      if (current?.field !== field) sorts[queryId] = { field, dir: "asc" };
      else if (isDefault && current.dir !== query.sort?.dir) delete sorts[queryId];
      else if (current.dir === "asc") sorts[queryId] = { field, dir: "desc" };
      else if (isDefault) sorts[queryId] = { field, dir: "asc" };
      else delete sorts[queryId];
      return { ...state, sorts, pages: { ...(state.pages ?? {}), [queryId]: 1 } };
    });
  }

  rememberScroll(scrollTop: number) {
    const entry = this.current;
    if (entry.scrollTop !== scrollTop) this.state = { ...this.state, stack: [...this.state.stack.slice(0, -1), { ...entry, scrollTop }] };
  }

  /**
   * Follow a link from a row, record or link component. Page and App links push a new entry; Sites open
   * through `openSite`; `mailto:`/`tel:` are left to the anchor (Live only).
   */
  async follow(link: StudioLink, ctx: { row?: StudioRow; value?: unknown; fromRow?: string; openSite?(siteId: string): boolean } = {}): Promise<boolean> {
    const entry = this.current;
    const doc = this.deps.docFor(entry.appId);
    if (!doc) return false;
    const resolved = resolveLink(doc, link, { params: entry.run?.params ?? {}, ...(ctx.row ? { row: ctx.row } : {}), value: ctx.value });
    if (resolved.kind === "disabled") {
      this.set({ notice: { tone: "warn", text: resolved.reason } });
      return false;
    }
    if (resolved.kind === "url") return false;
    if (resolved.kind === "site") {
      const opened = ctx.openSite?.(resolved.siteId) ?? false;
      if (!opened) this.set({ notice: { tone: "warn", text: "That Site is not installed." } });
      return opened;
    }
    if (resolved.kind !== "page" || !resolved.appId) {
      this.set({ loading: false, notice: { tone: "warn", text: "This link target isn’t available yet." } });
      return false;
    }
    let target = this.deps.docFor(resolved.appId);
    if (target === undefined && this.deps.loadDoc) {
      clearTimeout(this.debounce);
      const seq = ++this.loadSeq;
      this.set({ loading: true, confirm: undefined });
      try {
        target = await this.deps.loadDoc(resolved.appId);
      } catch (error) {
        if (this.disposed || seq !== this.loadSeq) return false;
        this.set({ loading: false, notice: { tone: "bad", text: errorText(error) } });
        return false;
      }
      if (this.disposed || seq !== this.loadSeq) return false;
    }
    if (!target) {
      this.set({ loading: false, notice: { tone: "warn", text: this.state.mode === "live" ? "That App isn’t published yet." : "That App isn’t installed." } });
      return false;
    }
    const pageId = resolved.pageId ?? target.homePageId;
    if (!target.pages[pageId]) {
      this.set({ loading: false, notice: { tone: "warn", text: "That page was removed." } });
      return false;
    }
    const source = { ...entry, ...(ctx.fromRow ? { focusRow: ctx.fromRow } : {}) };
    const next = this.entry(resolved.appId, pageId, resolved.params);
    this.set({ stack: [...this.state.stack.slice(0, -1), source, next], confirm: undefined, actionError: undefined, notice: undefined });
    await this.load();
    return true;
  }

  /** Back to the page this one was opened from, with its filters, page, selection and row. */
  back(): boolean {
    if (this.state.stack.length < 2) return false;
    clearTimeout(this.debounce);
    this.set({ stack: this.state.stack.slice(0, -1), confirm: undefined, actionError: undefined, notice: undefined });
    void this.load();
    return true;
  }

  /** Go to a page's declared Back target when there is no history (e.g. opened from the page picker). */
  backTo(pageId: PageId) {
    const entry = this.current;
    this.set({ stack: [this.entry(entry.appId, pageId, {})], confirm: undefined, notice: undefined });
    void this.load();
  }

  // --- selection -----------------------------------------------------------------

  private eligibleIds(componentId: ComponentId): (string | number)[] {
    const entry = this.current;
    const doc = this.deps.docFor(entry.appId);
    const table = doc?.components[componentId];
    if (!doc || table?.type !== "table" || !table.query) return [];
    const result = entry.run?.results[table.query];
    if (result?.status !== "ok") return [];
    return result.rows.filter((row) => isRowSelectable(table, row)).map((row) => rowIdOf(table, row)).filter((id): id is string | number => id !== undefined);
  }

  toggleRow(componentId: ComponentId, id: string | number) {
    if (this.state.acting || this.state.loading) return;
    if (!this.eligibleIds(componentId).some((e) => rowKey(e) === rowKey(id))) return;
    const entry = this.current;
    const current = entry.selection[componentId] ?? [];
    const has = current.some((e) => rowKey(e) === rowKey(id));
    const next = has ? current.filter((e) => rowKey(e) !== rowKey(id)) : [...current, id];
    this.replaceTop({ ...entry, selection: { ...entry.selection, [componentId]: next } }, { confirm: undefined, actionError: undefined });
  }

  /** Select every eligible row on this page, or clear when all are already selected. */
  toggleAll(componentId: ComponentId) {
    if (this.state.acting || this.state.loading) return;
    const eligible = this.eligibleIds(componentId);
    const entry = this.current;
    const current = entry.selection[componentId] ?? [];
    const all = eligible.length > 0 && eligible.every((id) => current.some((e) => rowKey(e) === rowKey(id)));
    this.replaceTop({ ...entry, selection: { ...entry.selection, [componentId]: all ? [] : eligible } }, { confirm: undefined, actionError: undefined });
  }

  // --- batch action ----------------------------------------------------------------

  /** Open the confirmation for a table's batch action with the current selection. */
  requestAction(componentId: ComponentId) {
    if (this.disposed || this.state.acting || this.state.loading || this.state.error) return;
    const entry = this.current;
    const doc = this.deps.docFor(entry.appId);
    const ids = entry.selection[componentId] ?? [];
    if (!doc || !entry.run || ids.length === 0) return;
    if (this.state.mode === "live" && doc.revision !== entry.run.revision) return this.rejectRevision(entry.appId);
    const availability = entry.run.actions[componentId];
    if (!availability?.available || ids.length > availability.maxSelected) return;
    const eligible = this.eligibleIds(componentId);
    if (!ids.every((id) => eligible.includes(id))) return;
    const plan = buildBatchActionCall(doc, componentId, { params: entry.run.params, selectedIds: ids });
    if (!plan.ok) {
      this.set({ actionError: { componentId, message: plan.message } });
      return;
    }
    this.set({ confirm: { componentId, revision: doc.revision, ids: [...ids], call: plan.call, dryRun: this.state.mode === "sample" }, actionError: undefined });
  }

  cancelAction() {
    if (this.state.acting) return;
    this.set({ confirm: undefined });
  }

  /**
   * Confirmed. Live sends exactly one `studio.live.action` with the selected ids; success clears the
   * selection and reloads the page, an error keeps the roster and selection as they were. Sample mode
   * sends nothing.
   */
  async confirmAction(): Promise<void> {
    const confirm = this.state.confirm;
    if (!confirm || this.disposed || this.state.acting || this.state.loading || this.state.error) return;
    const entry = this.current;
    if (confirm.dryRun) {
      this.replaceTop({ ...entry, selection: { ...entry.selection, [confirm.componentId]: [] } }, {
        confirm: undefined,
        notice: { tone: "info", text: "Simulation only. Nothing was sent or saved.", componentId: confirm.componentId },
      });
      return;
    }
    if (entry.run?.revision !== confirm.revision || this.deps.docFor(entry.appId)?.revision !== confirm.revision) {
      return this.rejectRevision(entry.appId);
    }
    const selected = entry.selection[confirm.componentId];
    if (selected?.length !== confirm.ids.length || selected.some((id, i) => id !== confirm.ids[i])) return this.cancelAction();
    this.set({ acting: true, actionError: undefined });
    try {
      const result = await this.deps.api.liveAction({
        appId: entry.appId,
        pageId: entry.pageId,
        componentId: confirm.componentId,
        revision: confirm.revision,
        params: entry.run.params,
        selectedIds: confirm.ids,
        confirmed: true,
      });
      // Navigation can finish before the write. Its result belongs only to the original confirmation.
      if (this.state.confirm !== confirm) return this.set({ acting: false });
      if (result.ok) {
        const latest = this.current;
        this.replaceTop({ ...latest, selection: { ...latest.selection, [confirm.componentId]: [] } }, {
          acting: false,
          confirm: undefined,
          notice: { tone: "ok", text: result.message ?? `Done: ${result.count} updated.`, componentId: confirm.componentId },
        });
        await this.load();
        return;
      }
      if (result.reason === "stale_revision") {
        this.set({ acting: false });
        return this.rejectRevision(entry.appId);
      }
      this.set({ acting: false, confirm: undefined, actionError: { componentId: confirm.componentId, message: result.message } });
    } catch (error) {
      if (this.state.confirm !== confirm) return this.set({ acting: false });
      this.set({ acting: false, confirm: undefined, actionError: { componentId: confirm.componentId, message: errorText(error) } });
    }
  }

  dismissNotice() {
    this.set({ notice: undefined });
  }
}

/** Keep only selected ids that are still on the page and still eligible. */
function pruneSelection(doc: AppDoc, entry: NavEntry, run: PageRun): NavEntry["selection"] {
  const out: NavEntry["selection"] = {};
  for (const [componentId, ids] of Object.entries(entry.selection) as [ComponentId, (string | number)[]][]) {
    const table = doc.components[componentId];
    if (table?.type !== "table" || !table.query) continue;
    const result = run.results[table.query];
    if (result?.status !== "ok") {
      out[componentId] = ids;
      continue;
    }
    const eligible = new Set(result.rows.filter((row) => isRowSelectable(table, row)).map((row) => rowIdOf(table, row)).filter((id) => id !== undefined).map((id) => rowKey(id as string | number)));
    out[componentId] = ids.filter((id) => eligible.has(rowKey(id)));
  }
  return out;
}
