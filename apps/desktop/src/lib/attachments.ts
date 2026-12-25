import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import type { Attachment } from "@helm/protocol";

/** Largest file a pod accepts (`MAX_ATTACHMENT_BYTES` in helmd). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export type UploadFile = (file: File, signal: AbortSignal) => Promise<Attachment>;

/** `812 B`, `48 KB`, `3.2 MB`; empty when unknown. */
export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Whether to show it as a picture: by MIME type when there is one, else by kind or file extension. */
export function isImageAttachment(att: Pick<Attachment, "kind" | "mimeType" | "name">): boolean {
  if (att.mimeType) return att.mimeType.startsWith("image/");
  return att.kind === "image" || att.kind === "screenshot" || (att.kind === "file" && /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(att.name));
}

const POD_PATH = /^\/api\/attachments\/[\w-]+$/;

/** A URL the app can load: pod uploads get the connected pod's origin (and token), other schemes than web / data are dropped. */
export function resolveAttachmentUrl(url: string | undefined, origin: string, token?: string): string | undefined {
  if (!url) return undefined;
  if (POD_PATH.test(url)) return `${origin}${url}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  if (/^data:[a-z]+\/[a-z0-9.+-]+[;,]/i.test(url)) return url;
  try {
    return /^https?:\/\//i.test(url) ? new URL(url).href : undefined;
  } catch {
    return undefined;
  }
}

/** Uploaded to a pod, as opposed to a link somewhere else. */
export const isPodAttachment = (url: string | undefined): boolean => !!url && POD_PATH.test(url);

function saveAs(href: string, name: string) {
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}

/** Save an attachment to disk. The file is fetched first: `download` is ignored for links to another origin such as the pod. */
export async function downloadAttachment(att: Pick<Attachment, "name" | "url" | "text" | "mimeType">, origin: string, token?: string): Promise<void> {
  const url = resolveAttachmentUrl(att.url, origin);
  if (url?.startsWith("data:")) return saveAs(url, att.name);
  let blob: Blob;
  if (url) {
    // The token is for this pod only.
    const response = await fetch(url, isPodAttachment(att.url) && token ? { headers: { authorization: `Bearer ${token}` } } : {});
    if (!response.ok) throw new Error(response.status === 404 ? `“${att.name}” is no longer on this pod.` : `Couldn’t download “${att.name}” (HTTP ${response.status}).`);
    blob = await response.blob();
  } else if (att.text !== undefined) blob = new Blob([att.text], { type: att.mimeType ?? "text/plain" });
  else throw new Error(`“${att.name}” can’t be opened from here.`);
  const href = URL.createObjectURL(blob);
  saveAs(href, att.name);
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/* ------------------------------ picking files ------------------------------ */

const two = (n: number) => String(n).padStart(2, "0");

/** Files on the clipboard. Screenshots arrive unnamed (or all as `image.png`), so they get a name with the time. */
export function filesFromClipboard(data: Pick<DataTransfer, "items" | "files"> | null | undefined, now = new Date()): File[] {
  if (!data) return [];
  const items = [...(data.items ?? [])].flatMap((item) => (item.kind === "file" ? item.getAsFile() ?? [] : []));
  // Both lists describe the same files.
  const files = items.length ? items : [...(data.files ?? [])];
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  return files.map((file, index) => {
    if (file.name && !(file.type.startsWith("image/") && /^image\.\w+$/i.test(file.name))) return file;
    const ext = file.type.startsWith("image/") ? file.type.slice(6).replace("jpeg", "jpg").replace(/\+.*$/, "") : "bin";
    return new File([file], `pasted-${file.type.startsWith("image/") ? "image" : "file"}-${time}${index ? `-${index + 1}` : ""}.${ext}`, { type: file.type });
  });
}

const dragsFiles = (event: { dataTransfer: DataTransfer | null }) => [...(event.dataTransfer?.types ?? [])].includes("Files");

/** Drop zone for files: `dragging` while some hover over the element the handlers are on. */
export function useFileDrop(onFiles: ((files: File[]) => void) | undefined) {
  const [dragging, setDragging] = useState(false);
  useEffect(() => { if (!onFiles) setDragging(false); }, [onFiles]);
  if (!onFiles) return { dragging: false, handlers: {} };
  return {
    dragging,
    handlers: {
      onDragOver: (event: DragEvent) => {
        if (!dragsFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      },
      onDragLeave: (event: DragEvent) => {
        // Moving onto a child also fires `dragleave`.
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      },
      onDrop: (event: DragEvent) => {
        if (!dragsFiles(event)) return;
        event.preventDefault();
        setDragging(false);
        const files = [...event.dataTransfer.files];
        if (files.length) onFiles(files);
      },
    },
  };
}

/** While mounted, a file dropped beside a drop zone does nothing; the browser would replace the whole app with it. */
export function useBlockStrayFileDrops() {
  useEffect(() => {
    const block = (event: globalThis.DragEvent) => {
      if (event.defaultPrevented || !dragsFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => { window.removeEventListener("dragover", block); window.removeEventListener("drop", block); };
  }, []);
}

/* --------------------------- pending attachments --------------------------- */

/** A file added to an unsent message. */
export interface PendingAttachment {
  id: string;
  file: File;
  name: string;
  sizeBytes: number;
  image: boolean;
  /** Object URL of the local file (images only), released with the item. */
  previewUrl?: string;
  status: "uploading" | "ready" | "error";
  error?: string;
  /** What the pod stored, once `ready`. */
  attachment?: Attachment;
}

const NONE: readonly PendingAttachment[] = [];
/** By draft key, like the unsent text in `lib/drafts`; memory only, since files can't be mirrored to storage. */
const pending = new Map<string, readonly PendingAttachment[]>();
const listeners = new Set<() => void>();
let nextId = 0;

function setItems(key: string, items: readonly PendingAttachment[]) {
  if (items.length) pending.set(key, items);
  else pending.delete(key);
  for (const listener of [...listeners]) listener();
}

/** Update an item wherever it is now: its draft may have moved to another key during the upload. */
function patch(id: string, change: Partial<PendingAttachment>) {
  for (const [key, items] of pending) {
    if (items.some((item) => item.id === id)) return setItems(key, items.map((item) => (item.id === id ? { ...item, ...change } : item)));
  }
}

/** Uploads still running, by item id. */
const uploads = new Map<string, AbortController>();

const release = (item: PendingAttachment) => {
  uploads.get(item.id)?.abort();
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
};

function upload(item: PendingAttachment, send: UploadFile) {
  if (item.sizeBytes > MAX_ATTACHMENT_BYTES) {
    patch(item.id, { status: "error", error: `Too large: files can be at most ${formatBytes(MAX_ATTACHMENT_BYTES)}` });
    return;
  }
  patch(item.id, { status: "uploading", error: undefined });
  const cancel = new AbortController();
  uploads.set(item.id, cancel);
  void Promise.resolve().then(() => send(item.file, cancel.signal)).then(
    (attachment) => patch(item.id, { status: "ready", attachment }),
    (error: unknown) => patch(item.id, { status: "error", error: error instanceof Error ? error.message : String(error) }),
  ).finally(() => { if (uploads.get(item.id) === cancel) uploads.delete(item.id); });
}

export const getPendingAttachments = (key: string): readonly PendingAttachment[] => pending.get(key) ?? NONE;

/** Show the files right away and start uploading them. */
export function addPendingAttachments(key: string, files: readonly File[], send: UploadFile): void {
  const added = files.map((file): PendingAttachment => {
    const image = file.type.startsWith("image/");
    return { id: `pending_${++nextId}`, file, name: file.name || "file", sizeBytes: file.size, image, ...(image && { previewUrl: URL.createObjectURL(file) }), status: "uploading" };
  });
  if (!added.length) return;
  setItems(key, [...getPendingAttachments(key), ...added]);
  for (const item of added) upload(item, send);
}

export function retryPendingAttachment(key: string, id: string, send: UploadFile): void {
  const item = getPendingAttachments(key).find((candidate) => candidate.id === id);
  if (item) upload(item, send);
}

/** Drop some of a draft's files (all without `ids`), e.g. the ones that were just sent. */
export function removePendingAttachments(key: string, ids?: readonly string[]): void {
  const items = getPendingAttachments(key);
  const removed = ids ? items.filter((item) => ids.includes(item.id)) : items;
  if (!removed.length) return;
  removed.forEach(release);
  setItems(key, items.filter((item) => !removed.includes(item)));
}

/** Hand a draft's files over to another key, along with its text (`moveDraft`). */
export function movePendingAttachments(from: string, to: string): void {
  const items = getPendingAttachments(from);
  if (from === to || !items.length) return;
  pending.delete(from);
  setItems(to, [...getPendingAttachments(to), ...items]);
}

export function clearAllPendingAttachments(): void {
  for (const key of [...pending.keys()]) removePendingAttachments(key);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The files of the draft under `key`; without one they belong to the calling component and go with it. */
export function usePendingAttachments(key: string | undefined): { key: string; items: readonly PendingAttachment[] } {
  const own = useRef<string>(undefined);
  own.current ??= `local:${++nextId}`;
  const local = own.current;
  const actual = key ?? local;
  const read = () => getPendingAttachments(actual);
  const items = useSyncExternalStore(subscribe, read, read);
  useEffect(() => () => removePendingAttachments(local), [local]);
  return { key: actual, items };
}
