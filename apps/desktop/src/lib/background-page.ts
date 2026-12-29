/**
 * `background.html?helmd=<address>`: the app's hidden page. It belongs to this computer's helmd, like Helm's pages in
 * Ardia, and never looks for another pod.
 */
export function backgroundOrigin(): string | undefined {
  if (typeof window === "undefined" || !window.location?.pathname?.endsWith("/background.html")) return undefined;
  return new URLSearchParams(window.location.search).get("helmd") ?? undefined;
}
