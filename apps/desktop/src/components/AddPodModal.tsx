import { useEffect, useMemo, useState } from "react";
import { Check, CircleAlert, CircleCheck, Copy, Eye, EyeOff, KeyRound, Laptop, Link2, QrCode as QrIcon, Smartphone } from "lucide-react";
import {
  encodePhonePairUri, normalizePodUrl, parseMeshJoinCode, parsePhonePairInput,
  type DaemonSystemOutput, type HubInviteLink, type PeerSyncProgress,
} from "@helm/protocol";
import { formatDate } from "../lib/automations";
import { syncPeerName, syncStatsText } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { QrCode } from "./HubJoin";
import { Modal, ProgressBar, Segmented, Spinner, useCopy } from "./ui";

type Method = "share" | "enter";
type Paired = DaemonSystemOutput<"mesh.add_peer">;
type JoinInfo = DaemonSystemOutput<"mesh.join_info">;

/** Live backfill status for the computer being added. */
function BackfillStatus({ progress, paired, name }: { progress?: PeerSyncProgress; paired: boolean; name: string }) {
  const moving = progress && progress.phase !== "connecting" && progress.phase !== "idle" && progress.phase !== "error";
  const headline = paired
    ? `Connected to ${name} · syncing your history`
    : moving ? `Syncing with ${name}` : "Connecting to the other computer…";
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
 * Add another computer to Helm:
 * - When connected to a company, creates a one-time company invite link with plain steps.
 * - Otherwise shows this computer's one-line code (to paste on the other computer) or lets you paste
 *   the other computer's code. Manual address + token stays tucked under Details.
 */
export function AddPodModal({
  close,
  onPaired,
  companyConnected = false,
}: {
  close: () => void;
  onPaired: (result: Paired) => void;
  companyConnected?: boolean;
}) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const notify = useHelmStore((state) => state.notify);
  const [method, setMethod] = useState<Method>("share");
  const [code, setCode] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [revealToken, setRevealToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [joinInfo, setJoinInfo] = useState<JoinInfo>();
  const [companyInvite, setCompanyInvite] = useState<HubInviteLink>();
  const [shareLoading, setShareLoading] = useState(true);
  const [shareError, setShareError] = useState("");
  const [baseline, setBaseline] = useState<PeerSyncProgress | undefined | null>(null);
  const [paired, setPaired] = useState<Paired>();
  const { copied, copy } = useCopy();

  useEffect(() => {
    let active = true;
    setShareLoading(true);
    setShareError("");
    void (async () => {
      try {
        if (companyConnected) {
          const invite = await callSystem("hub.devices.invite", {});
          if (active) setCompanyInvite(invite);
        } else {
          const info = await callSystem("mesh.join_info", {});
          if (active) setJoinInfo(info);
        }
      } catch (reason) {
        if (active) {
          // Fall back to direct join code if company invite couldn't be made right now.
          try {
            const info = await callSystem("mesh.join_info", {});
            if (active) setJoinInfo(info);
          } catch {
            if (active) setShareError(errorText(reason));
          }
        }
      } finally {
        if (active) setShareLoading(false);
      }
    })();
    return () => { active = false; };
  }, [callSystem, companyConnected]);

  const preview = useMemo(() => {
    if (!code.trim()) return undefined;
    try {
      const parsed = parsePhonePairInput(code) ?? parseMeshJoinCode(code);
      return { ok: true as const, url: parsed.url, name: parsed.podName, text: `${parsed.podName ? `${parsed.podName} · ` : ""}${parsed.url}` };
    } catch (reason) {
      return { ok: false as const, text: errorText(reason) };
    }
  }, [code]);
  const urlError = useMemo(() => {
    if (!url.trim()) return undefined;
    try { normalizePodUrl(url); return undefined; } catch (reason) { return errorText(reason); }
  }, [url]);
  const usingManual = !code.trim() && !!url.trim();
  const ready = usingManual ? !urlError : preview?.ok === true;
  const target = paired?.peerUrl ?? (usingManual ? (!urlError ? normalizePodUrl(url) : undefined) : (preview?.ok ? preview.url : undefined));
  const stored = useHelmStore((state) => (target ? state.syncProgress[target] : undefined));
  const progress = stored && baseline !== null && stored !== baseline ? stored : undefined;
  const name = paired?.podName ?? progress?.peerName ?? (preview?.ok ? preview.name : undefined) ?? (progress ? syncPeerName(progress) : target ?? "computer");

  useEffect(() => {
    if (!paired || !progress) return;
    if (progress.phase === "idle") {
      notify(`Finished syncing with ${name}`);
      close();
    } else if (progress.phase === "error") {
      setError(`Connected, but syncing paused: ${progress.error ?? "try again in a moment"}. It will retry automatically.`);
    }
  }, [paired, progress, name, notify, close]);

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    setBaseline(target ? useHelmStore.getState().syncProgress[target] : undefined);
    try {
      const parsedCode = !usingManual ? parsePhonePairInput(code) : undefined;
      const result = await callSystem("mesh.add_peer", usingManual
        ? { url: normalizePodUrl(url), ...(token.trim() ? { meshToken: token.trim() } : {}) }
        : parsedCode
          ? { url: parsedCode.url, meshToken: parsedCode.meshToken }
          : { joinCode: code.trim() });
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
    return <Modal title="Add a computer" description="Connected. Your chats, work, and memory are syncing in the background." onClose={close} width={500}>
      <div className="flex flex-col gap-4">
        <BackfillStatus progress={progress} paired name={name} />
        {error && <p role="alert" className="text-xs text-warn">{error}</p>}
        <div className="flex items-center gap-2 border-t border-line pt-4">
          <button type="button" className="btn btn-primary ml-auto" autoFocus onClick={close}>Continue in background</button>
        </div>
      </div>
    </Modal>;
  }

  const shareValue = companyInvite?.url ?? joinInfo?.joinCode ?? "";

  return <Modal title="Add a computer" description="Use Helm on another laptop or desktop. Your chats, work, and memory stay in sync." onClose={() => { if (!busy) close(); }} width={520}>
    <div className="flex flex-col gap-4">
      <Segmented label="How to connect" value={method} onChange={(value) => { setMethod(value); setError(""); }} options={[
        { value: "share", label: <><Laptop size={12} /> {companyInvite ? "Company invite link" : "Share a code"}</> },
        { value: "enter", label: <><KeyRound size={12} /> Enter a code</> },
      ]} />

      {method === "share" ? (
        <div className="flex flex-col gap-3">
          {shareLoading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-fg-3"><Spinner size={13} /> Preparing link…</div>
          ) : shareError && !shareValue ? (
            <p role="alert" className="text-xs text-bad">{shareError}</p>
          ) : companyInvite ? (
            <>
              <ol className="list-decimal space-y-1 pl-4 text-xs text-fg-2">
                <li>Copy this one-time company link and open it on your other computer.</li>
                <li>Helm will sign that computer into your company account and sync automatically.</li>
              </ol>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={companyInvite.url}>{companyInvite.url}</code>
                <button type="button" className="btn btn-primary h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(companyInvite.url)}>
                  {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy link"}
                </button>
              </div>
              <p className="text-2xs text-fg-3">Works once, until {formatDate(companyInvite.expiresAt)}. Do not share it with anyone else.</p>
            </>
          ) : joinInfo ? (
            <>
              <ol className="list-decimal space-y-1 pl-4 text-xs text-fg-2">
                <li>Open Helm on your other computer.</li>
                <li>Go to <span className="font-medium text-fg">Settings › Computers › Add a computer</span> and choose <span className="font-medium text-fg">Enter a code</span>.</li>
                <li>Paste the code below.</li>
              </ol>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={joinInfo.joinCode}>{joinInfo.joinCode}</code>
                <button type="button" className="btn btn-primary h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(joinInfo.joinCode)}>
                  {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy code"}
                </button>
              </div>
              {joinInfo.warning && (
                <p className="text-xs text-warn">Both computers need to reach each other over the same network or VPN to sync directly.</p>
              )}
              <details className="text-2xs text-fg-3">
                <summary className="cursor-pointer hover:text-fg-2">Details</summary>
                <p className="mt-1 font-mono text-fg-3">Address: {joinInfo.advertiseUrl}</p>
                {joinInfo.warning && <p className="mt-1 text-fg-3">{joinInfo.warning}</p>}
              </details>
            </>
          ) : null}
          <div className="flex items-center justify-end border-t border-line pt-4">
            <button type="button" className="btn" onClick={close}>Done</button>
          </div>
        </div>
      ) : (
        <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <div className="flex flex-col gap-2">
            <label className="label">Code from your other computer
              <textarea className="field min-h-[76px] font-mono text-xs break-all" value={code} rows={3} autoFocus spellCheck={false} autoComplete="off"
                placeholder="Paste the code from Settings › Computers › Add a computer" disabled={busy} onChange={(e) => { setCode(e.target.value); setError(""); }}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }} />
            </label>
            {preview ? (
              <p className={preview.ok ? "flex items-center gap-1.5 text-xs text-fg-2" : "flex items-center gap-1.5 text-xs text-warn"}>
                {preview.ok ? <CircleCheck size={12} className="text-ok" /> : <CircleAlert size={12} />}
                <span className="truncate">{preview.text}</span>
              </p>
            ) : (
              <p className="text-xs text-fg-3">On your other computer, open <span className="text-fg-2">Settings › Computers › Add a computer</span> and copy its code.</p>
            )}
          </div>

          <details className="rounded-lg border border-line bg-field/40 px-3 py-2 text-xs">
            <summary className="cursor-pointer font-medium text-fg-2">Connect by address (Details)</summary>
            <div className="mt-3 flex flex-col gap-3">
              <label className="label">Computer address
                <input className="field font-mono text-sm" value={url} spellCheck={false} autoComplete="off" placeholder="http://100.75.158.99:4242"
                  aria-invalid={!!urlError} disabled={busy} onChange={(e) => { setUrl(e.target.value); setError(""); }} />
              </label>
              {urlError && <p className="-mt-1.5 text-xs text-warn">{urlError}</p>}
              <label className="label">Access token
                <div className="relative">
                  <input className="field pr-9 font-mono text-sm" type={revealToken ? "text" : "password"} value={token} spellCheck={false} autoComplete="off" disabled={busy}
                    placeholder="Optional if both computers share a token" onChange={(e) => { setToken(e.target.value); setError(""); }} />
                  <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
                    aria-label={revealToken ? "Hide access token" : "Show access token"} title={revealToken ? "Hide" : "Show"}
                    onClick={() => setRevealToken((v) => !v)}>{revealToken ? <EyeOff size={13} /> : <Eye size={13} />}</button>
                </div>
              </label>
            </div>
          </details>

          {busy && <BackfillStatus progress={progress} paired={false} name={name} />}

          {error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-3 py-2 text-xs text-bad">
            <CircleAlert size={13} className="mt-px shrink-0" /><span className="min-w-0 break-words">{error}</span></div>}

          <div className="flex items-center gap-2 border-t border-line pt-4">
            <button type="button" className="btn btn-ghost ml-auto" disabled={busy} onClick={close}>Cancel</button>
            <button className="btn btn-primary" disabled={!ready || busy}>{busy ? <Spinner size={12} className="text-primary-ink" /> : null}{busy ? "Connecting" : "Add computer"}</button>
          </div>
        </form>
      )}
    </div>
  </Modal>;
}

/**
 * Connect a phone to this computer by scanning a QR code or opening a link — zero terminal commands.
 * Uses a one-time company invite link when connected to a company, else a direct `helm://pair?code=…` QR code.
 */
export function AddPhoneModal({ close, companyConnected = false }: { close: () => void; companyConnected?: boolean }) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [companyInvite, setCompanyInvite] = useState<HubInviteLink>();
  const [joinInfo, setJoinInfo] = useState<JoinInfo>();
  const { copied, copy } = useCopy();

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        if (companyConnected) {
          const invite = await callSystem("hub.devices.invite", {});
          if (active) setCompanyInvite(invite);
        } else {
          const info = await callSystem("mesh.join_info", {});
          if (active) setJoinInfo(info);
        }
      } catch (reason) {
        if (active) {
          try {
            const info = await callSystem("mesh.join_info", {});
            if (active) setJoinInfo(info);
          } catch {
            if (active) setError(errorText(reason));
          }
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [callSystem, companyConnected]);

  const qrValue = useMemo(() => {
    if (companyInvite) return companyInvite.url;
    if (joinInfo) {
      return encodePhonePairUri({
        url: joinInfo.advertiseUrl,
        meshToken: joinInfo.meshToken,
        podName: joinInfo.podName,
      });
    }
    return "";
  }, [companyInvite, joinInfo]);

  return <Modal title="Add phone" description="Scan this QR code with your phone, or send the link to your phone and open it in Helm." onClose={close} width={520}>
    <div className="flex flex-col gap-4" data-add-phone-modal>
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-xs text-fg-3">
          <Spinner size={14} /> Preparing QR code…
        </div>
      ) : error && !qrValue ? (
        <p role="alert" className="text-xs text-bad">{error}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-5">
          <div className="rounded-xl border border-line bg-white p-2 shadow-sm">
            <QrCode value={qrValue} />
          </div>
          <div className="flex min-w-0 flex-1 basis-52 flex-col gap-2.5 text-xs text-fg-2">
            <p className="flex items-center gap-1.5 text-sm font-medium text-fg">
              <Smartphone size={14} className="text-fg-3" />
              {companyInvite ? "Scan with your phone's camera" : "Scan in Helm on your phone"}
            </p>
            <ol className="list-decimal space-y-1 pl-4">
              {companyInvite ? (
                <>
                  <li>Point your phone&apos;s camera at the QR code and tap the link.</li>
                  <li>Helm opens and signs your phone into your company account.</li>
                </>
              ) : (
                <>
                  <li>Open Helm on your phone and tap <span className="font-medium text-fg">Connect a computer</span>.</li>
                  <li>Tap <span className="font-medium text-fg">Scan QR code</span>, or paste the link below.</li>
                </>
              )}
            </ol>
            {companyInvite ? (
              <p className="text-2xs text-fg-3">Works once, until {formatDate(companyInvite.expiresAt)}. Do not share it.</p>
            ) : joinInfo && !joinInfo.reachable ? (
              <p className="text-2xs text-warn">Keep your phone and this computer on the same Wi-Fi or VPN so they can reach each other.</p>
            ) : null}
          </div>
        </div>
      )}

      {qrValue && (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
          <Link2 size={13} className="shrink-0 text-fg-3" />
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={qrValue}>{qrValue}</code>
          <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(qrValue)}>
            {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />} {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      )}

      {joinInfo && !companyInvite && (
        <details className="text-2xs text-fg-3">
          <summary className="cursor-pointer hover:text-fg-2">Details</summary>
          <p className="mt-1 font-mono text-fg-3">Computer address: {joinInfo.advertiseUrl}</p>
          {joinInfo.warning && <p className="mt-1 text-fg-3">{joinInfo.warning}</p>}
        </details>
      )}

      <div className="flex items-center justify-end border-t border-line pt-3">
        <button type="button" className="btn btn-primary" onClick={close}>Done</button>
      </div>
    </div>
  </Modal>;
}

export { QrIcon };
