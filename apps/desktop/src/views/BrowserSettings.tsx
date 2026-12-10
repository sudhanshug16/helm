import { useState } from "react";
import { Clock, Download, Globe, Plus, Puzzle, ShieldCheck } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { ExtensionCard } from "../components/BrowserChrome";
import { Panel, Toggle, useAction } from "../components/ui";
import { SEARCH_ENGINES, type SearchEngineId } from "../lib/browser-features";
import { modKey } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";

/** Settings → Browser & Extensions: pre-installed uBlock Origin, partial Chrome extensions, search engine, bookmarks & session restore. */
export function BrowserSettings() {
  const { prefs, extensions, bookmarks, downloads, native, setBrowserPrefs, notify } = useHelmStore(useShallow((state) => ({
    prefs: state.browserPrefs,
    extensions: state.browserExtensions,
    bookmarks: state.browserBookmarks,
    downloads: state.browserDownloads,
    native: state.nativeBrowser,
    setBrowserPrefs: state.setBrowserPrefs,
    notify: state.notify,
  })));
  const [customUrl, setCustomUrl] = useState(prefs.customSearchUrl ?? "");
  const action = useAction();

  return <div className="flex flex-col gap-5">
    <Panel
      title="Ad Blocker & Chrome Extensions"
      icon={Puzzle}
      actions={native?.loadUnpackedExtension && <button type="button" className="btn btn-primary h-7 px-2.5 text-xs"
        disabled={action.busy}
        onClick={() => void action.run(async () => {
          const res = await native.loadUnpackedExtension?.();
          if (res?.added) notify(`Loaded extension ${res.added.name}`);
        }).catch((err) => notify(errorText(err)))}>
        <Plus size={12} /> Load unpacked extension…
      </button>}
    >
      <p className="mb-3 text-xs text-fg-3">
        uBlock Origin (gorhill/uBlock) is pre-installed and active out of the box. You can also load unpacked Chrome extensions (toolbar popups, content scripts, blocking rules, and context menus are supported).
      </p>
      {!native ? (
        <p className="text-xs text-fg-3">Extensions run inside Helm Desktop’s built-in Chromium browser.</p>
      ) : extensions.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-3 text-xs text-fg-3">
          <Puzzle size={14} /> No extensions loaded yet. Click <strong>Load unpacked extension…</strong> to add one.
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
          void setBrowserPrefs({ customSearchUrl: customUrl.trim() }).then(() => notify("Saved custom search engine"));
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
            description="Reopens your Browser tabs automatically next time Helm starts."
          />
        </div>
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
