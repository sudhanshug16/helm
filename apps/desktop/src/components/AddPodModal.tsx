import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleAlert, CircleCheck, Copy, Eye, EyeOff, KeyRound, Laptop, Link2, QrCode as QrIcon, RefreshCw, Smartphone } from "lucide-react";
import {
  normalizePodUrl, parsePairCode, parsePhonePairInput,
  type DaemonSystemOutput, type HubInviteLink, type PeerSyncProgress,
} from "@helm/protocol";
import { formatDate } from "../lib/automations";
import { syncPeerName, syncStatsText } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { QrCode } from "./HubJoin";
import { Modal, ProgressBar, Segmented, Spinner, useCopy } from "./ui";

type Method = "share" | "enter";
type Paired = DaemonSystemOutput<"mesh.add_peer">;
type PairTicket = DaemonSystemOutput<"mesh.ticket.create">;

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
 * Manages one short-lived, single-use pairing ticket for a dialog:
 * - Created when the dialog opens (valid 10 minutes, works once).
 * - Polls `mesh.ticket.status` so the dialog announces `"<Device> is connected"` as soon as it is used.
 * - Cancels the ticket via `mesh.ticket.cancel` when the dialog closes before it is used.
 */
function usePairingTicket({
  kind,
  companyConnected,
  enabled,
  onConnected,
}: {
  kind: "phone" | "computer";
  companyConnected: boolean;
  enabled: boolean;
  onConnected?: (deviceName: string) => void;
}) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const [companyInvite, setCompanyInvite] = useState<HubInviteLink>();
  const [ticket, setTicket] = useState<PairTicket>();
  const [connectedDevice, setConnectedDevice] = useState<string>();
  const [expired, setExpired] = useState(false);
  const [nonce, setNonce] = useState(0);

  const activeTicketIdRef = useRef<string | undefined>(undefined);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const cancelActive = useCallback(() => {
    const id = activeTicketIdRef.current;
    if (!id) return;
    activeTicketIdRef.current = undefined;
    void callSystem("mesh.ticket.cancel", { ticketId: id }).catch(() => {});
  }, [callSystem]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setLoading(true);
    setError("");
    setExpired(false);
    setConnectedDevice(undefined);
    setCompanyInvite(undefined);
    setTicket(undefined);

    void (async () => {
      try {
        if (companyConnected) {
          const invite = await callSystem("hub.devices.invite", {});
          if (active) setCompanyInvite(invite);
        } else {
          const created = await callSystem("mesh.ticket.create", { kind });
          if (active) {
            activeTicketIdRef.current = created.ticketId;
            setTicket(created);
          } else {
            void callSystem("mesh.ticket.cancel", { ticketId: created.ticketId }).catch(() => {});
          }
        }
      } catch (reason) {
        if (active && companyConnected) {
          try {
            const created = await callSystem("mesh.ticket.create", { kind });
            if (active) {
              activeTicketIdRef.current = created.ticketId;
              setTicket(created);
            } else {
              void callSystem("mesh.ticket.cancel", { ticketId: created.ticketId }).catch(() => {});
            }
          } catch {
            if (active) setError(errorText(reason));
          }
        } else if (active) {
          setError(errorText(reason));
        }
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
      cancelActive();
    };
  }, [callSystem, cancelActive, companyConnected, enabled, kind, nonce]);

  useEffect(() => {
    if (!ticket || connectedDevice || expired) return;
    let stopped = false;
    const check = async () => {
      try {
        const res = await callSystem("mesh.ticket.status", { ticketId: ticket.ticketId });
        if (stopped) return;
        if (res.status === "used") {
          activeTicketIdRef.current = undefined;
          const name = res.deviceName || (kind === "phone" ? "Phone" : "Computer");
          setConnectedDevice(name);
          onConnectedRef.current?.(name);
        } else if (res.status === "expired") {
          activeTicketIdRef.current = undefined;
          setExpired(true);
        }
      } catch {
        // Ignore transient poll errors while waiting
      }
    };
    const timer = setInterval(() => void check(), 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [callSystem, connectedDevice, expired, kind, ticket]);

  const regenerate = useCallback(() => {
    cancelActive();
    setNonce((n) => n + 1);
  }, [cancelActive]);

  return { loading, error, companyInvite, ticket, connectedDevice, expired, regenerate, cancelActive };
}

/**
 * Add another computer to Helm:
 * - When connected to a company, creates a one-time company invite link with plain steps.
 * - Otherwise creates a one-time pairing code (valid 10 minutes, single use) or lets you paste
 *   the other computer's one-time code. Manual address + token stays tucked under Details.
 */
export function AddPodModal({
  close,
  onPaired,
  onConnected,
  companyConnected = false,
}: {
  close: () => void;
  onPaired: (result: Paired) => void;
  onConnected?: (deviceName: string) => void;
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
  const [baseline, setBaseline] = useState<PeerSyncProgress | undefined | null>(null);
  const [paired, setPaired] = useState<Paired>();
  const { copied, copy } = useCopy();

  const share = usePairingTicket({
    kind: "computer",
    companyConnected,
    enabled: !paired,
    onConnected,
  });

  const handleClose = useCallback(() => {
    if (busy) return;
    share.cancelActive();
    close();
  }, [busy, close, share]);

  const preview = useMemo(() => {
    if (!code.trim()) return undefined;
    try {
      const parsed = parsePhonePairInput(code) ?? parsePairCode(code);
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
      const result = await callSystem("mesh.add_peer", usingManual
        ? { url: normalizePodUrl(url), ...(token.trim() ? { meshToken: token.trim() } : {}) }
        : { pairCode: code.trim() });
      share.cancelActive();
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

  const shareValue = share.companyInvite?.url ?? share.ticket?.code ?? "";

  return <Modal title="Add a computer" description="Use Helm on another laptop or desktop. Your chats, work, and memory stay in sync." onClose={handleClose} width={520}>
    <div className="flex flex-col gap-4">
      <Segmented label="How to connect" value={method} onChange={(value) => { setMethod(value); setError(""); }} options={[
        { value: "share", label: <><Laptop size={12} /> {share.companyInvite ? "Company invite link" : "Share a code"}</> },
        { value: "enter", label: <><KeyRound size={12} /> Enter a code</> },
      ]} />

      {method === "share" ? (
        <div className="flex flex-col gap-3">
          {share.connectedDevice ? (
            <div role="status" className="flex flex-col items-center gap-2.5 rounded-xl border border-ok/30 bg-ok-soft px-4 py-6 text-center">
              <CircleCheck size={28} className="text-ok" />
              <p className="text-sm font-semibold text-fg">{share.connectedDevice} is connected</p>
              <p className="text-xs text-fg-2">This one-time code has been used and cannot be used again.</p>
            </div>
          ) : share.expired ? (
            <div role="status" className="flex flex-col items-center gap-3 rounded-xl border border-line bg-field px-4 py-6 text-center">
              <p className="text-sm font-medium text-fg">This code expired after 10 minutes.</p>
              <button type="button" className="btn btn-primary h-8 px-3 text-xs" onClick={share.regenerate}>
                <RefreshCw size={12} /> Make a new code
              </button>
            </div>
          ) : share.loading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-fg-3"><Spinner size={13} /> Preparing one-time code…</div>
          ) : share.error && !shareValue ? (
            <p role="alert" className="text-xs text-bad">{share.error}</p>
          ) : share.companyInvite ? (
            <>
              <ol className="list-decimal space-y-1 pl-4 text-xs text-fg-2">
                <li>Copy this one-time company link and open it on your other computer.</li>
                <li>Helm will sign that computer into your company account and sync automatically.</li>
              </ol>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={share.companyInvite.url}>{share.companyInvite.url}</code>
                <button type="button" className="btn btn-primary h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(share.companyInvite!.url)}>
                  {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy link"}
                </button>
              </div>
              <p className="text-2xs text-fg-3">Works once, until {formatDate(share.companyInvite.expiresAt)}. Do not share it with anyone else.</p>
            </>
          ) : share.ticket ? (
            <>
              <ol className="list-decimal space-y-1 pl-4 text-xs text-fg-2">
                <li>Open Helm on your other computer.</li>
                <li>Go to <span className="font-medium text-fg">Settings › Computers › Add a computer</span> and choose <span className="font-medium text-fg">Enter a code</span>.</li>
                <li>Paste the code below.</li>
              </ol>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={share.ticket.code}>{share.ticket.code}</code>
                <button type="button" className="btn btn-primary h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(share.ticket!.code)}>
                  {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy code"}
                </button>
              </div>
              <p className="text-2xs text-fg-3">Works once, for 10 minutes. Closing this window cancels the code.</p>
              {share.ticket.warning && (
                <p className="text-xs text-warn">Both computers need to reach each other over the same network or VPN to sync directly.</p>
              )}
              <details className="text-2xs text-fg-3">
                <summary className="cursor-pointer hover:text-fg-2">Details</summary>
                <p className="mt-1 font-mono text-fg-3">Address: {share.ticket.advertiseUrl}</p>
                {share.ticket.warning && <p className="mt-1 text-fg-3">{share.ticket.warning}</p>}
              </details>
            </>
          ) : null}
          <div className="flex items-center justify-end border-t border-line pt-4">
            <button type="button" className="btn" onClick={handleClose}>Done</button>
          </div>
        </div>
      ) : (
        <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <div className="flex flex-col gap-2">
            <label className="label">Code from your other computer
              <textarea className="field min-h-[76px] font-mono text-xs break-all" value={code} rows={3} autoFocus spellCheck={false} autoComplete="off"
                placeholder="Paste the one-time code from Settings › Computers › Add a computer" disabled={busy} onChange={(e) => { setCode(e.target.value); setError(""); }}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }} />
            </label>
            {preview ? (
              <p className={preview.ok ? "flex items-center gap-1.5 text-xs text-fg-2" : "flex items-center gap-1.5 text-xs text-warn"}>
                {preview.ok ? <CircleCheck size={12} className="text-ok" /> : <CircleAlert size={12} />}
                <span className="truncate">{preview.text}</span>
              </p>
            ) : (
              <p className="text-xs text-fg-3">On your other computer, open <span className="text-fg-2">Settings › Computers › Add a computer</span> and copy its one-time code.</p>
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
            <button type="button" className="btn btn-ghost ml-auto" disabled={busy} onClick={handleClose}>Cancel</button>
            <button className="btn btn-primary" disabled={!ready || busy}>{busy ? <Spinner size={12} className="text-primary-ink" /> : null}{busy ? "Connecting" : "Add computer"}</button>
          </div>
        </form>
      )}
    </div>
  </Modal>;
}

/**
 * Connect a phone to this computer by scanning a one-time QR code or opening a link — zero terminal commands.
 * Creates a short-lived one-time pairing ticket (10 min, single use), shows "<Device> is connected" when redeemed,
 * and cancels the ticket if the dialog is closed before use.
 */
export function AddPhoneModal({
  close,
  onConnected,
  companyConnected = false,
}: {
  close: () => void;
  onConnected?: (deviceName: string) => void;
  companyConnected?: boolean;
}) {
  const { copied, copy } = useCopy();
  const share = usePairingTicket({
    kind: "phone",
    companyConnected,
    enabled: true,
    onConnected,
  });

  const handleClose = useCallback(() => {
    share.cancelActive();
    close();
  }, [close, share]);

  const qrValue = share.companyInvite?.url ?? share.ticket?.uri ?? "";

  return <Modal title="Add phone" description="Scan this QR code with your phone, or send the link to your phone and open it in Helm." onClose={handleClose} width={520}>
    <div className="flex flex-col gap-4" data-add-phone-modal>
      {share.connectedDevice ? (
        <div role="status" data-phone-connected className="flex flex-col items-center gap-2.5 rounded-xl border border-ok/30 bg-ok-soft px-4 py-7 text-center">
          <CircleCheck size={30} className="text-ok" />
          <p className="text-base font-semibold text-fg">{share.connectedDevice} is connected</p>
          <p className="text-xs text-fg-2">You can remove it anytime in Settings › Computers.</p>
        </div>
      ) : share.expired ? (
        <div role="status" className="flex flex-col items-center gap-3 rounded-xl border border-line bg-field px-4 py-7 text-center">
          <p className="text-sm font-medium text-fg">This code expired after 10 minutes.</p>
          <button type="button" className="btn btn-primary h-8 px-3 text-xs" onClick={share.regenerate}>
            <RefreshCw size={12} /> Make a new code
          </button>
        </div>
      ) : share.loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-xs text-fg-3">
          <Spinner size={14} /> Preparing one-time QR code…
        </div>
      ) : share.error && !qrValue ? (
        <p role="alert" className="text-xs text-bad">{share.error}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-5">
          <div className="rounded-xl border border-line bg-white p-2 shadow-sm">
            <QrCode value={qrValue} />
          </div>
          <div className="flex min-w-0 flex-1 basis-52 flex-col gap-2.5 text-xs text-fg-2">
            <p className="flex items-center gap-1.5 text-sm font-medium text-fg">
              <Smartphone size={14} className="text-fg-3" />
              {share.companyInvite ? "Scan with your phone's camera" : "Scan in Helm on your phone"}
            </p>
            <ol className="list-decimal space-y-1 pl-4">
              {share.companyInvite ? (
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
            {share.companyInvite ? (
              <p className="text-2xs text-fg-3">Works once, until {formatDate(share.companyInvite.expiresAt)}. Do not share it.</p>
            ) : (
              <p className="text-2xs font-medium text-fg-2">Works once, for 10 minutes. Closing this window cancels the code.</p>
            )}
            {share.ticket && !share.ticket.reachable && !share.companyInvite && (
              <p className="text-2xs text-warn">Keep your phone and this computer on the same Wi-Fi or VPN so they can reach each other.</p>
            )}
          </div>
        </div>
      )}

      {qrValue && !share.connectedDevice && !share.expired && (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
          <Link2 size={13} className="shrink-0 text-fg-3" />
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={qrValue}>{qrValue}</code>
          <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(qrValue)}>
            {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />} {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      )}

      {share.ticket && !share.companyInvite && !share.connectedDevice && (
        <details className="text-2xs text-fg-3">
          <summary className="cursor-pointer hover:text-fg-2">Details</summary>
          <p className="mt-1 font-mono text-fg-3">Computer address: {share.ticket.advertiseUrl}</p>
          {share.ticket.warning && <p className="mt-1 text-fg-3">{share.ticket.warning}</p>}
        </details>
      )}

      <div className="flex items-center justify-end border-t border-line pt-3">
        <button type="button" className="btn btn-primary" onClick={handleClose}>Done</button>
      </div>
    </div>
  </Modal>;
}

export { QrIcon };
