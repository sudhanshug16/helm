import type { PodBrowserTab, WebApp } from "@helm/protocol";

/** Hostname for compact pills (`https://app.slack.com/client` → `app.slack.com`). */
export function urlHost(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

/** Pinned tabs first (stable order otherwise). */
export function sortTabs(tabs: readonly PodBrowserTab[]): PodBrowserTab[] {
  return [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
}

/** Compact reference prepended to an agent message so it knows which pod browser tab the owner means. */
export function formatMessageWithTabContext(text: string, tab?: Pick<PodBrowserTab, "tabId" | "title" | "url">, app?: Pick<WebApp, "name">): string {
  if (!tab) return text;
  return `[Browser Tab #${tab.tabId}${app ? ` (${app.name})` : ""}: ${tab.title || tab.url} — ${tab.url}]\n\n${text}`;
}

/** Short chip label: `Tab: Slack · app.slack.com`. */
export function tabContextLabel(tab: Pick<PodBrowserTab, "title" | "url">, app?: Pick<WebApp, "name">): string {
  return `Tab: ${app?.name ?? (tab.title || urlHost(tab.url))} · ${urlHost(tab.url)}`;
}
