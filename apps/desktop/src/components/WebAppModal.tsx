import { useState, type FormEvent } from "react";
import { Info, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { normalizeWebAppUrl, WEB_APP_PRESETS, type WebAppPreset } from "../lib/browser";
import { navShortcutKeyForApp } from "../lib/nav-shortcuts";
import { isSlackUrl } from "../lib/web-app-routing";
import { useHelmStore } from "../store/useHelmStore";
import { NavShortcutRecorder } from "./ShortcutRecorder";
import { cx, Modal, Toggle, useAction } from "./ui";

/** Create / edit / delete a sidebar Web App. Rendered once by the shell from `webAppModal` in the store. */
export function WebAppModal() {
  const { webAppModal, webApps, openWebAppModal } = useHelmStore(useShallow((state) => ({
    webAppModal: state.webAppModal, webApps: state.webApps, openWebAppModal: state.openWebAppModal,
  })));
  if (!webAppModal) return null;
  const editing = webAppModal.id ? webApps.find((app) => app.id === webAppModal.id) : undefined;
  return <WebAppForm key={editing?.id ?? "new"} appId={editing?.id} initial={editing} close={() => openWebAppModal(undefined)} />;
}

function parsePatternLines(raw: string): { patterns: string[]; error?: string } {
  const patterns = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const pattern of patterns) {
    try { new RegExp(pattern, "i"); } catch { return { patterns: [], error: `Invalid regex: ${pattern}` }; }
  }
  return { patterns };
}

export const SILENT_HINT_SLACK = "Slack plays its own notification sound inside the page — keep this on so you don't hear a double ding.";
export const SILENT_HINT_DEFAULT = "Show visual notification banners without playing an extra OS sound (helpful for apps that already play their own sound).";

function WebAppForm({ appId, initial, close }: {
  appId?: string;
  initial?: { name: string; url: string; icon?: string; urlPatterns?: string[]; showInTray?: boolean; preloadOnStart?: boolean; silentNotifications?: boolean };
  close: () => void;
}) {
  const { upsertWebApp, deleteWebApp, openWebApp, notify, navShortcuts, setNavShortcut } = useHelmStore(useShallow((state) => ({
    upsertWebApp: state.upsertWebApp, deleteWebApp: state.deleteWebApp, openWebApp: state.openWebApp, notify: state.notify,
    navShortcuts: state.navShortcuts, setNavShortcut: state.setNavShortcut,
  })));
  const shortcutKey = appId ? navShortcutKeyForApp(appId) : undefined;
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [icon, setIcon] = useState(initial?.icon ?? "");
  const [shortcut, setShortcut] = useState<string | undefined>(shortcutKey ? navShortcuts[shortcutKey] : undefined);
  const [showCustomIcon, setShowCustomIcon] = useState(!!initial?.icon);
  const [patternsText, setPatternsText] = useState((initial?.urlPatterns ?? []).join("\n"));
  const [showPatterns, setShowPatterns] = useState(!!initial?.urlPatterns?.length);
  const [showInTray, setShowInTray] = useState(!!initial?.showInTray);
  const [preloadOnStart, setPreloadOnStart] = useState(initial ? (initial.preloadOnStart === true || !!initial.showInTray) : false);
  const [preloadTouched, setPreloadTouched] = useState(!!appId);
  const [silentNotifications, setSilentNotifications] = useState(!!initial?.silentNotifications);
  // New apps follow smart defaults (template / Slack URL) until the user flips the toggle themselves.
  const [silentTouched, setSilentTouched] = useState(!!appId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const action = useAction();
  const normalized = normalizeWebAppUrl(url);
  const invalid = !!url.trim() && !normalized;
  const parsedPatterns = parsePatternLines(patternsText);
  const activePreset = appId ? undefined : WEB_APP_PRESETS.find((preset) => preset.name === name && preset.url === url);
  const slackLike = activePreset?.name === "Slack" || isSlackUrl(normalized ?? url);
  const applyPreset = (preset: WebAppPreset) => {
    setName(preset.name);
    setUrl(preset.url);
    setPreloadOnStart(!!preset.preloadOnStart);
    setPreloadTouched(false);
    setSilentNotifications(!!preset.silentNotifications);
    setSilentTouched(false);
  };
  const changeUrl = (next: string) => {
    setUrl(next);
    const slack = isSlackUrl(normalizeWebAppUrl(next) ?? next);
    if (!appId && !silentTouched) setSilentNotifications(slack);
    if (!appId && !preloadTouched) setPreloadOnStart(slack);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !normalized || parsedPatterns.error) return;
    void action.run(async () => {
      const app = await upsertWebApp({
        ...(appId && { id: appId }),
        name: name.trim(),
        url: normalized,
        icon: icon.trim() || null,
        urlPatterns: parsedPatterns.patterns.length ? parsedPatterns.patterns : null,
        showInTray,
        preloadOnStart,
        silentNotifications,
      });
      if (shortcut || (shortcutKey && shortcutKey in navShortcuts)) {
        setNavShortcut(navShortcutKeyForApp(app.id), shortcut);
      }
      notify(`${app.name} ${appId ? "updated" : "added"}`);
      close();
      if (!appId) openWebApp(app.id);
    });
  };

  return <Modal title={appId ? "Edit site" : "Add site"} width={460} onClose={close}
    description="Sites run in your pod's browser and stay signed in. Agents can use them too.">
    <form className="flex flex-col gap-4" onSubmit={submit}>
      {!appId && <div role="group" aria-label="Presets" className="flex flex-wrap gap-1.5">
        {WEB_APP_PRESETS.map((preset) => <button key={preset.name} type="button"
          className={cx("pill h-7 px-2.5 text-xs transition-colors hover:border-line-2 hover:text-fg", name === preset.name && url === preset.url && "border-line-2 bg-active text-fg")}
          onClick={() => applyPreset(preset)}>{preset.name}</button>)}
        <button type="button" className="pill h-7 px-2.5 text-xs transition-colors hover:border-line-2 hover:text-fg"
          onClick={() => { setName(""); setUrl(""); setPreloadOnStart(false); setPreloadTouched(false); setSilentNotifications(false); setSilentTouched(false); document.querySelector<HTMLInputElement>("[data-webapp-name]")?.focus(); }}>Custom / Admin</button>
      </div>}
      {activePreset?.hint && <p data-webapp-preset-hint={activePreset.name} role="note"
        className="flex items-start gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs text-fg-2">
        <Info size={13} className="mt-0.5 shrink-0 text-fg-3" aria-hidden />
        <span>{activePreset.hint}</span>
      </p>}
      <label className="label">Name
        <input data-webapp-name className="field" autoFocus required maxLength={60} placeholder="Slack, Admin, Gmail…" value={name}
          onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="label">URL
        <input className={cx("field font-mono text-sm", invalid && "border-bad")} required spellCheck={false} placeholder="admin.example.com" value={url}
          aria-invalid={invalid || undefined} onChange={(event) => changeUrl(event.target.value)} />
        {invalid ? <span className="text-2xs font-normal text-bad">Enter an http or https address.</span>
          : normalized && normalized.replace(/\/$/, "") !== url.trim().replace(/\/$/, "") && <span className="text-2xs font-normal text-fg-3">Opens {normalized}</span>}
      </label>
      {showPatterns ? (
        <label className="label"><span>Link patterns <span className="font-normal text-fg-3">· optional regex, one per line</span></span>
          <textarea rows={3} spellCheck={false} aria-label="Link patterns"
            className={cx("field min-h-[72px] py-2 font-mono text-xs", parsedPatterns.error && "border-bad")}
            placeholder={"^https://admin\\.noscrubs\\.com/\n^slack://"}
            value={patternsText} onChange={(event) => setPatternsText(event.target.value)} />
          {parsedPatterns.error
            ? <span className="text-2xs font-normal text-bad">{parsedPatterns.error}</span>
            : <span className="text-2xs font-normal text-fg-3">Links on this app’s domain already switch here automatically. Add regex patterns to catch other URLs or schemes.</span>}
        </label>
      ) : (
        <button type="button" className="self-start text-xs text-fg-3 hover:text-fg-2" onClick={() => setShowPatterns(true)}>
          + Link patterns (auto-open matching links in this app)
        </button>
      )}
      {showCustomIcon ? (
        <label className="label"><span>Custom icon <span className="font-normal text-fg-3">· optional emoji or image URL (uses site favicon if blank)</span></span>
          <input className="field" maxLength={300} placeholder="💬 or https://…" value={icon} onChange={(event) => setIcon(event.target.value)} />
        </label>
      ) : (
        <button type="button" className="self-start text-xs text-fg-3 hover:text-fg-2" onClick={() => setShowCustomIcon(true)}>
          + Custom icon (uses site favicon automatically)
        </button>
      )}
      <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-fg">Keyboard shortcut</p>
          <p className="text-2xs text-fg-3">Jump straight to this site from anywhere in Helm.</p>
        </div>
        <NavShortcutRecorder
          target={shortcutKey}
          value={shortcut}
          compact
          ariaLabel={`Keyboard shortcut for ${name.trim() || "this site"}`}
          onChange={setShortcut}
        />
      </div>
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-3.5 py-3">
        <Toggle
          checked={showInTray}
          onChange={(next) => { setShowInTray(next); if (next) setPreloadOnStart(true); }}
          label="Show in status bar"
          description="Pin this app's icon and live unread alerts to the top menu bar / system tray. Never clutters ⌘Tab."
        />
        <Toggle
          checked={preloadOnStart}
          onChange={(next) => { setPreloadOnStart(next); setPreloadTouched(true); }}
          label="Load on startup (keep live in background)"
          description="Starts automatically when Helm opens so notifications and unread counts stay live right away. Turn off for non-messaging sites to save RAM."
        />
        <Toggle
          name="silentNotifications"
          checked={silentNotifications}
          onChange={(next) => { setSilentNotifications(next); setSilentTouched(true); }}
          label="Silence Helm notification sound"
          description={slackLike ? SILENT_HINT_SLACK : SILENT_HINT_DEFAULT}
        />
      </div>
      <div className="flex items-center gap-2 border-t border-line pt-4">
        {appId && (confirmDelete
          ? <button type="button" className="btn btn-danger" disabled={action.busy} onClick={() => void action.run(async () => {
            await deleteWebApp(appId);
            notify(`${initial?.name ?? "Site"} removed`);
            close();
          })}>Confirm remove</button>
          : <button type="button" className="btn btn-ghost hover:text-bad" onClick={() => setConfirmDelete(true)}><Trash2 size={13} /> Remove</button>)}
        <span className="flex-1" />
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !name.trim() || !normalized || !!parsedPatterns.error}>{appId ? "Save" : "Add site"}</button>
      </div>
    </form>
  </Modal>;
}
