import { Globe } from "lucide-react";
import type { WebApp } from "@helm/protocol";
import { cx } from "./ui";

/** Sidebar / header glyph for a Web App: image URL, emoji / short text, else its initial. */
export function WebAppIcon({ app, size = 15, className }: { app: Pick<WebApp, "name" | "icon">; size?: number; className?: string }) {
  const icon = app.icon?.trim();
  const box = { width: size, height: size };
  if (icon && /^https?:\/\//i.test(icon)) {
    return <img src={icon} alt="" style={box} draggable={false} className={cx("shrink-0 rounded-[4px] object-contain", className)} />;
  }
  if (icon && [...icon].length <= 2) {
    return <span aria-hidden style={{ ...box, fontSize: size - 2 }} className={cx("grid shrink-0 place-items-center leading-none", className)}>{icon}</span>;
  }
  const initial = app.name.trim().charAt(0).toUpperCase();
  if (!initial) return <Globe size={size} strokeWidth={1.75} className={cx("shrink-0 text-fg-3", className)} />;
  return <span aria-hidden style={{ ...box, fontSize: Math.max(9, size - 6) }}
    className={cx("grid shrink-0 place-items-center rounded-[4px] border border-line-2 bg-surface font-semibold text-fg-2", className)}>{initial}</span>;
}
