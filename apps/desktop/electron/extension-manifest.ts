/**
 * Pure-Node manifest & icon helpers for unpacked Chrome extensions (zero Electron runtime imports
 * so unit tests and build scripts can import directly).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export const UBLOCK_BUNDLED_KEY = "bundled:ublock-origin";

interface ExtensionManifest {
  name?: string;
  version?: string;
  description?: string;
  manifest_version?: number;
  icons?: Record<string, string>;
  browser_action?: { default_icon?: string | Record<string, string>; default_popup?: string; default_title?: string };
  action?: { default_icon?: string | Record<string, string>; default_popup?: string; default_title?: string };
  options_page?: string;
  options_ui?: { page?: string };
}

/** Locate a bundled extension folder (`<resourcesPath>/extensions/<id>` or dev `<appRoot>/resources/extensions/<id>`). */
export function findBundledExtensionDir(id: string, appRoot?: string): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? "";
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, "extensions", id)] : []),
    ...(appRoot ? [join(appRoot, "resources", "extensions", id)] : []),
  ];
  return candidates.find((dir) => existsSync(join(dir, "manifest.json")));
}

/** Read basic extension metadata + PNG/SVG data URL icon directly from an unpacked extension directory. */
export function readManifestInfo(dir: string): {
  name: string;
  version: string;
  description: string;
  iconDataUrl?: string;
  optionsPath?: string;
  popupPath?: string;
} {
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ExtensionManifest;
  const resolveLocalized = (raw?: string): string => {
    if (!raw) return "";
    const match = /^__MSG_(.+)__$/.exec(raw.trim());
    if (!match) return raw;
    try {
      const msgPath = join(dir, "_locales", "en", "messages.json");
      if (existsSync(msgPath)) {
        const msgs = JSON.parse(readFileSync(msgPath, "utf8")) as Record<string, { message?: string }>;
        const key = match[1]!;
        const entry = msgs[key] ?? Object.entries(msgs).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
        if (entry?.message) return entry.message;
      }
    } catch { /* ignore */ }
    return raw;
  };

  const name = resolveLocalized(manifest.name) || basename(dir);
  const version = manifest.version ?? "0.0.0";
  const description = resolveLocalized(manifest.description);
  const action = manifest.action ?? manifest.browser_action;
  const optionsPath = manifest.options_page || manifest.options_ui?.page;
  const popupPath = action?.default_popup;

  // Prefer crisp 32/48/64px PNG icon from action.default_icon or manifest.icons.
  const iconCandidates: string[] = [];
  const collectIcons = (src?: string | Record<string, string>) => {
    if (!src) return;
    if (typeof src === "string") { iconCandidates.push(src); return; }
    for (const size of ["64", "48", "32", "128", "16", ...Object.keys(src)]) {
      if (src[size]) iconCandidates.push(src[size]!);
    }
  };
  collectIcons(action?.default_icon);
  collectIcons(manifest.icons);

  let iconDataUrl: string | undefined;
  for (const rel of iconCandidates) {
    const full = join(dir, rel.replace(/^\/+/, ""));
    if (!existsSync(full)) continue;
    try {
      const bytes = readFileSync(full);
      const mime = /\.svg$/i.test(full) ? "image/svg+xml" : /\.jpe?g$/i.test(full) ? "image/jpeg" : "image/png";
      iconDataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
      break;
    } catch { /* try next */ }
  }

  return { name, version, description, iconDataUrl, optionsPath, popupPath };
}
