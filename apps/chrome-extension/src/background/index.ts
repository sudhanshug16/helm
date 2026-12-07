import { WAKE_ALARM, ChromeRelay } from "./relay";
import type { PopupRequest } from "./messages";

const relay = new ChromeRelay();
const warn = (error: unknown) => console.warn("Helm companion:", error instanceof Error ? error.message : "operation failed");
const wake = () => void relay.wake().catch(warn);

chrome.runtime.onInstalled.addListener(wake);
chrome.runtime.onStartup.addListener(wake);
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === WAKE_ALARM) wake(); });
chrome.tabs.onRemoved.addListener((id) => void relay.tabRemoved(id).catch(warn));
chrome.tabs.onReplaced.addListener((_, id) => void relay.tabRemoved(id).catch(warn));
chrome.tabs.onUpdated.addListener((id, info) => void relay.tabChanged(id, info).catch(warn));
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (tabId !== undefined) void relay.debuggerDetached(tabId, reason).catch(warn);
});
chrome.runtime.onMessage.addListener((request: PopupRequest, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return;
  void relay.popup(request).then(reply, (error: unknown) =>
    reply({ ok: false, error: error instanceof Error ? error.message : "Chrome action failed" }));
  return true;
});
wake();
