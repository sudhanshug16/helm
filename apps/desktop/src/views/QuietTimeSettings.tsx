import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, MoonStar } from "lucide-react";
import { defaultQuietTimeZone, QuietTimeConfig } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Toggle, useAction } from "../components/ui";
import { useFormDraft } from "../lib/drafts";
import { useHelmStore } from "../store/useHelmStore";

export function hourLabel(hour: number) {
  return `${String(hour).padStart(2, "0")}:00`;
}

const KNOWN_MUTED_CATEGORIES: readonly { kind: string; label: string; description: string }[] = [
  { kind: "breadcrumb.added", label: "Routine task updates", description: "Small progress notes as agents work on tasks." },
  { kind: "heartbeat", label: "Background health checks", description: "Periodic status checks between your computers." },
];
const KNOWN_KIND_SET = new Set(KNOWN_MUTED_CATEGORIES.map((item) => item.kind));

function availableTimeZones(current: string, local: string): string[] {
  let supported: string[] = [];
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof fn === "function") supported = fn("timeZone");
  } catch { /* ignore */ }
  const set = new Set<string>([local, current, ...supported, "UTC"]);
  return [...set].filter(Boolean);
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
  const localTz = useMemo(() => defaultQuietTimeZone(), []);
  const customInitial = quiet.mutedEventKinds.filter((kind) => !KNOWN_KIND_SET.has(kind)).join(", ");
  const [{ config: draft, customMuted }, setForm, clearForm] = useFormDraft("settings.quietTime", {
    config: quiet,
    customMuted: customInitial,
  });
  const [showDetails, setShowDetails] = useState(Boolean(customInitial));
  const setDraft = (config: QuietTimeConfig) => setForm((form) => ({ ...form, config }));
  const setCustomMuted = (customMuted: string) => setForm((form) => ({ ...form, customMuted }));
  const action = useAction();
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const timeZones = useMemo(() => availableTimeZones(draft.timezone, localTz), [draft.timezone, localTz]);

  const toggleKnownCategory = (kind: string, checked: boolean) => {
    const existing = new Set(draft.mutedEventKinds);
    if (checked) existing.add(kind);
    else existing.delete(kind);
    setDraft({ ...draft, mutedEventKinds: [...existing] });
  };

  return <form className="card flex flex-col gap-5 p-6" onSubmit={(event) => {
    event.preventDefault();
    void action.run(async () => {
      new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
      const knownSelected = draft.mutedEventKinds.filter((item) => KNOWN_KIND_SET.has(item));
      const extraKinds = customMuted.split(",").map((item) => item.trim()).filter(Boolean);
      const mergedKinds = [...new Set([...knownSelected, ...extraKinds])];
      const { config } = await call("quietTime.set", { config: QuietTimeConfig.parse({ ...draft, mutedEventKinds: mergedKinds }) });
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
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <label className="label">From<select className="field tnum" value={draft.startHour} onChange={(e) => setDraft({ ...draft, startHour: Number(e.target.value) })}>
        {hours.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}</select></label>
      <label className="label">Until<select className="field tnum" value={draft.endHour} onChange={(e) => setDraft({ ...draft, endHour: Number(e.target.value) })}>
        {hours.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}</select></label>
      <label className="label">
        <span className="flex items-center justify-between gap-2">
          <span>Time zone</span>
          {draft.timezone !== localTz && (
            <button type="button" className="text-2xs font-normal text-info hover:underline" onClick={() => setDraft({ ...draft, timezone: localTz })}>
              Use this computer’s
            </button>
          )}
        </span>
        <select aria-label="Time zone" className="field" value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}>
          {timeZones.map((tz) => (
            <option key={tz} value={tz}>{tz === localTz ? `${tz} (this computer)` : tz}</option>
          ))}
        </select>
      </label>
    </div>

    <div className="flex flex-col gap-2.5">
      <span className="text-xs font-medium text-fg-2">Always keep quiet</span>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {KNOWN_MUTED_CATEGORIES.map((category) => (
          <div key={category.kind} className="rounded-lg border border-line bg-field/40 px-3 py-2.5">
            <Toggle
              checked={draft.mutedEventKinds.includes(category.kind)}
              onChange={(checked) => toggleKnownCategory(category.kind, checked)}
              label={category.label}
              description={category.description}
            />
          </div>
        ))}
      </div>
      <div>
        <button
          type="button"
          aria-expanded={showDetails}
          onClick={() => setShowDetails((v) => !v)}
          className="inline-flex h-7 items-center gap-1 text-xs text-fg-3 transition-colors hover:text-fg"
        >
          {showDetails ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Details
        </button>
        {showDetails && (
          <label className="label mt-2">
            Additional quiet notification types
            <input
              className="field font-mono text-xs"
              value={customMuted}
              onChange={(e) => setCustomMuted(e.target.value)}
              placeholder="Optional comma-separated notification types"
            />
          </label>
        )}
      </div>
    </div>

    <Toggle checked={draft.allowUrgentBypass} onChange={(allowUrgentBypass) => setDraft({ ...draft, allowUrgentBypass })}
      label="Let urgent requests break through" description="Requests flagged urgent still reach you during Quiet Time." />
    <div className="flex justify-end border-t border-line pt-4"><button className="btn btn-primary" disabled={action.busy}>Save schedule</button></div>
  </form>;
}
