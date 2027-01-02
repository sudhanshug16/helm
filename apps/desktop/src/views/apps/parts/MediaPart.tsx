import { useEffect, useState } from "react";
import { Download, ExternalLink, FileText, ImageIcon, Maximize2, X } from "lucide-react";
import {
  readField,
  stripBidiControls,
  studioImageSource,
  validateDataImageUri,
  type AppMediaComponent,
  type ComponentId,
} from "@helm/protocol";
import { cx } from "../../../components/ui";
import { PartErrorCard, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Media part (`photo` and `file`):
 * - `photo`: crisp aspect-preserving preview, lightbox on click (Escape closes), optional download, graceful broken-image fallback
 * - `file`: clean file card with filename, host, and open/download action
 */

function resolveSafeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (/^data:image\//i.test(trimmed)) {
    const check = validateDataImageUri(trimmed);
    return check.ok ? check.uri : undefined;
  }
  return studioImageSource(trimmed);
}

function fileNameFromUrl(url: string, fallback: string): string {
  if (url.startsWith("data:")) return stripBidiControls(fallback);
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop();
    return stripBidiControls(seg ? decodeURIComponent(seg) : fallback);
  } catch {
    return stripBidiControls(fallback);
  }
}

function hostFromUrl(url: string): string {
  if (url.startsWith("data:")) return "Inline";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export function MediaPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppMediaComponent;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const [lightbox, setLightbox] = useState(false);

  const source = component.query ? ctx.getSource(component.query) : undefined;
  const query = component.query ? ctx.doc.queries[component.query] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const row = source?.rows[0];

  const rawBound = row && component.valueField ? readField(row, component.valueField) : undefined;
  const altBound = row && component.altField ? readField(row, component.altField) : undefined;
  const url = resolveSafeUrl(rawBound) ?? resolveSafeUrl(component.src);
  const alt = stripBidiControls(typeof altBound === "string" && altBound.trim() ? altBound.trim() : component.label);
  const height = component.height ?? 220;

  useEffect(() => {
    setImgFailed(false);
  }, [url]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setLightbox(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [lightbox]);

  if (source?.firstLoading) {
    return (
      <div
        className="flex flex-col gap-1.5"
        aria-busy="true"
        aria-label={`Loading ${component.label}`}
      >
        <SkeletonBar w={110} h={10} />
        <div className="overflow-hidden rounded-xl border border-line bg-field" style={{ height: component.kind === "file" ? 56 : height }}>
          <SkeletonBar w="100%" h={component.kind === "file" ? 56 : height} />
        </div>
      </div>
    );
  }

  if (source?.error && !row && !url) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={component.label}
      />
    );
  }

  if (component.kind === "file") {
    if (!url) {
      return (
        <div
          data-app-part="media-file"
          data-part-id={componentId}
          className="flex items-center gap-2.5 rounded-xl border border-dashed border-line-2 bg-field px-4 py-3 text-xs text-fg-3"
        >
          <FileText size={15} aria-hidden />
          <span>{component.emptyText ?? `No ${component.label.toLowerCase()} attached.`}</span>
        </div>
      );
    }
    const name = fileNameFromUrl(url, component.label);
    const host = hostFromUrl(url);
    return (
      <div className="flex flex-col gap-2">
        {source?.error && (
          <StaleDataStrip
            ctx={ctx}
            source={source}
            componentId={componentId}
            {...(connSlot ? { connectionSlot: connSlot } : {})}
            title={component.label}
          />
        )}
        <div
          data-app-part="media-file"
          data-part-id={componentId}
          className="flex items-center gap-3 rounded-xl border border-line bg-surface px-3.5 py-2.5 shadow-card"
        >
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-field text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)]">
          <FileText size={16} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-fg">{name}</p>
          <p className="truncate text-2xs text-fg-3">
            {component.label}
            {host ? ` · ${host}` : ""}
          </p>
        </div>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          download={component.downloadable ? name : undefined}
          className="btn h-7 px-2.5 text-xs"
        >
          {component.downloadable ? <Download size={12} aria-hidden /> : <ExternalLink size={12} aria-hidden />}
          {component.downloadable ? "Download" : "Open"}
        </a>
        </div>
      </div>
    );
  }

  // Photo: a missing or broken photo stays a quiet one-line row, never a tall empty box.
  if (!url || imgFailed) {
    return (
      <div
        role="img"
        aria-label={alt}
        data-app-part="media-photo"
        data-part-id={componentId}
        className="flex items-center gap-2 rounded-lg border border-dashed border-line-2 bg-field px-3 py-2 text-xs text-fg-3"
      >
        <ImageIcon size={14} className="shrink-0 text-fg-3" aria-hidden />
        <span className="font-medium text-fg-2">{component.label}</span>
        <span>·</span>
        <span className="truncate">
          {imgFailed ? "Couldn’t display this photo." : (component.emptyText ?? "No photo yet.")}
        </span>
      </div>
    );
  }

  return (
    <figure
      data-app-part="media-photo"
      data-part-id={componentId}
      className={cx("m-0 flex flex-col gap-1.5 transition-opacity", source?.refreshing && "opacity-60")}
    >
      {source?.error && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={component.label}
        />
      )}
      <div className="group relative overflow-hidden rounded-xl border border-line bg-field" style={{ height }}>
        <img
          src={url}
          alt={alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          onClick={() => setLightbox(true)}
          className="h-full w-full cursor-zoom-in object-cover"
        />
        <div className="absolute right-2 bottom-2 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            className="btn h-7 bg-raised/90 px-2 text-xs backdrop-blur-sm"
            aria-label={`Expand ${alt}`}
            onClick={() => setLightbox(true)}
          >
            <Maximize2 size={12} aria-hidden />
            View
          </button>
          {component.downloadable && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              download={fileNameFromUrl(url, component.label)}
              className="btn h-7 bg-raised/90 px-2 text-xs backdrop-blur-sm"
              aria-label={`Download ${alt}`}
            >
              <Download size={12} aria-hidden />
            </a>
          )}
        </div>
      </div>
      <figcaption className="flex items-center justify-between text-2xs text-fg-3">
        <span className="truncate">{component.label}</span>
        <span>{hostFromUrl(url)}</span>
      </figcaption>

      {lightbox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={alt}
          className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4 backdrop-blur-sm animate-fade-in"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setLightbox(false);
          }}
        >
          <div className="relative flex max-h-[90vh] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop">
            <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
              <span className="truncate text-xs font-medium text-fg">{alt}</span>
              <button
                type="button"
                className="icon-btn size-6"
                aria-label="Close photo"
                onClick={() => setLightbox(false)}
              >
                <X size={14} />
              </button>
            </header>
            <div className="overflow-auto p-3">
              <img
                src={url}
                alt={alt}
                referrerPolicy="no-referrer"
                className="max-h-[78vh] max-w-full rounded-lg object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </figure>
  );
}
