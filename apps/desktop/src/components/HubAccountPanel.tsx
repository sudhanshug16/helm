import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Plus } from "lucide-react";
import { toPlainError, type DaemonSystemOutput, type HubInviteLink } from "@helm/protocol";
import { formatDate } from "../lib/automations";
import type { HubAutomationsApi } from "../lib/helm-client";
import { errorText } from "../store/useHelmStore";
import { QrCode } from "./HubJoin";
import { Panel, Pill, Spinner, useAction, useCopy } from "./ui";

export type HubAccount = DaemonSystemOutput<"hub.account">;

/** Something had this key within the last week. */
const inUse = (device: HubAccount["devices"][number]): boolean => device.kind !== "cloud" && !!device.lastUsedAt && Date.now() - Date.parse(device.lastUsedAt) < 7 * 86_400_000;

/** Settings → Helm Hub: the person's devices, a link for another one, and what was done to their account. */
export function HubAccountPanel({ api, initial, serverDown = false }: { api: HubAutomationsApi; initial?: HubAccount; serverDown?: boolean }) {
  const [account, setAccount] = useState<HubAccount | undefined>(initial);
  const [invite, setInvite] = useState<HubInviteLink>();
  const [confirming, setConfirming] = useState<string>();
  const [error, setError] = useState("");
  const inviting = useAction(), signingOut = useAction();
  const { copied, copy } = useCopy();

  const load = useCallback(async () => {
    try {
      setAccount(await api.hubAccount());
      setError("");
    } catch (reason) {
      setError(errorText(reason));
    }
  }, [api]);
  useEffect(() => { if (!initial && !serverDown) void load(); }, [initial, load, serverDown]);
  useEffect(() => {
    if (!invite) return;
    const timer = setTimeout(() => setInvite(undefined), Math.max(0, Date.parse(invite.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [invite]);

  return <Panel title="Your devices" icon={KeyRound} actions={<button type="button" className="btn h-7 px-2.5 text-xs" disabled={inviting.busy || serverDown}
    title={serverDown ? "Needs your company's server" : undefined}
    onClick={() => void inviting.run(async () => {
      try { setInvite(await api.hubInviteDevice()); } catch (reason) { return setError(errorText(reason)); }
      await load();
    })}>
    {inviting.busy ? <Spinner size={12} /> : <Plus size={12} />} Add a device</button>}>
    <div className="flex flex-col gap-3 p-4">
      <p className="text-sm text-fg-2">Every computer and phone signed in to your company appears here. Sign one out when you lose it or stop using it. Your admin sees this list, never your sign-in key.</p>
      {invite && <div className="flex flex-wrap items-center gap-4 rounded-lg border border-line bg-field/40 p-3">
        <QrCode value={invite.url} />
        <div className="flex min-w-0 flex-1 basis-60 flex-col gap-2 text-xs text-fg-2">
          <p className="text-sm">On a phone, point the camera at the code and open the link. On another computer, open the link there.</p>
          <p>It signs in one device as you, and works once, until {formatDate(invite.expiresAt)}. Do not share it.</p>
          <div className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 flex-1 truncate font-mono text-fg selectable" title={invite.url}>{invite.url}</code>
            <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" onClick={() => copy(invite.url)}><Copy size={12} />{copied ? "Copied" : "Copy"}</button>
          </div>
        </div>
      </div>}
      {!serverDown && error && (() => {
        const plain = toPlainError(error, { isHub: true });
        return <div role="alert" className="flex flex-col gap-1 text-xs">
          <p className={plain.kind === "server_away" || plain.kind === "too_slow" ? "text-warn selectable" : "text-bad selectable"}>{plain.message}</p>
          {plain.details && <details className="text-2xs text-fg-3">
            <summary className="cursor-pointer hover:text-fg-2">Details</summary>
            <p className="mt-1 break-all font-mono text-fg-3 selectable">{plain.details}</p>
          </details>}
        </div>;
      })()}
      {!account && serverDown && <p className="text-xs text-fg-3">Adding or signing out devices will be available again once the connection returns.</p>}
      {!account && !error && !serverDown && <div className="grid h-12 place-items-center"><Spinner /></div>}
      {account && <ul className="flex flex-col rounded-lg border border-line">
        {account.devices.map((device) => <li key={device.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-3 py-2 last:border-0">
          <div className="min-w-0 flex-1">
            <p className="flex min-w-0 items-center gap-1.5 text-sm text-fg"><span className="truncate">{device.label || "Unnamed"}</span>
              {device.current && <Pill tone="ok">This one</Pill>}
              {device.kind === "cloud" ? <Pill>Cloud computer</Pill> : device.deviceKind === "phone" ? <Pill tone="quiet">Phone</Pill> : device.deviceKind === "computer" ? <Pill tone="quiet">Computer</Pill> : null}</p>
            <p className="text-2xs text-fg-3">{device.lastUsedAt ? `Last used ${formatDate(device.lastUsedAt)}` : "Never used"}</p>
          </div>
          {confirming === device.id
            ? <button type="button" className="btn h-7 px-2.5 text-xs text-bad" disabled={signingOut.busy || serverDown}
                onClick={() => void signingOut.run(async () => { await api.hubSignOutDevice(device.id); setConfirming(undefined); await load(); })}>
                {signingOut.busy && <Spinner size={12} />} Sign out for good</button>
            : <button type="button" className="btn h-7 px-2.5 text-xs" disabled={serverDown} title={serverDown ? "Needs your company's server" : undefined} aria-label={`Sign out ${device.label}`} onClick={() => setConfirming(device.id)}>Sign out</button>}
          {confirming === device.id && inUse(device) && <p role="alert" className="basis-full text-xs text-warn">This computer is still active. Everything signed in with it stops, including Claude Code, Codex and <span className="font-mono">helm hub</span> in a terminal. To keep a computer that uses it, add that computer with a link of its own first.</p>}
        </li>)}
      </ul>}
      {!!account?.log.length && <details>
        <summary className="inline-flex min-h-7 cursor-pointer items-center text-xs text-fg-2">What was done to your account</summary>
        <ul className="mt-2 flex flex-col gap-1.5">
          {account.log.map((entry) => <li key={entry.seq} className="text-xs text-fg-2">
            <span className="text-fg-3 tnum">{formatDate(entry.at)}</span> · {entry.actor}: <span className="text-fg">{entry.action}</span>{entry.detail && ` (${entry.detail})`}
          </li>)}
        </ul>
      </details>}
    </div>
  </Panel>;
}
