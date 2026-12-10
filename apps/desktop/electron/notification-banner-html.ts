/** Electron-free HTML for Helm's floating top-right notification banner (see `notification-banners.ts`). */
import { isSafeImageDataUrl } from "../src/lib/notification-icons";

export interface BannerNotificationOptions {
  title: string;
  subtitle?: string;
  body?: string;
  silent?: boolean;
  durationMs?: number;
  onClick?: () => void;
  /** Web App icon as `data:image/(png|jpeg|gif|webp);base64,...`; anything else is ignored. */
  iconDataUrl?: string;
  /** Short configured glyph (e.g. "💬") used when no image icon is given. */
  iconEmoji?: string;
}

/** Alias matching the notification options naming used elsewhere. */
export type NotificationBannerOptions = BannerNotificationOptions;

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Left icon slot: rounded app icon image → configured emoji → Helm "H" glyph. */
export function bannerIconHtml(opts: Pick<BannerNotificationOptions, "iconDataUrl" | "iconEmoji">): string {
  if (isSafeImageDataUrl(opts.iconDataUrl)) {
    return `<img class="icon" src="${opts.iconDataUrl}" alt="" draggable="false" />`;
  }
  const emoji = opts.iconEmoji?.trim();
  if (emoji && emoji.length <= 16) {
    return `<div class="badge emoji">${escapeHtml(emoji)}</div>`;
  }
  return `<div class="badge">H</div>`;
}

export function buildBannerHtml(id: string, opts: BannerNotificationOptions): string {
  const safeId = id.replace(/[^\w-]/g, "");
  const title = escapeHtml((opts.title || "Helm").slice(0, 120));
  const subtitle = opts.subtitle ? escapeHtml(opts.subtitle.slice(0, 100)) : "";
  const body = escapeHtml((opts.body || "").slice(0, 220));
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    display: flex; align-items: flex-start; gap: 10px;
    width: 100%; height: 100%; padding: 11px 12px;
    border-radius: 14px;
    background: rgba(20, 23, 31, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), 0 1px 0 rgba(255, 255, 255, 0.08) inset;
    color: #f3f4f6;
    cursor: pointer;
    position: relative;
  }
  .card:hover { background: rgba(27, 31, 42, 0.96); border-color: rgba(255, 255, 255, 0.22); }
  .badge {
    width: 30px; height: 30px; border-radius: 8px; flex-shrink: 0; margin-top: 1px;
    background: linear-gradient(135deg, #38bdf8, #2563eb);
    display: flex; align-items: center; justify-content: center;
    font-size: 13px; font-weight: 700; color: #0b0c10; letter-spacing: -0.02em;
  }
  .badge.emoji { background: rgba(255, 255, 255, 0.08); font-size: 18px; font-weight: 400; letter-spacing: 0; }
  .icon {
    width: 30px; height: 30px; border-radius: 8px; flex-shrink: 0; margin-top: 1px;
    object-fit: contain; image-rendering: auto; -webkit-user-drag: none;
  }
  .content { min-width: 0; flex: 1; padding-right: 18px; }
  .head { display: flex; align-items: baseline; gap: 6px; }
  .title { font-size: 13px; font-weight: 600; color: #f9fafb; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: 11px; color: #9ca3af; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .body {
    margin-top: 3px; font-size: 12px; line-height: 1.35; color: #d1d5db;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .close {
    position: absolute; top: 7px; right: 7px;
    width: 20px; height: 20px; border: 0; border-radius: 999px;
    background: transparent; color: rgba(243, 244, 246, 0.55);
    font-size: 14px; line-height: 1; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
  }
  .close:hover { background: rgba(255, 255, 255, 0.12); color: #fff; }
</style>
</head>
<body>
  <div class="card" id="card">
    ${bannerIconHtml(opts)}
    <div class="content">
      <div class="head">
        <div class="title">${title}</div>
        ${subtitle ? `<div class="sub">${subtitle}</div>` : ""}
      </div>
      ${body ? `<div class="body">${body}</div>` : ""}
    </div>
    <button class="close" id="close" type="button" aria-label="Dismiss">&times;</button>
  </div>
  <script>
    document.getElementById("close").addEventListener("click", function(ev) {
      ev.stopPropagation();
      window.location.href = "helm-banner://dismiss/${safeId}";
    });
    document.getElementById("card").addEventListener("click", function() {
      window.location.href = "helm-banner://click/${safeId}";
    });
  </script>
</body>
</html>`;
}
