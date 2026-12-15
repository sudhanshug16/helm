import { useEffect, useState } from "react";
import { Plus, Repeat, ShieldQuestion, Trash2 } from "lucide-react";
import { HabitUpsertInput, type HabitStance, type UserHabit } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, Panel, Pill, Segmented, Spinner, useAction } from "../components/ui";
import { dateLabel } from "../lib/presentation";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

/** `git.force_push` → "git force push"; the action key stays visible in monospace next to it. */
export const actionLabel = (actionKey: string): string => actionKey.replace(/[._]+/g, " ").trim();

/** Plain-English sentence for a habit, used when it has no summary of its own. */
export function habitSentence(h: Pick<UserHabit, "actionKey" | "targetPattern" | "stance">): string {
  const target = h.targetPattern === "*" ? "anywhere" : `on ${h.targetPattern}`;
  return h.stance === "allow" ? `Go ahead and ${actionLabel(h.actionKey)} ${target} without asking` : `Always ask before ${actionLabel(h.actionKey)} ${target}`;
}

/** Vetoes first (they win), then allows; alphabetical by action and target within each group. */
export function sortHabits(habits: readonly UserHabit[]): UserHabit[] {
  return [...habits]
    .filter((h) => !h.archivedAt)
    .sort((a, b) => Number(b.stance === "always_ask") - Number(a.stance === "always_ask") || a.actionKey.localeCompare(b.actionKey) || a.targetPattern.localeCompare(b.targetPattern));
}

/** New-habit form fields → validated `habits.upsert` input, or the first problem in plain words. */
export function habitFormInput(fields: { actionKey: string; targetPattern: string; contextSummary: string; stance: HabitStance }): { input?: HabitUpsertInput; error?: string } {
  const parsed = HabitUpsertInput.safeParse({
    actionKey: fields.actionKey,
    targetPattern: fields.targetPattern.trim() || "*",
    contextSummary: fields.contextSummary,
    stance: fields.stance,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: issue?.path[0] === "actionKey" ? "Use a dotted action like git.force_push or email.send" : (issue?.message ?? "Invalid habit") };
  }
  return { input: parsed.data };
}

function StanceSwitch({ habit, busy, onChange }: { habit: UserHabit; busy: boolean; onChange: (stance: HabitStance) => void }) {
  return <Segmented label={`When to ask for ${habit.actionKey} on ${habit.targetPattern}`} size="sm" value={habit.stance}
    onChange={(value) => { if (!busy && value !== habit.stance) onChange(value); }}
    options={[{ value: "allow", label: "Allow", title: "Allow without asking" }, { value: "always_ask", label: "Always ask", title: "Always ask in chat first" }]} />;
}

export function HabitRow({ habit, busy, onStance, onDelete }: { habit: UserHabit; busy: boolean; onStance: (stance: HabitStance) => void; onDelete: () => void }) {
  return <li data-habit={habit.id} data-stance={habit.stance} className="flex items-start gap-3 px-4 py-3">
    {habit.stance === "always_ask"
      ? <ShieldQuestion size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden />
      : <Repeat size={15} className="mt-0.5 shrink-0 text-ok" aria-hidden />}
    <div className="min-w-0 flex-1">
      <p className="text-sm font-medium text-fg">{habit.contextSummary || habitSentence(habit)}</p>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-fg-3">
        <code>{habit.actionKey}</code><span>·</span><code>{habit.targetPattern}</code>
        {habit.evidenceCount > 0 && <span>· {habit.evidenceCount} {habit.evidenceCount === 1 ? "confirmation" : "confirmations"}</span>}
        {habit.lastConfirmedAt && <span>· last {dateLabel(habit.lastConfirmedAt)}</span>}
      </p>
    </div>
    <div className="flex shrink-0 items-center gap-1">
      <StanceSwitch habit={habit} busy={busy} onChange={onStance} />
      <button type="button" className="icon-btn size-7" title="Delete habit" aria-label={`Delete habit ${habit.actionKey} on ${habit.targetPattern}`}
        disabled={busy} onClick={onDelete}><Trash2 size={13} /></button>
    </div>
  </li>;
}

function NewHabitForm({ onDone }: { onDone: () => void }) {
  const call = useHelmStore((state) => state.call);
  const action = useAction();
  const [fields, setFields] = useState({ actionKey: "", targetPattern: "", contextSummary: "", stance: "always_ask" as HabitStance });
  const [error, setError] = useState<string>();
  return <form aria-label="New habit" className="flex flex-col gap-3 border-b border-line bg-field/40 px-4 py-4" onSubmit={(e) => {
    e.preventDefault();
    const { input, error: problem } = habitFormInput(fields);
    setError(problem);
    if (!input) return;
    void action.run(async () => {
      const { habit } = await call("habits.upsert", input);
      useHelmStore.setState((state) => ({ habits: upsert(state.habits, habit) }));
      onDone();
    });
  }}>
    <div className="grid grid-cols-2 gap-3">
      <label className="label">Action<input className="field font-mono text-sm" required autoFocus value={fields.actionKey} placeholder="git.force_push"
        onChange={(e) => setFields({ ...fields, actionKey: e.target.value })} /></label>
      <label className="label">Only for<input className="field font-mono text-sm" value={fields.targetPattern} placeholder="feat/*  (blank = anywhere)"
        onChange={(e) => setFields({ ...fields, targetPattern: e.target.value })} /></label>
    </div>
    <label className="label">In plain words<input className="field" maxLength={500} value={fields.contextSummary} placeholder="Force-push my feature branches without asking"
      onChange={(e) => setFields({ ...fields, contextSummary: e.target.value })} /></label>
    <div className="flex items-center gap-3">
      <Segmented label="Stance" size="sm" value={fields.stance} onChange={(stance) => setFields({ ...fields, stance })}
        options={[{ value: "always_ask", label: "Always ask" }, { value: "allow", label: "Allow without asking" }]} />
      {error && <span role="alert" className="text-xs text-bad">{error}</span>}
      <span className="ml-auto flex gap-2">
        <button type="button" className="btn btn-ghost" onClick={onDone}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>{action.busy && <Spinner size={12} className="text-primary-ink" />}Add habit</button>
      </span>
    </div>
  </form>;
}

/**
 * Settings → Habits: what Helm may do without asking. Ordinary work never asks. For high-impact actions
 * (sending messages, posting, merging, force-pushing, deleting, paying) the agent asks in plain chat unless
 * a habit here allows it; "Always ask" always wins. Habits are learned from your answers in chat or added here.
 */
export function HabitsSettings() {
  const { habits, call, notify } = useHelmStore(useShallow((state) => ({ habits: state.habits, call: state.call, notify: state.notify })));
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const action = useAction();
  useEffect(() => {
    let live = true;
    call("habits.list", {})
      .then(({ habits: list }) => { if (live) useHelmStore.setState({ habits: list }); })
      .catch((error: unknown) => { if (live) notify(errorText(error)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [call, notify]);
  const sorted = sortHabits(habits);
  return <Panel title="Habits" icon={Repeat}
    actions={!adding && <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setAdding(true)}><Plus size={13} /> New habit</button>}>
    <p className="border-b border-line px-4 py-3 text-xs text-fg-2">
      Routine work never asks. Before a high-impact action — sending email or Slack, posting publicly, merging, force-pushing, deleting
      outside the project, or spending money — Helm asks you in chat unless a habit allows it. <b className="font-medium text-fg">Always ask</b> wins
      over any allow. Money and credentials are never learned from repetition, only from a rule you state.
    </p>
    {adding && <NewHabitForm onDone={() => setAdding(false)} />}
    {loading && !habits.length ? <div className="grid place-items-center p-6"><Spinner /></div>
      : sorted.length ? <ul className={cx("divide-y divide-line", action.busy && "opacity-80")}>{sorted.map((habit) =>
        <HabitRow key={habit.id} habit={habit} busy={action.busy}
          onStance={(stance) => void action.run(async () => {
            const { habit: next } = await call("habits.setStance", { id: habit.id, stance });
            useHelmStore.setState((state) => ({ habits: upsert(state.habits, next) }));
          })}
          onDelete={() => void action.run(async () => {
            await call("habits.delete", { id: habit.id });
            useHelmStore.setState((state) => ({ habits: state.habits.filter((item) => item.id !== habit.id) }));
          })} />)}</ul>
        : !adding && <EmptyState compact icon={Repeat} title="No habits yet">
          Say “you don't need to ask before …” or “always ask before …” in chat, or add one here.
          <span className="mt-1 block"><Pill tone="info">Tip</Pill> Narrow targets like <code>feat/*</code> never cover <code>main</code>.</span>
        </EmptyState>}
  </Panel>;
}
