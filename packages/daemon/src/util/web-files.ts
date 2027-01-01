import { realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { SANDBOX_SHELL_HEADERS } from "@helm/protocol";

/**
 * Only the browser itself may show Helm, never a frame in another page. The one exception runs code written by people and
 * agents: Helm frames it, and it never gets Helm's own origin, however it is opened.
 */
const frameRules = (file: string): Record<string, string> => file === "app-sandbox.html"
  ? { ...SANDBOX_SHELL_HEADERS }
  : { "x-frame-options": "DENY" };

/** One file of Helm's built interface. Nothing outside `root` is served, not even through a link. */
export function webFile(root: string | undefined, path: string): Response {
  const missing = () => new Response("Not found", { status: 404 });
  if (!root) return missing();
  try {
    const base = realpathSync(root);
    const file = realpathSync(join(base, decodeURIComponent(path) || "index.html"));
    if (!file.startsWith(base + sep) || !statSync(file).isFile()) return missing();
    return new Response(Bun.file(file), { headers: {
      "cache-control": path.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      ...frameRules(file.slice(base.length + 1)),
      "x-content-type-options": "nosniff",
    } });
  } catch {
    return missing();
  }
}
