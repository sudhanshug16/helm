import { useEffect, useMemo, useState } from "react";
import { Check, Copy, LogIn, Smartphone } from "lucide-react";
import type { DaemonSystemOutput, HubDeviceLink, HubMasterTemplate, HubStatus, HubTemplateChecklistItem } from "@helm/protocol";
import { encode } from "uqr";
import type { HubAutomationsApi } from "../lib/helm-client";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Spinner, useAction, useCopy } from "./ui";

type Invite = DaemonSystemOutput<"hub.invite">;
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/**
 * Joining a Hub with the link someone was sent. A link opened from a web page only fills this in: Helm sends this
 * computer's chats and secrets to the Hub it joins, so a person has to say yes to its address first.
 */
export function JoinHubPanel({ api, status, onJoined }: { api: HubAutomationsApi; status?: HubStatus; onJoined: (status: HubStatus) => void }) {
  const opened = useHelmStore((state) => state.hubJoinLink);
  const notify = useHelmStore((state) => state.notify);
  const [link, setLink] = useState("");
  const [invite, setInvite] = useState<Invite>();
  const [error, setError] = useState("");
  const reading = useAction();
  const joining = useAction();

  const read = (value: string) => reading.run(async () => {
    setError("");
    setInvite(undefined);
    setLink(value);
    try { setInvite(await api.hubInvite(value)); } catch (reason) { setError(errorText(reason)); }
  });
  useEffect(() => { if (opened) void read(opened); }, [opened]);

  function cancel() {
    useHelmStore.setState({ hubJoinLink: undefined });
    setInvite(undefined);
    setLink("");
    setError("");
  }

  async function join() {
    if (!invite) return;
    setError("");
    try {
      const next = await api.hubJoin(link);
      cancel();
      notify(next.connected ? `Joined ${invite.hubName}` : `Joined ${invite.hubName}, but it does not answer yet`);
      onJoined(next);
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  if (status?.configured && !opened) return null;
  // The daemon refuses a link of someone else on the same Hub. If one gets this far, it must not look harmless.
  const was = status?.identity?.email;
  const moves = status?.configured && invite && (hostOf(status.url) !== hostOf(invite.hubUrl) || (!!was && was.toLowerCase() !== invite.email.toLowerCase()));
  return <Panel title="Join your company" icon={LogIn}>
    <div className="flex flex-col gap-3 p-4">
      {invite ? <>
        <p className="text-sm text-fg">Join <span className="font-semibold">{invite.hubName}</span> at <span className="font-mono">{hostOf(invite.hubUrl)}</span> as {invite.name || invite.email}{invite.name && <span className="text-fg-3"> ({invite.email})</span>}?</p>
        <p className="text-xs text-fg-2">Helm keeps your chats, tasks, files and secrets in sync through this Hub. Join only if you know this address.</p>
        {moves && <p className="text-xs text-warn">This computer leaves {hostOf(status.url)}{was && `, where you are ${was}`}. Everything in this Helm goes to {invite.email}.</p>}
        <div className="flex gap-2">
          <button type="button" className="btn btn-primary" disabled={joining.busy} onClick={() => void joining.run(join)}>{joining.busy && <Spinner size={12} className="text-primary-ink" />} Join</button>
          <button type="button" className="btn" disabled={joining.busy} onClick={cancel}>Cancel</button>
        </div>
      </> : <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void read(link.trim()); }}>
        <label className="label min-w-0 flex-1">Invite link
          <input className="field font-mono text-sm" name="hubInviteLink" value={link} placeholder="https://hub.example.com/join/…" spellCheck={false} autoComplete="off" onChange={(event) => setLink(event.target.value)} />
        </label>
        <button type="submit" className="btn btn-primary" disabled={reading.busy || !link.trim()}>{reading.busy && <Spinner size={12} className="text-primary-ink" />} Continue</button>
        {opened && <button type="button" className="btn" onClick={cancel}>Cancel</button>}
      </form>}
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    </div>
  </Panel>;
}

/** Black on white with a margin in every theme: cameras need both. */
export function QrCode({ value }: { value: string }) {
  const { size, path } = useMemo(() => {
    const { data, size } = encode(value, { ecc: "M", border: 4 });
    return { size, path: data.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x} ${y}h1v1h-1z`] : [])).join("") };
  }, [value]);
  return <svg role="img" aria-label="QR code" viewBox={`0 0 ${size} ${size}`} className="size-52 shrink-0 rounded-lg bg-white" shapeRendering="crispEdges"><path d={path} fill="#000" /></svg>;
}

/** Adds a phone or another computer: a QR code that works once, for a few minutes, and holds no key. */
export function AddDevicePanel({ api }: { api: HubAutomationsApi }) {
  const [link, setLink] = useState<HubDeviceLink>();
  const [error, setError] = useState("");
  const making = useAction();
  const { copied, copy } = useCopy();
  useEffect(() => {
    if (!link) return;
    const timer = setTimeout(() => setLink(undefined), Math.max(0, Date.parse(link.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [link]);
  const make = () => making.run(async () => {
    setError("");
    try { setLink(await api.hubDeviceLink()); } catch (reason) { setError(errorText(reason)); }
  });
  return <Panel title="Add your phone" icon={Smartphone}>
    <div className="flex flex-wrap items-center gap-4 p-4">
      {link ? <>
        <QrCode value={link.url} />
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2 text-sm text-fg-2">
          <p>Point your phone's camera at the code and open the link.</p>
          <p className="text-xs text-fg-3">It signs in one device as you, and stops working after 10 minutes. Do not share it.</p>
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => copy(link.url)}>{copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />} {copied ? "Copied" : "Copy link for another computer"}</button>
        </div>
      </> : <>
        <p className="min-w-0 flex-1 text-sm text-fg-2">Use Helm on your phone, or on another computer, with the same chats.</p>
        <button type="button" className="btn" disabled={making.busy} onClick={() => void make()}>{making.busy && <Spinner size={12} />} Show QR code</button>
      </>}
      {error && <p role="alert" className="w-full text-xs text-bad">{error}</p>}
    </div>
  </Panel>;
}

const count = (n: number, one: string) => n ? `${n} ${one}${n === 1 ? "" : "s"}` : "";

/** What the company gives without the person doing anything: AI accounts, habits and skills, and the container. */
export function companyItems({ agents, template, appliedVersion, status }: {
  agents: string[]; template: HubMasterTemplate | null; appliedVersion: string | null; status?: HubStatus;
}): HubTemplateChecklistItem[] {
  const items: HubTemplateChecklistItem[] = [];
  if (agents.length) items.push({ id: "company:agents", kind: "agents", title: agents.join(", "), done: true, detail: "From your company, through the Hub" });
  const learned = [count(template?.habits.length ?? 0, "habit"), count(template?.memory.workingBlocks.filter((note) => /^guide:/i.test(note.title)).length ?? 0, "skill")].filter(Boolean);
  if (learned.length) items.push({ id: "company:habits", kind: "habits", title: learned.join(" and "), done: !!appliedVersion, detail: appliedVersion ? "Added to your Helm" : "Apply the template to add them" });
  const pod = status?.identity?.cloudPod;
  const room = status?.identity?.availableRegions?.some((region) => region.availableSlots > 0);
  if (pod || room) items.push({
    id: "company:container", kind: "container", title: "Your always-on container", done: pod?.status === "running",
    detail: pod?.status === "running" ? "Works for you while this computer is off" : pod?.status === "error" ? "Has a problem. Ask your admin if it stays like this" : pod?.status === "stopped" ? "Stopped" : "Starts by itself",
  });
  return items;
}
