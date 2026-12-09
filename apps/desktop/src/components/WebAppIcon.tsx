import { useEffect, useState } from "react";
import { Globe } from "lucide-react";
import type { WebApp } from "@helm/protocol";
import { cx } from "./ui";

/** Derive a site's `/favicon.ico` URL from an http(s) URL, if valid. */
export function faviconForUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return `${parsed.origin}/favicon.ico`;
  } catch {
    return undefined;
  }
}

/**
 * Sidebar / header glyph for a Web App:
 * custom image URL or emoji → live tab favicon → site `/favicon.ico` → initial fallback.
 */
export function WebAppIcon({
  app,
  favIconUrl,
  size = 15,
  className,
}: {
  app: Pick<WebApp, "name" | "icon"> & { url?: string };
  favIconUrl?: string;
  size?: number;
  className?: string;
}) {
  const icon = app.icon?.trim();
  const box = { width: size, height: size };
  const imageSrc =
    icon && /^https?:\/\//i.test(icon)
      ? icon
      : !icon
        ? (favIconUrl && /^(?:https?:|data:image\/)/i.test(favIconUrl) ? favIconUrl : faviconForUrl(app.url))
        : undefined;
  const [failedSrc, setFailedSrc] = useState<string>();
  useEffect(() => { setFailedSrc(undefined); }, [imageSrc]);

  if (imageSrc && failedSrc !== imageSrc) {
    return <img src={imageSrc} alt="" style={box} draggable={false} onError={() => setFailedSrc(imageSrc)}
      className={cx("shrink-0 rounded-[4px] object-contain", className)} />;
  }
  if (icon && [...icon].length <= 2) {
    return <span aria-hidden style={{ ...box, fontSize: size - 2 }} className={cx("grid shrink-0 place-items-center leading-none", className)}>{icon}</span>;
  }
  const initial = app.name.trim().charAt(0).toUpperCase();
  if (!initial) return <Globe size={size} strokeWidth={1.75} className={cx("shrink-0 text-fg-3", className)} />;
  return <span aria-hidden style={{ ...box, fontSize: Math.max(9, size - 6) }}
    className={cx("grid shrink-0 place-items-center rounded-[4px] border border-line-2 bg-surface font-semibold text-fg-2", className)}>{initial}</span>;
}
