import { useEffect, useMemo, useState } from "react";
import { LogIn } from "lucide-react";
import { stripBidiControls, toPlainError, validateDataImageUri, type DaemonSystemOutput, type HubAgentMode, type HubMasterTemplate, type HubStatus, type HubTemplateChecklistItem, type HubTemplateCommand } from "@helm/protocol";
import { encode } from "uqr";
import type { HubAutomationsApi } from "../lib/helm-client";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Spinner, useAction } from "./ui";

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
      const next = await api.hubJoin(link, invite.commands.map(({ command }) => command));
      cancel();
      notify(next.connected ? `Joined ${invite.hubName}` : `Joined ${invite.hubName}, but it does not answer yet`);
      onJoined(next);
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  // Show when not joined yet, disabled, or explicitly signed out — never when already joined and the server merely isn't answering.
  const temporarilyAway = Boolean(
    status?.configured &&
    status.config.enabled &&
    !status.connected &&
    (!status.error || ["server_away", "too_slow"].includes(toPlainError(status.error, { isHub: true }).kind)),
  );
  if (!opened && (!status || status.connected || temporarilyAway)) return null;
  const leaves = invite?.leaves;
  return <Panel title="Join your company" icon={LogIn}>
    <div className="flex flex-col gap-3 p-4">
      {invite ? <>
        <div className="flex items-center gap-2.5">
          {invite.hubIcon && (
            invite.hubIcon.startsWith("data:")
              ? (validateDataImageUri(invite.hubIcon).ok
                ? <img src={invite.hubIcon} alt="" className="size-8 shrink-0 rounded-lg border border-line object-cover" />
                : null)
              : <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-base">{stripBidiControls(invite.hubIcon)}</span>
          )}
          <p className="text-sm text-fg">Join <span className="font-semibold">{stripBidiControls(invite.hubName)}</span> at <span className="font-mono">{stripBidiControls(hostOf(invite.hubUrl))}</span> as {stripBidiControls(invite.name || invite.email)}{invite.name && <span className="text-fg-3"> ({stripBidiControls(invite.email)})</span>}?</p>
        </div>
        <p className="text-xs text-fg-2">Helm keeps your chats, tasks, files and secrets in sync through this company server. Join only if you know this address.</p>
        {invite.commands.length
          ? <div className="flex flex-col gap-1.5 text-xs text-warn"><p>Joining adds the apps and tools your company set up. Tools in it run these commands on this computer, with your rights:</p><CommandList commands={invite.commands} /></div>
          : <p className="text-xs text-fg-2">Joining adds the apps and tools your company set up. It can hold tools that run commands on this computer. Right now there are none.</p>}
        {leaves && <p className="text-xs text-warn">This computer leaves {hostOf(leaves.url)}{leaves.email && `, where you are ${leaves.email}`}. Everything in this Helm goes to {invite.email}.</p>}
        <div className="flex gap-2">
          <button type="button" className="btn btn-primary" disabled={joining.busy} onClick={() => void joining.run(join)}>{joining.busy && <Spinner size={12} className="text-primary-ink" />} Join</button>
          <button type="button" className="btn" disabled={joining.busy} onClick={cancel}>Cancel</button>
        </div>
      </> : <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void read(link.trim()); }}>
        <label className="label min-w-0 flex-1">Invite link
          <input className="field font-mono text-sm" name="hubInviteLink" value={link} placeholder="https://hub.example.com/join#…" spellCheck={false} autoComplete="off" onChange={(event) => setLink(event.target.value)} />
        </label>
        <button type="submit" className="btn btn-primary" disabled={reading.busy || !link.trim()}>{reading.busy && <Spinner size={12} className="text-primary-ink" />} Continue</button>
        {opened && <button type="button" className="btn" onClick={cancel}>Cancel</button>}
      </form>}
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    </div>
  </Panel>;
}

/** The commands a company's template runs on this computer, in full: an admin of the Hub chose them. */
export function CommandList({ commands }: { commands: HubTemplateCommand[] }) {
  return <ul className="flex flex-col gap-1">
    {commands.map(({ name, command }, i) => <li key={i} className="min-w-0"><span className="font-medium text-fg">{stripBidiControls(name)}</span> <code className="font-mono break-all whitespace-pre-wrap text-fg selectable">{stripBidiControls(command)}</code></li>)}
  </ul>;
}

/** Black on white with a margin in every theme: cameras need both. */
export function QrCode({ value }: { value: string }) {
  const { size, path } = useMemo(() => {
    const { data, size } = encode(value, { ecc: "M", border: 4 });
    return { size, path: data.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x} ${y}h1v1h-1z`] : [])).join("") };
  }, [value]);
  return <svg role="img" aria-label="QR code" viewBox={`0 0 ${size} ${size}`} className="size-52 shrink-0 rounded-lg bg-white" shapeRendering="crispEdges"><path d={path} fill="#000" /></svg>;
}

const count = (n: number, one: string) => n ? `${n} ${one}${n === 1 ? "" : "s"}` : "";

const AGENTS_USED: Record<HubAgentMode, string> = {
  own_first: "From your company. Agents use them where this computer is not signed in itself",
  hub_first: "From your company. Agents use them before this computer's own logins",
  never: "Not used: agents on this computer use only its own logins. You can change that under AI accounts on this page",
};

/** What the company gives without the person doing anything: AI accounts, habits and skills, and the container. */
export function companyItems({ agents, template, appliedVersion, status }: {
  agents: { name: string; ready: boolean; message: string }[]; template: HubMasterTemplate | null; appliedVersion: string | null; status?: HubStatus;
}): HubTemplateChecklistItem[] {
  const items: HubTemplateChecklistItem[] = [];
  const mode = status?.config.agentMode ?? "own_first";
  const ready = agents.filter((account) => account.ready);
  if (ready.length) items.push({ id: "company:agents", kind: "agents", title: ready.map(({ name }) => name).join(", "), done: mode !== "never", detail: AGENTS_USED[mode] });
  for (const { name, message } of agents.filter((account) => !account.ready)) items.push({ id: `company:agents:${name}`, kind: "agents", title: name, done: false, detail: message });
  const learned = [count(template?.habits.length ?? 0, "habit"), count(template?.memory.workingBlocks.filter((note) => /^guide:/i.test(note.title)).length ?? 0, "skill")].filter(Boolean);
  if (learned.length) items.push({ id: "company:habits", kind: "habits", title: learned.join(" and "), done: !!appliedVersion, detail: appliedVersion ? "Added to your Helm" : "Sync your company setup to add them" });
  const pod = status?.identity?.cloudPod;
  const room = status?.identity?.availableRegions?.some((region) => region.availableSlots > 0);
  if (pod || room) items.push({
    id: "company:container", kind: "container", title: "Your always-on cloud computer", done: pod?.status === "running",
    detail: pod?.status === "running" ? "Works for you while this computer is off" : pod?.status === "error" ? "Has a problem. Ask your admin if it stays like this" : pod?.status === "stopped" ? "Stopped" : "Starts by itself",
  });
  return items;
}
