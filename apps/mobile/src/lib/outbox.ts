import { newId, type Attachment, type MessageDelivery, type MessageId, type PodId, type RunOn, type ThreadId } from "@helm/protocol";
import type { ChatStore } from "./chat-store";
import { localTimezone, PodRpcError, type PodClient } from "./pod-client";

/** A file on the phone that goes with a message or to the Cloud folder. */
export interface LocalFile {
  uri: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface OutboxFile extends LocalFile {
  /** Set once a pod has it. Another pod may not, so it is uploaded there again. */
  uploaded?: { podUrl: string; attachment: Attachment };
}

/** A chat message on its way to a pod. It stays on disk until a pod has it, or the owner discards it. */
export interface OutboxEntry {
  /** The message's id on every attempt, so a pod that already has it does not post it again. */
  id: MessageId;
  threadId: ThreadId;
  content: string;
  files: OutboxFile[];
  /** The owner chose with this message where the chat runs: only on that computer, or (`null`) wherever Helm picks. */
  pinnedPodId?: PodId | null;
  /** Computer choice with `only` on (waits for it) or off (tries it first); `null` clears to Auto. */
  runOn?: RunOn | null;
  /** How to deliver while a turn is active: `"steer"` (send now) or `"followup"` (wait until turn ends). */
  delivery?: MessageDelivery;
  createdAt: string;
  state: "waiting" | "sending" | "failed";
  /** Where the last attempt went, while it is unknown whether that pod got it. */
  triedPodUrl?: string;
  /** Why it still waits, or why it failed. */
  note?: string;
  /** Account/mesh key when written; entries only show and send to computers of the same mesh. */
  meshKey?: string;
}

type OutboxPod = Pick<PodClient, "getSnapshot" | "subscribe" | "rpc" | "sendMessage" | "emit" | "getPods"> & {
  meshKey?: (url?: string) => string;
};
export interface OutboxFiles {
  /** Copies a picked file to where the system does not clean it up. */
  keep(file: LocalFile): LocalFile;
  discard(file: LocalFile): void;
  upload(file: LocalFile): Promise<Attachment>;
}

/** Pause after an attempt that got no answer. */
const RETRY_MS = 5_000;
const reason = (error: unknown) => error instanceof Error ? error.message : "Could not send";

/**
 * Sends chat messages in order, and keeps them on disk while no pod can be reached. One message is never sent to two
 * pods: each would start a run for it. When it is unknown whether a pod got it, only that pod is asked again, unless
 * another one already has the message.
 */
const EMPTY_OUTBOX: readonly OutboxEntry[] = [];

export class ChatOutbox {
  /** All unsent messages on disk across meshes, kept isolated by `meshKey`. */
  private allEntries: readonly OutboxEntry[];
  /** Unsent messages visible for the active mesh only. */
  private entries: readonly OutboxEntry[] = EMPTY_OUTBOX;
  private activeMesh = "";
  private byThread = new Map<string, readonly OutboxEntry[]>();
  private listeners = new Set<() => void>();
  private threadListeners = new Map<string, Set<() => void>>();
  private flushing = false;
  private pausedUntil = 0;
  private off?: () => void;

  constructor(private readonly pod: OutboxPod, private readonly store: ChatStore, private readonly files: OutboxFiles) {
    if (pod.meshKey) {
      store.setScopeProvider(() => pod.meshKey!());
    }
    // The app was closed during an attempt.
    this.allEntries = store.outbox().map((entry) => entry.state === "sending" ? { ...entry, state: "waiting" } : entry);
    this.activeMesh = this.currentMeshKey();
    this.entries = this.filterForMesh(this.allEntries, this.activeMesh);
    this.rebuildByThread();
  }

  private currentMeshKey(): string {
    return this.pod.meshKey?.() ?? "";
  }

  private filterForMesh(list: readonly OutboxEntry[], mesh: string): readonly OutboxEntry[] {
    if (!mesh) return list;
    const filtered = list.filter((entry) => entry.meshKey === mesh);
    return filtered.length === list.length ? list : filtered;
  }

  /** Recomputes visible entries when the active mesh changes. */
  refreshMesh(): void {
    const nextMesh = this.currentMeshKey();
    if (nextMesh === this.activeMesh) return;
    this.activeMesh = nextMesh;
    this.entries = this.filterForMesh(this.allEntries, nextMesh);
    const changedThreads = this.rebuildByThread();
    this.listeners.forEach((listener) => listener());
    for (const threadId of changedThreads) {
      this.threadListeners.get(threadId)?.forEach((listener) => listener());
    }
  }

  getEntries = () => {
    this.refreshMesh();
    return this.entries;
  };
  /** Returns unsent entries belonging to one specific account/mesh (even when another mesh is active). */
  getEntriesForMesh = (meshKey: string): readonly OutboxEntry[] =>
    meshKey ? this.allEntries.filter((entry) => entry.meshKey === meshKey) : this.allEntries;
  getThreadEntries = (threadId: string | undefined): readonly OutboxEntry[] => {
    this.refreshMesh();
    return threadId ? (this.byThread.get(threadId) ?? EMPTY_OUTBOX) : EMPTY_OUTBOX;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  subscribeThread = (threadId: string | undefined, listener: () => void) => {
    if (!threadId) return () => undefined;
    let set = this.threadListeners.get(threadId);
    if (!set) {
      set = new Set();
      this.threadListeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.threadListeners.delete(threadId);
    };
  };

  private rebuildByThread(): Set<string> {
    const grouped = new Map<string, OutboxEntry[]>();
    for (const entry of this.entries) {
      let list = grouped.get(entry.threadId);
      if (!list) {
        list = [];
        grouped.set(entry.threadId, list);
      }
      list.push(entry);
    }
    const changed = new Set<string>();
    const allIds = new Set([...this.byThread.keys(), ...grouped.keys()]);
    for (const id of allIds) {
      const prev = this.byThread.get(id) ?? EMPTY_OUTBOX;
      const next = grouped.get(id) ?? EMPTY_OUTBOX;
      const same = prev.length === next.length && prev.every((item, i) => item === next[i]);
      if (!same) {
        if (next.length) this.byThread.set(id, next);
        else this.byThread.delete(id);
        changed.add(id);
      }
    }
    return changed;
  }

  start() {
    // Also runs after every health check, so a lost attempt is repeated within seconds.
    this.off ??= this.pod.subscribe(() => {
      this.refreshMesh();
      void this.flush();
    });
    this.refreshMesh();
    void this.flush();
  }

  stop() {
    this.off?.();
    this.off = undefined;
  }

  send(draft: { threadId: ThreadId; content: string; files?: readonly LocalFile[]; pinnedPodId?: PodId | null; runOn?: RunOn | null; delivery?: MessageDelivery }): OutboxEntry {
    const meshKey = this.currentMeshKey();
    const entry: OutboxEntry = {
      id: newId("message"), threadId: draft.threadId, content: draft.content, files: (draft.files ?? []).map((file) => this.files.keep(file)),
      ...(draft.pinnedPodId !== undefined && { pinnedPodId: draft.pinnedPodId }),
      ...(draft.runOn !== undefined && { runOn: draft.runOn }),
      ...(draft.delivery !== undefined && { delivery: draft.delivery }),
      ...(meshKey && { meshKey }),
      createdAt: new Date().toISOString(), state: "waiting",
    };
    this.store.putOutbox(entry);
    this.set([...this.allEntries, entry]);
    this.pausedUntil = 0;
    void this.flush();
    return entry;
  }

  /** Whether another pod than the connected one may have this message. Then `retry` sends it here too. */
  mayBeElsewhere({ triedPodUrl }: OutboxEntry): boolean {
    return triedPodUrl !== undefined && triedPodUrl !== this.pod.getSnapshot().url && this.pod.getPods().some((pod) => pod.url === triedPodUrl);
  }

  /**
   * Sends a failed or waiting message now. One that another pod may have goes to this pod as well, because the owner
   * decides that the other does not have it. That needs a pod to answer: offline there is nothing to decide yet.
   */
  retry(id: MessageId) {
    const entry = this.getEntries().find((candidate) => candidate.id === id);
    if (!entry || entry.state === "sending") return;
    const sendHere = this.pod.getSnapshot().state === "online" && this.mayBeElsewhere(entry);
    this.patch(id, { state: "waiting", note: undefined, ...(sendHere && { triedPodUrl: undefined }) });
    this.pausedUntil = 0;
    void this.flush();
  }

  discard(id: MessageId) {
    const entry = this.allEntries.find((candidate) => candidate.id === id);
    if (entry && entry.state !== "sending") this.remove(entry);
  }

  /** Migrates outbox entries stamped with `fromMesh` into `toMesh` once a pod discovers its shared mesh id. */
  migrateMesh(fromMesh: string, toMesh: string) {
    if (!fromMesh || !toMesh || fromMesh === toMesh) return;
    let changed = false;
    const next = this.allEntries.map((entry) => {
      if (entry.meshKey !== fromMesh) return entry;
      changed = true;
      const updated = { ...entry, meshKey: toMesh };
      this.store.putOutbox(updated);
      return updated;
    });
    if (changed) this.set(next);
  }

  /** Assigns `meshKey` once at start to pre-upgrade entries that have no mesh yet; after that, unscoped entries never send. */
  claimUnscoped(meshKey: string) {
    if (!meshKey) return;
    let changed = false;
    const next = this.allEntries.map((entry) => {
      if (entry.meshKey) return entry;
      changed = true;
      const updated = { ...entry, meshKey };
      this.store.putOutbox(updated);
      return updated;
    });
    if (changed) this.set(next);
  }

  /** Deletes unsent messages and copied attachment files (for `meshKey` when given, else every mesh) on sign-out / disconnect. */
  clear(meshKey?: string) {
    const matches = (entry: OutboxEntry) => meshKey === undefined || entry.meshKey === meshKey;
    const doomed = [...this.allEntries, ...this.store.outbox()].filter(matches);
    const seenFiles = new Set<string>();
    for (const entry of doomed) {
      for (const file of entry.files) {
        if (seenFiles.has(file.uri)) continue;
        seenFiles.add(file.uri);
        try { this.files.discard(file); } catch { /* Best-effort per file. */ }
      }
    }
    this.store.clearOutbox(meshKey);
    const remaining = meshKey === undefined ? EMPTY_OUTBOX : this.allEntries.filter((entry) => !matches(entry));
    if (remaining.length !== this.allEntries.length) this.set(remaining);
  }

  private set(allEntries: readonly OutboxEntry[]) {
    this.allEntries = allEntries;
    this.activeMesh = this.currentMeshKey();
    this.entries = this.filterForMesh(allEntries, this.activeMesh);
    const changedThreads = this.rebuildByThread();
    this.listeners.forEach((listener) => listener());
    for (const threadId of changedThreads) {
      this.threadListeners.get(threadId)?.forEach((listener) => listener());
    }
  }

  private patch(id: MessageId, patch: Partial<OutboxEntry>) {
    this.set(this.allEntries.map((entry) => {
      if (entry.id !== id) return entry;
      const next = { ...entry, ...patch };
      this.store.putOutbox(next);
      return next;
    }));
  }

  private remove(entry: OutboxEntry) {
    this.store.removeOutbox(entry.id);
    entry.files.forEach((file) => this.files.discard(file));
    this.set(this.allEntries.filter((candidate) => candidate.id !== entry.id));
  }

  async flush(): Promise<void> {
    this.refreshMesh();
    if (this.flushing || Date.now() < this.pausedUntil) return;
    this.flushing = true;
    try {
      /** Chats whose next message waits, so later ones must not overtake it. */
      const held = new Set<ThreadId>();
      const seen = new Set<MessageId>();
      while (this.pod.getSnapshot().state === "online" && Date.now() >= this.pausedUntil) {
        this.refreshMesh();
        const entry = this.entries.find((candidate) => candidate.state === "waiting" && !seen.has(candidate.id) && !held.has(candidate.threadId));
        if (!entry) return;
        seen.add(entry.id);
        if (!await this.attempt(entry)) held.add(entry.threadId);
      }
    } finally {
      this.flushing = false;
    }
  }

  /** False when the message still waits. */
  private async attempt(entry: OutboxEntry): Promise<boolean> {
    const { id, threadId, content, pinnedPodId, runOn } = entry;
    const activeMesh = this.currentMeshKey();
    if (activeMesh && entry.meshKey !== activeMesh) return false;
    const { url } = this.pod.getSnapshot();
    const triedElsewhere = this.mayBeElsewhere(entry);
    try {
      if (triedElsewhere) {
        const { message } = await this.pod.rpc("threads.message", { threadId, messageId: id });
        this.sent(entry, message);
        return true;
      }
      this.patch(id, { state: "sending", note: undefined });
      const attachments: Attachment[] = [];
      const moved = () => this.pod.getSnapshot().url !== url;
      for (const [index, file] of entry.files.entries()) {
        // Uploads go to the pod that is active when they start.
        if (moved()) break;
        const uploaded = file.uploaded?.podUrl === url ? file.uploaded : { podUrl: url, attachment: await this.files.upload(file) };
        attachments.push(uploaded.attachment);
        const files = this.entries.find((candidate) => candidate.id === id)!.files;
        this.patch(id, { files: files.map((known, at) => at === index ? { ...known, uploaded } : known) });
      }
      if (moved()) {
        this.patch(id, { state: "waiting" });
        return false;
      }
      if (runOn !== undefined || pinnedPodId !== undefined) {
        const podId = runOn !== undefined ? (runOn?.podId ?? null) : (pinnedPodId ?? null);
        const only = podId === null ? undefined : (runOn !== undefined ? runOn!.only : true);
        const { thread } = await this.pod.rpc("threads.setPod", only === undefined ? { threadId, podId } : { threadId, podId, only });
        this.pod.emit({ type: "thread.updated", thread });
        if (moved()) {
          this.patch(id, { state: "waiting" });
          return false;
        }
      }
      // On disk before the request leaves, for when the app is closed before the answer.
      this.patch(id, { triedPodUrl: url });
      const timezone = localTimezone();
      this.sent(entry, await this.pod.sendMessage({
        threadId, messageId: id, content, attachments, wake: true, from: "phone",
        ...(entry.delivery && { delivery: entry.delivery }),
        ...(timezone && { timezone }),
      }));
      return true;
    } catch (error) {
      if (triedElsewhere) {
        this.patch(id, { state: "waiting", note: "Another pod may have it already. Waiting for that pod." });
        return false;
      }
      if (error instanceof PodRpcError && error.code !== "not_found") {
        // It answered, so it does not have the message.
        this.patch(id, { state: "failed", triedPodUrl: undefined, note: error.message });
        return true;
      }
      if (error instanceof PodRpcError) this.patch(id, { state: "waiting", triedPodUrl: undefined, note: "This pod does not have the chat yet." });
      else {
        this.pausedUntil = Date.now() + RETRY_MS;
        this.patch(id, { state: "waiting", note: reason(error) });
      }
      return false;
    }
  }

  private sent(entry: OutboxEntry, message: Awaited<ReturnType<PodClient["sendMessage"]>>) {
    // First show the stored message, then drop this one, so it never disappears in between.
    this.pod.emit({ type: "message.created", message });
    this.remove(this.entries.find((candidate) => candidate.id === entry.id) ?? entry);
  }
}
