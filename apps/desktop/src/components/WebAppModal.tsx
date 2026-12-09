import { useState, type FormEvent } from "react";
import { Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { normalizeWebAppUrl, WEB_APP_PRESETS } from "../lib/browser";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Modal, useAction } from "./ui";

/** Create / edit / delete a sidebar Web App. Rendered once by the shell from `webAppModal` in the store. */
export function WebAppModal() {
  const { webAppModal, webApps, openWebAppModal } = useHelmStore(useShallow((state) => ({
    webAppModal: state.webAppModal, webApps: state.webApps, openWebAppModal: state.openWebAppModal,
  })));
  if (!webAppModal) return null;
  const editing = webAppModal.id ? webApps.find((app) => app.id === webAppModal.id) : undefined;
  return <WebAppForm key={editing?.id ?? "new"} appId={editing?.id} initial={editing} close={() => openWebAppModal(undefined)} />;
}

function WebAppForm({ appId, initial, close }: { appId?: string; initial?: { name: string; url: string; icon?: string }; close: () => void }) {
  const { upsertWebApp, deleteWebApp, openWebApp, notify } = useHelmStore(useShallow((state) => ({
    upsertWebApp: state.upsertWebApp, deleteWebApp: state.deleteWebApp, openWebApp: state.openWebApp, notify: state.notify,
  })));
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [icon, setIcon] = useState(initial?.icon ?? "");
  const [showCustomIcon, setShowCustomIcon] = useState(!!initial?.icon);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const action = useAction();
  const normalized = normalizeWebAppUrl(url);
  const invalid = !!url.trim() && !normalized;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !normalized) return;
    void action.run(async () => {
      const app = await upsertWebApp({ ...(appId && { id: appId }), name: name.trim(), url: normalized, icon: icon.trim() || null });
      notify(`${app.name} ${appId ? "updated" : "added"}`);
      close();
      if (!appId) openWebApp(app.id);
    });
  };

  return <Modal title={appId ? "Edit web app" : "Add web app"} width={460} onClose={close}
    description="Web apps run in your pod's browser and stay signed in. Agents can use them too.">
    <form className="flex flex-col gap-4" onSubmit={submit}>
      {!appId && <div role="group" aria-label="Presets" className="flex flex-wrap gap-1.5">
        {WEB_APP_PRESETS.map((preset) => <button key={preset.name} type="button"
          className={cx("pill h-7 px-2.5 text-xs transition-colors hover:border-line-2 hover:text-fg", name === preset.name && url === preset.url && "border-line-2 bg-active text-fg")}
          onClick={() => { setName(preset.name); setUrl(preset.url); }}>{preset.name}</button>)}
        <button type="button" className="pill h-7 px-2.5 text-xs transition-colors hover:border-line-2 hover:text-fg"
          onClick={() => { setName(""); setUrl(""); document.querySelector<HTMLInputElement>("[data-webapp-name]")?.focus(); }}>Custom / Admin</button>
      </div>}
      <label className="label">Name
        <input data-webapp-name className="field" autoFocus required maxLength={60} placeholder="Slack, Admin, Gmail…" value={name}
          onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="label">URL
        <input className={cx("field font-mono text-sm", invalid && "border-bad")} required spellCheck={false} placeholder="admin.example.com" value={url}
          aria-invalid={invalid || undefined} onChange={(event) => setUrl(event.target.value)} />
        {invalid ? <span className="text-2xs font-normal text-bad">Enter an http or https address.</span>
          : normalized && normalized.replace(/\/$/, "") !== url.trim().replace(/\/$/, "") && <span className="text-2xs font-normal text-fg-3">Opens {normalized}</span>}
      </label>
      {showCustomIcon ? (
        <label className="label"><span>Custom icon <span className="font-normal text-fg-3">· optional emoji or image URL (uses site favicon if blank)</span></span>
          <input className="field" maxLength={300} placeholder="💬 or https://…" value={icon} onChange={(event) => setIcon(event.target.value)} />
        </label>
      ) : (
        <button type="button" className="self-start text-xs text-fg-3 hover:text-fg-2" onClick={() => setShowCustomIcon(true)}>
          + Custom icon (uses site favicon automatically)
        </button>
      )}
      <div className="flex items-center gap-2 border-t border-line pt-4">
        {appId && (confirmDelete
          ? <button type="button" className="btn btn-danger" disabled={action.busy} onClick={() => void action.run(async () => {
            await deleteWebApp(appId);
            notify(`${initial?.name ?? "Web app"} removed`);
            close();
          })}>Confirm remove</button>
          : <button type="button" className="btn btn-ghost hover:text-bad" onClick={() => setConfirmDelete(true)}><Trash2 size={13} /> Remove</button>)}
        <span className="flex-1" />
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !name.trim() || !normalized}>{appId ? "Save" : "Add web app"}</button>
      </div>
    </form>
  </Modal>;
}
