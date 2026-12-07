import { useMemo, useState } from "react";
import { CircleAlert, CircleCheck, KeyRound, Link2 } from "lucide-react";
import { normalizePodUrl, parseMeshJoinCode, type DaemonSystemOutput } from "@helm/protocol";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Modal, Segmented, Spinner } from "./ui";

type Method = "code" | "manual";

/**
 * Pair this pod with another pod live: paste the other pod's join code, or its
 * URL + mesh token. The daemon adopts the mesh token, heartbeats, and syncs
 * both ways; the other pod learns this one from the heartbeat.
 */
export function AddPodModal({ close, onPaired }: { close: () => void; onPaired: (result: DaemonSystemOutput<"mesh.add_peer">) => void }) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [method, setMethod] = useState<Method>("code");
  const [code, setCode] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const preview = useMemo(() => {
    if (!code.trim()) return undefined;
    try {
      const parsed = parseMeshJoinCode(code);
      return { ok: true as const, text: `${parsed.podName ? `${parsed.podName} · ` : ""}${parsed.url}` };
    } catch (reason) {
      return { ok: false as const, text: errorText(reason) };
    }
  }, [code]);
  const urlError = useMemo(() => {
    if (!url.trim()) return undefined;
    try { normalizePodUrl(url); return undefined; } catch (reason) { return errorText(reason); }
  }, [url]);
  const ready = method === "code" ? preview?.ok === true : !!url.trim() && !urlError;

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await callSystem("mesh.add_peer", method === "code"
        ? { joinCode: code.trim() }
        : { url: normalizePodUrl(url), ...(token.trim() ? { meshToken: token.trim() } : {}) });
      onPaired(result);
      close();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return <Modal title="Add pod" description="Pair another helmd pod with this one. Tasks, agents and memory sync both ways." onClose={() => { if (!busy) close(); }} width={500}>
    <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <Segmented label="Pairing method" value={method} onChange={(value) => { setMethod(value); setError(""); }} options={[
        { value: "code", label: <><KeyRound size={12} /> Join code</> },
        { value: "manual", label: <><Link2 size={12} /> URL + mesh token</> },
      ]} />

      {method === "code" ? <div className="flex flex-col gap-2">
        <label className="label">Join code
          <textarea className="field min-h-[76px] font-mono text-xs break-all" value={code} rows={3} autoFocus spellCheck={false} autoComplete="off"
            placeholder="helm-mesh:eyJ1cmwiOiJodHRwOi8v…" onChange={(e) => { setCode(e.target.value); setError(""); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }} />
        </label>
        {preview ? <p className={preview.ok ? "flex items-center gap-1.5 text-xs text-fg-2" : "flex items-center gap-1.5 text-xs text-warn"}>
          {preview.ok ? <CircleCheck size={12} className="text-ok" /> : <CircleAlert size={12} />}<span className="truncate font-mono">{preview.text}</span></p>
          : <p className="text-xs text-fg-3">On the other pod: System → Pods → <span className="text-fg-2">Copy join code</span>, or run <code className="font-mono text-fg-2">helmd join</code> there.</p>}
      </div> : <div className="flex flex-col gap-3">
        <label className="label">Pod URL
          <input className="field font-mono text-sm" value={url} autoFocus spellCheck={false} autoComplete="off" placeholder="http://100.75.158.99:4242"
            aria-invalid={!!urlError} onChange={(e) => { setUrl(e.target.value); setError(""); }} />
        </label>
        {urlError && <p className="-mt-1.5 text-xs text-warn">{urlError}</p>}
        <label className="label">Mesh token
          <input className="field font-mono text-sm" type="password" value={token} spellCheck={false} autoComplete="off"
            placeholder="From the other pod's credentials.json" onChange={(e) => { setToken(e.target.value); setError(""); }} />
        </label>
        <p className="-mt-1.5 text-xs text-fg-3">This pod switches to that mesh token. Leave it empty if both pods already share one.</p>
      </div>}

      {error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-3 py-2 text-xs text-bad">
        <CircleAlert size={13} className="mt-px shrink-0" /><span className="min-w-0 break-words">{error}</span></div>}

      <div className="flex items-center gap-2 border-t border-line pt-4">
        {busy && <span className="flex items-center gap-2 text-xs text-fg-3"><Spinner size={12} /> Connecting and syncing…</span>}
        <button type="button" className="btn btn-ghost ml-auto" disabled={busy} onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={!ready || busy}>{busy ? <Spinner size={12} className="text-primary-ink" /> : null}{busy ? "Pairing" : "Add pod"}</button>
      </div>
    </form>
  </Modal>;
}
