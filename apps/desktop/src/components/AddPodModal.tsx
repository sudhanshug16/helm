import { useEffect, useMemo, useState } from "react";
import { CircleAlert, CircleCheck, Eye, EyeOff, KeyRound, Link2 } from "lucide-react";
import { normalizePodUrl, parseMeshJoinCode, type DaemonSystemOutput, type PeerSyncProgress } from "@helm/protocol";
import { syncPeerName, syncStatsText } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Modal, ProgressBar, Segmented, Spinner } from "./ui";

type Method = "code" | "manual";
type Paired = DaemonSystemOutput<"mesh.add_peer">;

/** Live backfill status for the pod being added. */
function BackfillStatus({ progress, paired, name }: { progress?: PeerSyncProgress; paired: boolean; name: string }) {
  const moving = progress && progress.phase !== "connecting" && progress.phase !== "idle" && progress.phase !== "error";
  const headline = paired
    ? `Paired with ${name} · backfilling history`
    : moving ? `Syncing with ${name}` : "Connecting and verifying the mesh token…";
  return <div className="flex flex-col gap-2 rounded-lg border border-line bg-field px-3 py-2.5" aria-live="polite">
    <p className="flex items-center gap-2 text-xs text-fg-2">
      {paired ? <CircleCheck size={12} className="shrink-0 text-ok" /> : <Spinner size={12} />}
      <span className="min-w-0 flex-1 truncate">{headline}</span>
      {moving && progress.percent !== undefined && <span className="tnum font-medium text-fg">{Math.floor(progress.percent)}%</span>}
    </p>
    <ProgressBar percent={moving ? progress.percent : undefined} label={headline} />
    {moving && <p className="text-2xs text-fg-3 tnum">{syncStatsText(progress)}</p>}
  </div>;
}

/**
 * Pair this pod with another pod live: paste the other pod's join code, or its
 * URL + mesh token. The daemon adopts the mesh token, heartbeats, and starts
 * the chunked backfill both ways; a large mesh keeps syncing after the RPC
 * returns, so the modal follows `mesh.sync.progress` until it lands.
 */
export function AddPodModal({ close, onPaired }: { close: () => void; onPaired: (result: Paired) => void }) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const notify = useHelmStore((state) => state.notify);
  const [method, setMethod] = useState<Method>("code");
  const [code, setCode] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [revealToken, setRevealToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** The target's progress entry when this attempt started (`null` = not started). */
  const [baseline, setBaseline] = useState<PeerSyncProgress | undefined | null>(null);
  const [paired, setPaired] = useState<Paired>();

  const preview = useMemo(() => {
    if (!code.trim()) return undefined;
    try {
      const parsed = parseMeshJoinCode(code);
      return { ok: true as const, url: parsed.url, name: parsed.podName, text: `${parsed.podName ? `${parsed.podName} · ` : ""}${parsed.url}` };
    } catch (reason) {
      return { ok: false as const, text: errorText(reason) };
    }
  }, [code]);
  const urlError = useMemo(() => {
    if (!url.trim()) return undefined;
    try { normalizePodUrl(url); return undefined; } catch (reason) { return errorText(reason); }
  }, [url]);
  const ready = method === "code" ? preview?.ok === true : !!url.trim() && !urlError;
  const target = paired?.peerUrl ?? (method === "code" ? (preview?.ok ? preview.url : undefined) : (!urlError && url.trim() ? normalizePodUrl(url) : undefined));
  const stored = useHelmStore((state) => (target ? state.syncProgress[target] : undefined));
  // Only progress from this pairing attempt (a new frame since submit), never a stale entry; no clock comparison needed.
  const progress = stored && baseline !== null && stored !== baseline ? stored : undefined;
  const name = paired?.podName ?? progress?.peerName ?? (preview?.ok ? preview.name : undefined) ?? (progress ? syncPeerName(progress) : target ?? "pod");

  useEffect(() => {
    if (!paired || !progress) return;
    if (progress.phase === "idle") {
      notify(`Backfill from ${name} complete · ${new Intl.NumberFormat("en-US").format(progress.appliedOps + progress.pushedOps)} ops`);
      close();
    } else if (progress.phase === "error") {
      setError(`Paired, but the backfill stopped: ${progress.error ?? "unknown error"}. It retries on the next sync.`);
    }
  }, [paired, progress, name, notify, close]);

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    setBaseline(target ? useHelmStore.getState().syncProgress[target] : undefined);
    try {
      const result = await callSystem("mesh.add_peer", method === "code"
        ? { joinCode: code.trim() }
        : { url: normalizePodUrl(url), ...(token.trim() ? { meshToken: token.trim() } : {}) });
      onPaired(result);
      if (result.syncing) setPaired(result);
      else close();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  if (paired) {
    return <Modal title="Add pod" description="Paired. History keeps syncing in chunks; you can close this and watch it under Pods & Mesh." onClose={close} width={500}>
      <div className="flex flex-col gap-4">
        <BackfillStatus progress={progress} paired name={name} />
        {error && <p role="alert" className="text-xs text-warn">{error}</p>}
        <div className="flex items-center gap-2 border-t border-line pt-4">
          <button type="button" className="btn btn-primary ml-auto" autoFocus onClick={close}>Continue in background</button>
        </div>
      </div>
    </Modal>;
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
            placeholder="helm-mesh:eyJ1cmwiOiJodHRwOi8v…" disabled={busy} onChange={(e) => { setCode(e.target.value); setError(""); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }} />
        </label>
        {preview ? <p className={preview.ok ? "flex items-center gap-1.5 text-xs text-fg-2" : "flex items-center gap-1.5 text-xs text-warn"}>
          {preview.ok ? <CircleCheck size={12} className="text-ok" /> : <CircleAlert size={12} />}<span className="truncate font-mono">{preview.text}</span></p>
          : <p className="text-xs text-fg-3">On the other pod: Settings → Pods &amp; Mesh → <span className="text-fg-2">Copy join code</span>, or run <code className="font-mono text-fg-2">helmd join</code> there.</p>}
      </div> : <div className="flex flex-col gap-3">
        <label className="label">Pod URL
          <input className="field font-mono text-sm" value={url} autoFocus spellCheck={false} autoComplete="off" placeholder="http://100.75.158.99:4242"
            aria-invalid={!!urlError} disabled={busy} onChange={(e) => { setUrl(e.target.value); setError(""); }} />
        </label>
        {urlError && <p className="-mt-1.5 text-xs text-warn">{urlError}</p>}
        <label className="label">Mesh token
          <div className="relative">
            <input className="field pr-9 font-mono text-sm" type={revealToken ? "text" : "password"} value={token} spellCheck={false} autoComplete="off" disabled={busy}
              placeholder="From the other pod's credentials.json" onChange={(e) => { setToken(e.target.value); setError(""); }} />
            <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
              aria-label={revealToken ? "Hide mesh token" : "Show mesh token"} title={revealToken ? "Hide" : "Show"}
              onClick={() => setRevealToken((v) => !v)}>{revealToken ? <EyeOff size={13} /> : <Eye size={13} />}</button>
          </div>
        </label>
        <p className="-mt-1.5 text-xs text-fg-3">This pod switches to that mesh token. Leave it empty if both pods already share one.</p>
      </div>}

      {busy && <BackfillStatus progress={progress} paired={false} name={name} />}

      {error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-3 py-2 text-xs text-bad">
        <CircleAlert size={13} className="mt-px shrink-0" /><span className="min-w-0 break-words">{error}</span></div>}

      <div className="flex items-center gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost ml-auto" disabled={busy} onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={!ready || busy}>{busy ? <Spinner size={12} className="text-primary-ink" /> : null}{busy ? "Pairing" : "Add pod"}</button>
      </div>
    </form>
  </Modal>;
}
