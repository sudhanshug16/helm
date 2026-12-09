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
  browserSetApps: "helm:browser:set-apps",
  browserConnect: "helm:browser:connect",
  browserDisconnect: "helm:browser:disconnect",
  tabNotification: "helm:tab:notification",
} as const;

/** Main → renderer events. */
export const EVENTS = {
  tabsChanged: "helm-browser-tabs-changed",
  appRoute: "helm-browser-app-route",
  notification: "helm-browser-notification",
  tabNotificationClick: "helm-tab-notification-click",
  updateProgress: "helm-client-update-progress",
  shortcut: "helm-shell-shortcut",
} as const;
