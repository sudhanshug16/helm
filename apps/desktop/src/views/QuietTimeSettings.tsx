import { useMemo } from "react";
import { MoonStar } from "lucide-react";
import { QuietTimeConfig } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Toggle, useAction } from "../components/ui";
import { useFormDraft } from "../lib/drafts";
import { useHelmStore } from "../store/useHelmStore";

export function hourLabel(hour: number) {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** 24h strip with the quiet window shaded and a "now" marker in the configured timezone. */
export function QuietBar({ config }: { config: QuietTimeConfig }) {
  const now = useMemo(() => {
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date());
      const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
      const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
      return hour + minute / 60;
    } catch { return undefined; }
  }, [config.timezone]);
  const { startHour: start, endHour: end, enabled } = config;
  const spans = start < end ? [[start, end]] : [[start, 24], [0, end]];
  return <div className="flex flex-col gap-1.5">
    <div className="relative h-2 overflow-hidden rounded-full bg-field ring-1 ring-line ring-inset">
      {enabled && spans.map(([from, to]) => <span key={from} className="absolute inset-y-0 bg-info/45"
        style={{ left: `${(from! / 24) * 100}%`, width: `${((to! - from!) / 24) * 100}%` }} />)}
      {now !== undefined && <span className="absolute -top-0.5 -bottom-0.5 w-0.5 rounded-full bg-fg" style={{ left: `calc(${(now / 24) * 100}% - 1px)` }} />}
    </div>
    <div className="flex justify-between font-mono text-2xs text-fg-3 tnum">{[0, 6, 12, 18, 24].map((hour) => <span key={hour}>{String(hour).padStart(2, "0")}</span>)}</div>
  </div>;
}

export function QuietTimeSettings() {
  const { quiet, call, notify } = useHelmStore(useShallow((state) => ({ quiet: state.quiet, call: state.call, notify: state.notify })));
  // `mutedKinds` is edited as plain text and only parsed on save.
  const [{ config: draft, mutedKinds }, setForm, clearForm] = useFormDraft("settings.quietTime", { config: quiet, mutedKinds: quiet.mutedEventKinds.join(", ") });
  const setDraft = (config: QuietTimeConfig) => setForm((form) => ({ ...form, config }));
  const setMutedKinds = (mutedKinds: string) => setForm((form) => ({ ...form, mutedKinds }));
  const action = useAction();
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  return <form className="card flex flex-col gap-5 p-6" onSubmit={(event) => {
    event.preventDefault();
    void action.run(async () => {
      new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
      const { config } = await call("quietTime.set", { config: QuietTimeConfig.parse({ ...draft, mutedEventKinds: mutedKinds.split(",").map((item) => item.trim()).filter(Boolean) }) });
      useHelmStore.setState({ quiet: config });
      clearForm();
      notify("Quiet Time schedule saved");
    });
  }}>
    <header className="flex items-start gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2"><MoonStar size={14} /></span>
      <div><h2 className="text-[14px] font-semibold">Quiet Time</h2><p className="text-sm text-fg-3">Hold non-urgent interruptions during these hours. Agents keep working.</p></div>
    </header>
    <Toggle checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} label="Enable Quiet Time" />
    <QuietBar config={draft} />
    <div className="grid grid-cols-3 gap-3">
      <label className="label">From<select className="field tnum" value={draft.startHour} onChange={(e) => setDraft({ ...draft, startHour: Number(e.target.value) })}>
        {hours.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}</select></label>
      <label className="label">Until<select className="field tnum" value={draft.endHour} onChange={(e) => setDraft({ ...draft, endHour: Number(e.target.value) })}>
        {hours.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}</select></label>
      <label className="label">Timezone<input className="field" required value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })} placeholder="Asia/Kolkata" /></label>
    </div>
    <label className="label">Always muted<input className="field font-mono text-sm" value={mutedKinds} onChange={(e) => setMutedKinds(e.target.value)} placeholder="breadcrumb.added, heartbeat" /></label>
    <Toggle checked={draft.allowUrgentBypass} onChange={(allowUrgentBypass) => setDraft({ ...draft, allowUrgentBypass })}
      label="Let urgent requests break through" description="Requests flagged urgent still reach you during Quiet Time." />
    <div className="flex justify-end border-t border-line pt-4"><button className="btn btn-primary" disabled={action.busy}>Save schedule</button></div>
  </form>;
}
