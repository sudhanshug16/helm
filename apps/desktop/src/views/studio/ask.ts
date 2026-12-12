import { useEffect, useMemo, useSyncExternalStore } from "react";
import { type AppDoc, type AppId, type ComponentId, type PageId, studioAskPage, studioAttachedIds, type StudioAskTurn, type StudioSuggestAnchor, StudioSuggestAnchorSchema } from "@helm/protocol";
import type { StudioApi } from "./api";
import type { DraftController } from "./draft";

export type Anchor = StudioSuggestAnchor;
export const anchorKey = (anchor: Anchor) => anchor.kind === "app" ? "app" : anchor.kind === "component" ? studioAttachedIds(anchor).join(",") : anchor.pageId;
export function attachmentTarget(pageId: PageId, ids: ComponentId[]): Anchor {
  const [componentId, ...additionalComponentIds] = [...new Set(ids)];
  if (!componentId) return { kind: "page", pageId };
  return { kind: "component", componentId, ...(additionalComponentIds.length ? { additionalComponentIds } : {}) };
}
export const working = (turn?: StudioAskTurn) => turn?.status === "queued" || turn?.status === "running";

type Message = { anchor: Anchor; prompt: string; pageId?: PageId };
type AskState = {
  turns: StudioAskTurn[];
  // A Publish error can open Ask while the author is partway through another request.
  drafts: Record<string, Message & { publish?: string }>;
  sending?: Message;
  failed?: Message & { error: string };
  syncError?: string;
};

/** Older turns and local drafts may predate the page id. Keep old App messages readable on Home. */
export function pageChat(doc: AppDoc, pageId: PageId, ask: AskState) {
  const here = (m: Message) => (m.pageId ?? studioAskPage(doc, m.anchor) ?? doc.homePageId) === pageId;
  const turns = ask.turns.filter(here);
  const drafts = Object.values(ask.drafts).filter(here);
  return {
    turns, drafts,
    sending: ask.sending && here(ask.sending) ? ask.sending : undefined,
    failed: ask.failed && here(ask.failed) ? ask.failed : undefined,
  };
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const draftKey = (pod: string, id: AppId) => `helm.studio.ask.${pod}.${id}`;

// During the short handoff to helmd, a reopened editor should see the same pending submission.
// Once accepted, the pod owns the entire conversation. Only unsent text belongs in local storage.
const sending = new Map<string, AskStore>();

function readDrafts(key: string): AskState["drafts"] {
  const drafts: AskState["drafts"] = {};
  try {
    for (const item of JSON.parse(localStorage.getItem(key) ?? "[]")) {
      const a = StudioSuggestAnchorSchema.safeParse(item?.anchor);
      if (a.success && typeof item.prompt === "string") drafts[anchorKey(a.data)] = {
        anchor: a.data, prompt: item.prompt, ...(typeof item.publish === "string" ? { publish: item.publish } : {}),
        ...(typeof item.pageId === "string" ? { pageId: item.pageId as PageId } : {}),
      };
    }
  } catch { /* Unavailable storage or a damaged cache. */ }
  return drafts;
}

export function clearAskDrafts(pod: string, appId: AppId) {
  try { localStorage.removeItem(draftKey(pod, appId)); } catch { /* Storage disabled. */ }
}

export class AskStore {
  private state: AskState;
  private readonly listeners = new Set<() => void>();
  private request = 0;

  static open(pod: string, id: AppId, initial?: StudioAskTurn[]) {
    const key = draftKey(pod, id);
    return sending.get(key) ?? new AskStore(key, initial);
  }

  private constructor(private readonly key: string, turns: StudioAskTurn[] = []) {
    this.state = { turns, drafts: readDrafts(key) };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;

  private patch(patch: Partial<AskState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  write(anchor: Anchor, text: string, slot: "prompt" | "publish" = "prompt", pageId?: PageId) {
    const drafts = { ...this.state.drafts };
    const key = anchorKey(anchor);
    const next = { ...(drafts[key] ?? { anchor, prompt: "" }), [slot]: text, ...(pageId ? { pageId } : {}) };
    if (next.prompt || next.publish) drafts[key] = next;
    else delete drafts[key];
    this.saveDrafts(drafts);
  }

  /** Picking another target changes the attachment on the unsent message.
   * Preserve separate unsent messages saved by older versions, and in-flight sends. */
  retarget(from: Anchor, to: Anchor, pageId: PageId) {
    const drafts = { ...this.state.drafts };
    const source = drafts[anchorKey(from)];
    if (!source?.prompt || drafts[anchorKey(to)]?.prompt) return;
    if (this.state.sending && anchorKey(this.state.sending.anchor) === anchorKey(from) && this.state.sending.prompt === source.prompt.trim()) return;
    drafts[anchorKey(to)] = { ...drafts[anchorKey(to)], anchor: to, prompt: source.prompt, pageId };
    if (source.publish) drafts[anchorKey(from)] = { ...source, prompt: "" };
    else delete drafts[anchorKey(from)];
    this.saveDrafts(drafts);
  }

  private saveDrafts(drafts: AskState["drafts"]) {
    try {
      if (Object.keys(drafts).length) localStorage.setItem(this.key, JSON.stringify(Object.values(drafts)));
      else localStorage.removeItem(this.key);
    } catch { /* The current editor still retains unsent text. */ }
    this.patch({ drafts });
  }

  async send(api: StudioApi, controller: DraftController, anchor: Anchor, text: string, retry = false, slot: "prompt" | "publish" = "prompt") {
    const prompt = text.trim();
    if (!prompt || this.state.sending) return;
    sending.set(this.key, this);
    this.patch({ sending: { anchor, prompt }, failed: undefined });
    try {
      await controller.settled();
      const { confirmed, offline, pending } = controller.getSnapshot();
      if (offline || pending) throw new Error("Save the draft before sending this request.");
      const { turn } = await api.ask({ appId: confirmed.id, baseRevision: confirmed.revision, anchor, prompt });
      // A slow pre-send poll must never remove a turn the pod just accepted.
      ++this.request;
      if (!retry && this.state.drafts[anchorKey(anchor)]?.[slot] === text) this.write(anchor, "", slot);
      const turns = this.state.turns.some((t) => t.id === turn.id) ? this.state.turns : [...this.state.turns, turn];
      this.patch({ turns });
      return true;
    } catch (error) {
      this.patch({ failed: { anchor, prompt, error: errorText(error) } });
    } finally {
      sending.delete(this.key);
      this.patch({ sending: undefined });
    }
  }

  async refresh(api: StudioApi, controller: DraftController, signal?: AbortSignal) {
    const seq = ++this.request;
    try {
      const { items, revision } = await api.chat(controller.appId, signal);
      if (signal?.aborted || seq !== this.request) return;
      this.patch({ turns: items });
      await controller.syncAsk(revision, items);
      if (seq === this.request) this.patch({ syncError: undefined });
    } catch (error) {
      if (!signal?.aborted && seq === this.request) this.patch({ syncError: errorText(error) });
    }
  }
}

export function useAsk(pod: string, api: StudioApi, controller: DraftController, editing: boolean, initial?: StudioAskTurn[]) {
  const store = useMemo(() => AskStore.open(pod, controller.appId, initial), [pod, controller]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const busy = !!state.sending || state.turns.some(working);
  // Poll while a job runs, even with the composer closed. Also refresh on re-entry and focus
  // so a turn completed during navigation appears immediately. Only reads design documents.
  useEffect(() => {
    if (!editing && !busy) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      clearTimeout(timer);
      await store.refresh(api, controller, abort.signal);
      polling = false;
      if (!abort.signal.aborted) timer = setTimeout(poll, busy ? 900 : 15_000);
    };
    void poll();
    window.addEventListener("focus", poll);
    return () => {
      abort.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", poll);
    };
  }, [api, store, controller, busy, editing]);
  return {
    ...state, busy,
    write: (anchor: Anchor, text: string, slot?: "prompt" | "publish") =>
      store.write(anchor, text, slot, studioAskPage(controller.getSnapshot().draft, anchor)),
    retarget: (from: Anchor, to: Anchor, pageId: PageId) => store.retarget(from, to, pageId),
    send: (anchor: Anchor, text: string, retry?: boolean, slot?: "prompt" | "publish") => store.send(api, controller, anchor, text, retry, slot),
    refresh: () => store.refresh(api, controller),
  };
}

export type Ask = ReturnType<typeof useAsk>;
