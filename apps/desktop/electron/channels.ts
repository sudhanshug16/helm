/** IPC channel names shared by `main.ts` and `preload.ts`. */
export const IPC = {
  windowMinimize: "helm:window:minimize",
  windowToggleMaximize: "helm:window:toggle-maximize",
  windowClose: "helm:window:close",
  externalUrl: "helm:external-url",
  podsRead: "helm:pods:read",
  podsWrite: "helm:pods:write",
  localPodStatus: "helm:local-pod:status",
  localPodEnsure: "helm:local-pod:ensure",
  localPodStop: "helm:local-pod:stop",
  clientInfo: "helm:updates:client-info",
  applyUpdate: "helm:updates:apply",
  browserList: "helm:browser:list",
  browserOpen: "helm:browser:open",
  browserClose: "helm:browser:close",
  browserUpdate: "helm:browser:update",
  browserNavigate: "helm:browser:navigate",
  browserBounds: "helm:browser:bounds",
  browserDevTools: "helm:browser:devtools",
  browserConnect: "helm:browser:connect",
  browserDisconnect: "helm:browser:disconnect",
} as const;

/** Main → renderer events. */
export const EVENTS = {
  tabsChanged: "helm-browser-tabs-changed",
  updateProgress: "helm-client-update-progress",
  shortcut: "helm-shell-shortcut",
} as const;
