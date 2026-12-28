import { useCallback, useEffect, useState } from "react";
import { Check, Clock, Compass, Cpu, Download, ExternalLink, Globe, Moon, Plus, Puzzle, ShieldCheck, Sparkles } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { ExtensionCard } from "../components/BrowserChrome";
import { Panel, Toggle, useAction } from "../components/ui";
import { AUTO_TIDY_AFTER_OPTIONS, AUTO_TIDY_MIN_TABS_OPTIONS, FREEZE_AFTER_OPTIONS, SEARCH_ENGINES, SLEEP_AFTER_OPTIONS, type SearchEngineId } from "../lib/browser-features";
import type { DesktopDefaultBrowserStatus } from "../lib/desktop-bridge";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { useDraft } from "../lib/drafts";
import { modKey } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";

/** Settings → Browser & Extensions: pre-installed uBlock Origin, partial Chrome extensions, search engine, bookmarks, session restore & Memory Saver. */
export function BrowserSettings() {
  const { prefs, extensions, bookmarks, downloads, webApps, native, setBrowserPrefs, upsertWebApp, wrangleIdleNow, notify } = useHelmStore(useShallow((state) => ({
    prefs: state.browserPrefs,
    extensions: state.browserExtensions,
    bookmarks: state.browserBookmarks,
    downloads: state.browserDownloads,
    webApps: state.webApps,
    native: state.nativeBrowser,
    setBrowserPrefs: state.setBrowserPrefs,
    upsertWebApp: state.upsertWebApp,
    wrangleIdleNow: state.wrangleIdleNow,
    notify: state.notify,
  })));
  const [customUrl, setCustomUrl, clearCustomUrl] = useDraft("settings.browser.searchUrl", prefs.customSearchUrl ?? "");
  const [defaultBrowser, setDefaultBrowser] = useState<DesktopDefaultBrowserStatus>();
  const [defaultBrowserNote, setDefaultBrowserNote] = useState<string>();
  const developerMode = useIsDeveloperMode();
  const action = useAction();

  const refreshDefaultBrowser = useCallback(() => {
    if (!native?.getDefaultBrowserStatus) return;
    void native.getDefaultBrowserStatus().then((status) => {
      setDefaultBrowser(status);
      if (status.isDefault) setDefaultBrowserNote(undefined);
    }).catch(() => {});
  }, [native]);

  useEffect(() => {
    refreshDefaultBrowser();
    if (!native?.getDefaultBrowserStatus || typeof window === "undefined") return;
    window.addEventListener("focus", refreshDefaultBrowser);
    return () => window.removeEventListener("focus", refreshDefaultBrowser);
  }, [native, refreshDefaultBrowser]);

  return <div className="flex flex-col gap-5">
    {native?.getDefaultBrowserStatus && <Panel
      title="Default Browser"
      icon={Compass}
      actions={defaultBrowser?.isDefault ? (
        <span data-default-browser-badge="true" className="inline-flex h-7 items-center gap-1.5 rounded-md border border-ok/30 bg-ok/10 px-2.5 text-xs font-medium text-ok">
          <Check size={12} /> Default browser
        </span>
      ) : (
        <div className="flex items-center gap-1.5">
          {native.openDefaultBrowserSettings && (defaultBrowser?.platform === "darwin" || defaultBrowser?.platform === "win32") && (
            <button
              type="button"
              data-open-default-browser-settings
              className="btn btn-ghost h-7 px-2.5 text-xs"
              disabled={action.busy}
              onClick={() => void action.run(async () => {
                await native.openDefaultBrowserSettings?.();
              })}
            >
              <ExternalLink size={12} /> System Settings
            </button>
          )}
          <button
            type="button"
            data-set-default-browser
            className="btn btn-primary h-7 px-2.5 text-xs"
            disabled={action.busy || (defaultBrowser !== undefined && !defaultBrowser.supported)}
            onClick={() => void action.run(async () => {
              const res = await native.setAsDefaultBrowser?.();
              if (!res) return;
              setDefaultBrowser(res);
              setDefaultBrowserNote(res.isDefault ? undefined : res.message);
              if (res.message) notify(res.message);
            })}
          >
            Set as default browser
          </button>
        </div>
      )}
    >
      <p className="text-xs text-fg-3">
        {defaultBrowser?.isDefault
          ? "Links you click in other apps open directly in Helm — matching sites route straight to your top-bar Web Apps, and everything else opens as a Browser tab."
          : defaultBrowser && !defaultBrowser.supported
            ? defaultBrowser.reason ?? "Setting default browser requires the installed Helm Desktop app."
            : "Open links clicked in other apps directly in Helm. Matching URLs route to your Web Apps (Slack, Gmail, Admin…) and other links open as Browser tabs."}
      </p>
      {defaultBrowserNote && (
        <p data-default-browser-note className="mt-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs text-fg-2">
          {defaultBrowserNote}
        </p>
      )}
    </Panel>}

    <Panel
      title="Ad Blocker & Chrome Extensions"
      icon={Puzzle}
      actions={developerMode && native?.loadUnpackedExtension && <button type="button" className="btn btn-primary h-7 px-2.5 text-xs"
        disabled={action.busy}
        onClick={() => void action.run(async () => {
          const res = await native.loadUnpackedExtension?.();
          if (res?.added) notify(`Loaded extension ${res.added.name}`);
        })}>
        <Plus size={12} /> Load unpacked extension…
      </button>}
    >
      <p className="mb-3 text-xs text-fg-3">
        {developerMode
          ? "uBlock Origin (gorhill/uBlock) is pre-installed and active out of the box. You can also load unpacked Chrome extensions (toolbar popups, content scripts, blocking rules, and context menus are supported)."
          : "uBlock Origin (gorhill/uBlock) is pre-installed and active out of the box."}
      </p>
      {!native ? (
        <p className="text-xs text-fg-3">Extensions run inside Helm Desktop’s built-in Chromium browser.</p>
      ) : extensions.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-3 text-xs text-fg-3">
          <Puzzle size={14} /> {developerMode
            ? <>No extensions loaded yet. Click <strong>Load unpacked extension…</strong> to add one.</>
            : "No extensions loaded yet."}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {extensions.map((ext) => <ExtensionCard key={ext.key} ext={ext} />)}
        </div>
      )}
      <p className="mt-3 flex items-center gap-1.5 text-2xs text-fg-3">
        <ShieldCheck size={12} className="shrink-0 text-ok" />
        Tip: Click uBlock Origin’s shield icon in the Browser toolbar to pause/resume blocking per site, use the Element Picker, or open the Dashboard.
      </p>
    </Panel>

    <Panel title="Navigation & Tabs" icon={Globe}>
      <p className="mb-3 text-xs text-fg-3">Configure your default address-bar search engine, Bookmarks Bar, and tab session restore.</p>
      <div className="flex flex-col gap-4">
        <label className="label">Default search engine
          <select aria-label="Default search engine" className="field h-8 text-xs"
            value={prefs.searchEngine}
            onChange={(event) => void setBrowserPrefs({ searchEngine: event.target.value as SearchEngineId })}>
            {SEARCH_ENGINES.map((engine) => <option key={engine.id} value={engine.id}>{engine.label}</option>)}
          </select>
        </label>

        {prefs.searchEngine === "custom" && <form className="flex items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          void setBrowserPrefs({ customSearchUrl: customUrl.trim() }).then(() => { clearCustomUrl(); notify("Saved custom search engine"); });
        }}>
          <label className="label flex-1">Custom search URL template <span className="font-normal text-fg-3">· use %s for the query</span>
            <input className="field h-8 font-mono text-xs" placeholder="https://example.com/search?q=%s"
              value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} />
          </label>
          <button className="btn btn-primary h-8 text-xs">Save</button>
        </form>}

        <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-3.5 py-3">
          <Toggle
            checked={prefs.showBookmarksBar}
            onChange={(showBookmarksBar) => void setBrowserPrefs({ showBookmarksBar })}
            label={`Show Bookmarks Bar (⇧${modKey}B)`}
            description={`Keep your ${bookmarks.length} saved bookmark${bookmarks.length === 1 ? "" : "s"} one click away below the address bar.`}
          />
          <Toggle
            checked={prefs.restoreSession}
            onChange={(restoreSession) => void setBrowserPrefs({ restoreSession })}
            label="Restore open browser tabs on startup"
            description="Restores your Browser tabs lazily on launch — background tabs stay unloaded until you click them."
          />
        </div>
      </div>
    </Panel>

    <Panel
      title="Memory Saver"
      icon={Cpu}
      actions={native?.sleepIdleTabs && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs"
        disabled={action.busy}
        onClick={() => void action.run(async () => {
          const res = await native.sleepIdleTabs?.();
          const count = res?.slept ?? 0;
          notify(count > 0 ? `Put ${count} background tab${count === 1 ? "" : "s"} to sleep` : "No eligible background tabs to sleep");
        })}>
        <Moon size={12} /> Sleep idle tabs now
      </button>}
    >
      <p className="mb-3 text-xs text-fg-3">
        Two-stage background saver: pauses hidden tabs first (0% CPU, instant exact-state resume), then discards long-idle tabs to free RAM while restoring scroll position and unsaved form drafts on wake. Pinned tabs, playing audio, and startup Web Apps stay awake.
      </p>
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-3.5 py-3">
        <Toggle
          checked={prefs.memorySaver}
          onChange={(memorySaver) => void setBrowserPrefs({ memorySaver })}
          label="Pause &amp; sleep inactive background tabs"
          description="Freezes idle hidden tabs first for instant resume, then discards them to reclaim RAM and restores scroll &amp; drafts on reload."
        />
        {prefs.memorySaver && <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="label">Pause (freeze) after inactivity
            <select aria-label="Pause (freeze) after inactivity" className="field h-8 text-xs"
              value={prefs.freezeAfterMinutes ?? 5}
              onChange={(event) => void setBrowserPrefs({ freezeAfterMinutes: Number(event.target.value) })}>
              {FREEZE_AFTER_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>{minutes === 0 ? "Off" : `${minutes} minutes`}</option>
              ))}
            </select>
          </label>
          <label className="label">Sleep (discard) after inactivity
            <select aria-label="Sleep after inactivity" className="field h-8 text-xs"
              value={prefs.sleepAfterMinutes}
              onChange={(event) => void setBrowserPrefs({ sleepAfterMinutes: Number(event.target.value) })}>
              {SLEEP_AFTER_OPTIONS.map((minutes) => <option key={minutes} value={minutes}>{minutes} minutes</option>)}
            </select>
          </label>
        </div>}
      </div>
      {webApps.length > 0 && <div className="mt-3 flex flex-col gap-2">
        <p className="text-2xs font-medium text-fg-3">Sites kept live in background (preload on startup)</p>
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface px-3.5 py-2.5">
          {webApps.map((app) => {
            const pinnedToTray = !!app.showInTray;
            const live = app.preloadOnStart === true || pinnedToTray;
            return <Toggle
              key={app.id}
              checked={live}
              disabled={pinnedToTray || action.busy}
              onChange={(preloadOnStart) => void action.run(async () => {
                await upsertWebApp({
                  id: app.id, name: app.name, url: app.url, icon: app.icon ?? null,
                  urlPatterns: app.urlPatterns ?? null, showInTray: app.showInTray,
                  preloadOnStart, silentNotifications: app.silentNotifications, order: app.order,
                });
              })}
              label={app.name}
              description={pinnedToTray
                ? "Kept live because this site is pinned to the status bar."
                : live ? "Loads on startup and stays awake for live notifications." : "Loads on first click and can sleep when idle."}
            />;
          })}
        </div>
      </div>}
    </Panel>

    <Panel
      title="Auto-tidy Tabs & Chats"
      icon={Sparkles}
      actions={<button type="button" data-auto-tidy-now className="btn btn-ghost h-7 px-2.5 text-xs"
        disabled={action.busy}
        onClick={() => void action.run(async () => {
          const res = await wrangleIdleNow();
          const parts = [
            res.tabs > 0 ? `${res.tabs} tab${res.tabs === 1 ? "" : "s"}` : "",
            res.chats > 0 ? `${res.chats} chat${res.chats === 1 ? "" : "s"}` : "",
          ].filter(Boolean);
          notify(parts.length ? `Tidied ${parts.join(" and ")} into History` : "No idle tabs or chats to tidy right now");
        })}>
        <Sparkles size={12} /> Tidy now
      </button>}
    >
      <p className="mb-3 text-xs text-fg-3">
        Automatically closes idle regular browser tabs and clears unactioned chats from the sidebar so your workspace stays clean. Pinned tabs, Web Apps, playing audio, active splits, unread replies, and agent-driven work are never touched. Shipped task chats archive automatically, and everything stays restorable in <strong>History</strong>.
      </p>
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-3.5 py-3">
        <Toggle
          checked={prefs.autoTidyTabs}
          onChange={(autoTidyTabs) => void setBrowserPrefs({ autoTidyTabs })}
          label="Auto-tidy idle tabs & chats"
          description="Use right-click → Pin tab to lock any tab from ever being auto-closed."
        />
        {prefs.autoTidyTabs && <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="label">Tidy after inactivity
            <select aria-label="Tidy after inactivity" className="field h-8 text-xs"
              value={prefs.autoTidyAfterMinutes}
              onChange={(event) => void setBrowserPrefs({ autoTidyAfterMinutes: Number(event.target.value) })}>
              {AUTO_TIDY_AFTER_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes < 60 ? `${minutes} minutes` : `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`}
                </option>
              ))}
            </select>
          </label>
          <label className="label">Keep at least open tabs
            <select aria-label="Keep at least open tabs" className="field h-8 text-xs"
              value={prefs.autoTidyMinTabs}
              onChange={(event) => void setBrowserPrefs({ autoTidyMinTabs: Number(event.target.value) })}>
              {AUTO_TIDY_MIN_TABS_OPTIONS.map((count) => (
                <option key={count} value={count}>
                  {count === 0 ? "0 tabs (tidy all idle)" : `${count} tabs`}
                </option>
              ))}
            </select>
          </label>
        </div>}
      </div>
    </Panel>

    {native && <Panel title="Browsing Data" icon={Clock}>
      <p className="mb-3 text-xs text-fg-3">Stored locally on this machine inside Helm Desktop’s browser profile.</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-ghost h-8 text-xs"
          onClick={() => void native.clearHistory?.().then(() => notify("Browsing history cleared"))}>
          <Clock size={13} /> Clear browsing history
        </button>
        <button type="button" className="btn btn-ghost h-8 text-xs" disabled={downloads.length === 0}
          onClick={() => void native.downloadAction?.({ action: "clear" }).then(() => notify("Cleared finished downloads"))}>
          <Download size={13} /> Clear downloads list ({downloads.length})
        </button>
        <span className="ml-auto flex items-center gap-1 text-2xs text-fg-3">
          <Globe size={11} /> Cookies &amp; logins stay untouched
        </span>
      </div>
    </Panel>}
  </div>;
}
