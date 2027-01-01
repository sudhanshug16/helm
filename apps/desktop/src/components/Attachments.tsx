import { useState } from "react";
import { AlertTriangle, Download, FileText, ImageOff, Link2, LoaderCircle, Paperclip, RotateCcw, X } from "lucide-react";
import type { Attachment } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { downloadAttachment, formatBytes, isImageAttachment, isPodAttachment, resolveAttachmentUrl, type PendingAttachment } from "../lib/attachments";
import { tokenForPod } from "../lib/pod-config";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Modal, openInHelm, useAction } from "./ui";

/** Files added to the unsent message, above the composer's text: thumbnails for images, cards for the rest. */
export function PendingAttachments({ items, disabled = false, onRemove, onRetry }: {
  items: readonly PendingAttachment[]; disabled?: boolean; onRemove: (id: string) => void; onRetry: (id: string) => void;
}) {
  if (!items.length) return null;
  return <ul aria-label="Attachments" data-pending-attachments className="flex max-h-[180px] flex-wrap gap-2 overflow-y-auto px-3 pt-3 pb-1">
    {items.map((item) => {
      const failed = item.status === "error";
      const uploading = item.status === "uploading";
      const retry = <button type="button" aria-label={`Retry ${item.name}`} title={`${item.error ?? "Upload failed"}. Click to retry.`} disabled={disabled}
        onClick={() => onRetry(item.id)} className={cx("grid place-items-center text-bad", item.image ? "absolute inset-0 rounded-lg bg-raised/75" : "size-6 shrink-0 rounded-md hover:bg-hover")}>
        <RotateCcw size={14} /></button>;
      const remove = <button type="button" aria-label={`Remove ${item.name}`} title="Remove" disabled={disabled} onClick={() => onRemove(item.id)}
        className={cx("grid size-[18px] shrink-0 place-items-center rounded-full border border-line-2 bg-raised text-fg-2 transition-colors hover:text-fg", item.image && "absolute -top-1.5 -right-1.5 shadow-card")}>
        <X size={11} /></button>;
      if (item.image) {
        return <li key={item.id} data-pending-attachment={item.status} title={failed ? `${item.name}: ${item.error}` : `${item.name} · ${formatBytes(item.sizeBytes)}`} className="relative size-14 shrink-0">
          <img src={item.previewUrl} alt={item.name} className={cx("size-14 rounded-lg object-cover border", failed ? "border-bad" : "border-line")} />
          {uploading && <span role="status" aria-label={`Uploading ${item.name}`} className="absolute inset-0 grid place-items-center rounded-lg bg-raised/60 text-fg">
            <LoaderCircle size={16} className="animate-spin" /></span>}
          {failed && retry}
          {remove}
        </li>;
      }
      return <li key={item.id} data-pending-attachment={item.status} title={failed ? item.error : item.name}
        className={cx("flex min-h-14 min-w-0 items-center gap-2 rounded-lg border bg-surface pr-2 pl-3",
          failed ? "max-w-[360px] border-bad py-2" : "h-14 max-w-[240px] border-line")}>
        {uploading ? <LoaderCircle size={16} role="status" aria-label={`Uploading ${item.name}`} className="shrink-0 animate-spin text-fg-3" />
          : failed ? <AlertTriangle size={16} className="shrink-0 text-bad" /> : <FileText size={16} className="shrink-0 text-fg-3" />}
        <span className="min-w-0 flex-1"><span className="block truncate text-xs font-medium text-fg">{item.name}</span>
          <span className={cx("block text-2xs", failed ? "line-clamp-2 break-words text-bad leading-[14px]" : "truncate text-fg-3 tnum")}>{failed ? item.error : formatBytes(item.sizeBytes)}</span></span>
        {failed && retry}
        {remove}
      </li>;
    })}
  </ul>;
}

/** Shown over a drop zone while files hover above it. */
export function DropOverlay({ className }: { className?: string }) {
  return <div data-drop-overlay aria-hidden className={cx("pointer-events-none absolute inset-0 z-30 grid place-items-center border-2 border-dashed border-line-2 bg-raised/80 backdrop-blur-[2px] animate-fade-in", className)}>
    <span className="inline-flex items-center gap-2 text-sm font-medium text-fg"><Paperclip size={15} /> Drop files to attach</span>
  </div>;
}

/** Full-size view of an attached image. Escape, the backdrop and Close dismiss it. */
export function ImageLightbox({ name, src, onDownload, onClose }: { name: string; src: string; onDownload: () => void; onClose: () => void }) {
  return <Modal bare title={name} width={1100} onClose={onClose}>
    <div data-image-lightbox className="flex max-h-[min(760px,calc(100vh-48px))] flex-col">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-line pr-2 pl-4">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{name}</h2>
        <button type="button" className="icon-btn" aria-label={`Download ${name}`} title="Download" onClick={onDownload}><Download size={14} /></button>
        <button type="button" className="icon-btn" aria-label="Close" title="Close (Esc)" onClick={onClose}><X size={15} /></button>
      </header>
      <div className="grid min-h-0 flex-1 place-items-center bg-field p-3">
        <img src={src} alt={name} className="max-h-[min(690px,calc(100vh-118px))] max-w-full rounded-md object-contain" />
      </div>
    </div>
  </Modal>;
}

/** A sent message's attachments: image thumbnails that open full size, and chips that download other files. */
export function MessageAttachments({ attachments, align = "start" }: { attachments: readonly Attachment[]; align?: "start" | "end" }) {
  const { origin, token } = useHelmStore(useShallow((state) => ({ origin: state.origin, token: tokenForPod(state.podConfig, state.origin) })));
  const [open, setOpen] = useState<string>();
  /** Images that did not load (deleted, or uploaded to another pod) turn into chips. */
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const action = useAction();
  if (!attachments.length) return null;
  const download = (item: Attachment) => void action.run(() => downloadAttachment(item, origin, token));
  const viewed = attachments.find((item) => item.id === open);
  const viewedSrc = viewed && resolveAttachmentUrl(viewed.url, origin, token);
  return <div data-message-attachments className={cx("mt-1 flex min-w-0 max-w-full flex-wrap gap-2", align === "end" && "justify-end")}>
    {attachments.map((item) => {
      const src = resolveAttachmentUrl(item.url, origin, token);
      const image = isImageAttachment(item);
      if (image && src && !broken.has(item.id)) {
        return <button key={item.id} type="button" data-attachment-image aria-label={`Open ${item.name}`} title={item.name} onClick={() => setOpen(item.id)}
          className="max-w-full cursor-zoom-in overflow-hidden rounded-xl transition-opacity hover:opacity-90">
          <img src={src} alt={item.name} onError={() => setBroken((prev) => new Set(prev).add(item.id))}
            // Relative to the transcript, not the button: a percentage would leave the button wider than its picture.
            className="block max-h-[260px] max-w-[min(340px,80cqw)] rounded-xl border border-line object-cover" />
        </button>;
      }
      const external = !!src && /^https?:/i.test(src) && !isPodAttachment(item.url);
      const Icon = image ? ImageOff : external ? Link2 : item.kind === "file" || item.kind === "snippet" ? FileText : Paperclip;
      const usable = !!src || item.text !== undefined;
      return <button key={item.id} type="button" data-attachment-file disabled={!usable || action.busy}
        aria-label={`${external ? "Open" : "Download"} ${item.name}`} title={usable ? `${external ? "Open" : "Download"} ${item.name}` : `${item.name} is not available here`}
        onClick={() => external ? void action.run(() => openInHelm(src)) : download(item)}
        className="flex h-9 min-w-0 max-w-[300px] items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-xs text-fg-2 transition-colors enabled:hover:border-line-2 enabled:hover:text-fg">
        <Icon size={14} className="shrink-0 text-fg-3" />
        <span className="min-w-0 truncate font-medium">{item.name}</span>
        {item.sizeBytes !== undefined && <span className="shrink-0 text-2xs text-fg-3 tnum">{formatBytes(item.sizeBytes)}</span>}
      </button>;
    })}
    {viewed && viewedSrc && <ImageLightbox name={viewed.name} src={viewedSrc} onDownload={() => download(viewed)} onClose={() => setOpen(undefined)} />}
  </div>;
}
