import { Globe } from "lucide-react";
import { useArdia } from "../lib/ardia-app";
import { getDesktopBridge, type DesktopArdiaStatus } from "../lib/desktop-bridge";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Pill, Toggle, useAction, type Tone } from "./ui";

/** What the person should know or do next, in one line. */
export function ardiaState(status: DesktopArdiaStatus): { label: string; tone: Tone; next: string } {
  if (!status.installed) return { label: "Ardia not found", tone: "quiet", next: "Install Ardia from ardia.dev to use Helm inside it." };
  if (status.missing) return { label: "Taken out", tone: "warn", next: "Helm's plugin is no longer in Ardia. Add it again, or remove what is left." };
  if (!status.added) return { label: "Not added", tone: "quiet", next: "Your chats and Board appear beside your tabs in Ardia. Helm's own window stays until you turn it off." };
  if (!status.connected) return { label: "One step left", tone: "warn", next: "In Ardia, open Settings › Plugins and turn Helm on. It needs this once. If Helm isn't listed, quit Ardia and open it again. A plugin that is on has full access to your account." };
  if (status.changed) return { label: "Changed copy", tone: "info", next: "The plugin in Ardia was edited, so Helm leaves it as it is. Add it again to use this version; your copy is kept beside it." };
  return { label: "Connected", tone: "ok", next: "Helm is running in Ardia." };
}

export function ArdiaPanel() {
  const status = useArdia((state) => state.status);
  const notify = useHelmStore((state) => state.notify);
  const action = useAction();
  const api = getDesktopBridge()?.ardia;
  if (!api || !status?.supported) return null;
  const run = (work: () => Promise<DesktopArdiaStatus>, done?: string) => void action.run(async () => {
    try {
      useArdia.setState({ status: await work() });
      if (done) notify(done);
    } catch (error) { notify(errorText(error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")); }
  });
  const state = ardiaState(status);
  return <Panel title="Ardia browser" icon={Globe} actions={<Pill tone={state.tone}>{state.label}</Pill>}>
    <div className="flex flex-col gap-4 p-4" data-ardia-panel>
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-sm text-fg-2">{state.next}</p>
        {status.added
          ? <div className="flex shrink-0 gap-1.5">
            {status.changed && <button type="button" className="btn btn-sm" disabled={action.busy} onClick={() => run(() => api.add(), "Added again")}>Add again</button>}
            <button type="button" className="btn btn-sm" disabled={action.busy} onClick={() => void api.open()}>Open Ardia</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={action.busy} onClick={() => run(() => api.remove(), "Removed from Ardia. Your chats are still in Helm.")}>Remove</button>
          </div>
          : <div className="flex shrink-0 gap-1.5">
            {status.missing && <button type="button" className="btn btn-ghost btn-sm" disabled={action.busy} onClick={() => run(() => api.remove(), "Removed.")}>Remove</button>}
            <button type="button" className="btn btn-primary btn-sm" disabled={action.busy || !status.installed} onClick={() => run(() => api.add(), "Added. Now turn Helm on in Ardia.")}>Add to Ardia</button></div>}
      </div>
      {(status.added || status.mode) && <Toggle name="ardia-mode" checked={status.mode} disabled={action.busy || (!status.mode && !status.connected)}
        onChange={(on) => run(() => api.setMode(on))} label="Use Ardia instead of this window"
        description="Helm stays in the menu bar, opens at login, and keeps your chats running. You can bring this window back from there." />}
    </div>
  </Panel>;
}
