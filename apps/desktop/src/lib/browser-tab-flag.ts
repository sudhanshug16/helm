/** Helm opened as an ordinary browser tab (`&bare=1`), see `browser-tab.ts`. */
export const isBrowserTab = (): boolean =>
  typeof window !== "undefined" && new URLSearchParams(window.location?.search ?? "").get("bare") === "1";
