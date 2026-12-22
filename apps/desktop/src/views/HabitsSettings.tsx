import { useEffect, useState, type KeyboardEvent } from "react";
import { Pencil, Plus, Repeat, Trash2 } from "lucide-react";
import { habitDisplayText, HabitUpsertInput, type HabitId, type UserHabit } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, Panel, Spinner, useAction } from "../components/ui";
import { clearSentDraft, getDraft, useDraft } from "../lib/drafts";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

export const HABIT_PLACEHOLDER = "e.g. Always open PRs without merging and include test output, or check with me before posting in #general";

/** Active habits, oldest first (the order they were added). */
export function sortHabits(habits: readonly UserHabit[]): UserHabit[] {
  return [...habits]
    .filter((h) => !h.archivedAt)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Habit text (+ the id when editing) → validated `habits.upsert` input, or the problem in plain words. */
export function habitFormInput(text: string, id?: HabitId): { input?: HabitUpsertInput; error?: string } {
  const parsed = HabitUpsertInput.safeParse({ ...(id ? { id } : {}), contextSummary: text });
  if (!parsed.success) return { error: text.trim() ? "Keep a habit under 1000 characters" : "Write the habit in a sentence or two" };
  // Only send what the owner wrote: the daemon fills the contextual defaults.
  return { input: { ...(id ? { id } : {}), contextSummary: parsed.data.contextSummary } };
}

/** ⌘↵ / Ctrl+↵ submits the surrounding form. */
const submitOnModEnter = (e: KeyboardEvent<HTMLTextAreaElement>) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  }
};

const habitDraftKey = (id?: HabitId) => id ? `settings.habits.edit.${id}` : "settings.habits.new";

/** One textarea + Cancel / submit: shared by "New habit" and inline edit. */
function HabitForm({ id, initial = "", submitLabel, onDone }: { id?: HabitId; initial?: string; submitLabel: string; onDone: () => void }) {
  const call = useHelmStore((state) => state.call);
  const action = useAction();
  const draftKey = habitDraftKey(id);
  const [text, setText, clearText] = useDraft(draftKey, initial);
  const [error, setError] = useState<string>();
  return <form aria-label={id ? "Edit habit" : "New habit"} className={cx("flex flex-col gap-2", !id && "border-b border-line bg-field/40 px-4 py-4")} onSubmit={(e) => {
    e.preventDefault();
    const { input, error: problem } = habitFormInput(text, id);
    setError(problem);
    if (!input) return;
    void action.run(async () => {
      const { habit } = await call("habits.upsert", input);
      useHelmStore.setState((state) => ({ habits: upsert(state.habits, habit) }));
      clearSentDraft(draftKey, text);
      onDone();
    });
  }}>
    <textarea aria-label="Habit" className="field min-h-20 resize-y py-2 text-sm" autoFocus maxLength={1000} value={text} placeholder={HABIT_PLACEHOLDER}
      onChange={(e) => setText(e.target.value)} onKeyDown={submitOnModEnter} />
    <div className="flex items-center gap-3">
      {error ? <span role="alert" className="text-xs text-bad">{error}</span> : <span className="text-2xs text-fg-3">⌘↵ to save</span>}
      <span className="ml-auto flex gap-2">
        <button type="button" className="btn btn-ghost" onClick={() => { clearText(); onDone(); }}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>{action.busy && <Spinner size={12} className="text-primary-ink" />}{submitLabel}</button>
      </span>
    </div>
  </form>;
}

export function HabitRow({ habit, busy, editing, onEdit, onDoneEditing, onDelete }: {
  habit: UserHabit;
  busy: boolean;
  editing?: boolean;
  onEdit: () => void;
  onDoneEditing: () => void;
  onDelete: () => void;
}) {
  const text = habitDisplayText(habit);
  if (editing) {
    return <li data-habit={habit.id} className="px-4 py-3">
      <HabitForm id={habit.id} initial={text} submitLabel="Save" onDone={onDoneEditing} />
    </li>;
  }
  return <li data-habit={habit.id} className="group flex items-start gap-3 px-4 py-3">
    <Repeat size={14} className="mt-1 shrink-0 text-fg-3" aria-hidden />
    <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm text-fg">{text}</p>
    <div className="flex shrink-0 items-center gap-1">
      <button type="button" className="icon-btn size-7" title="Edit habit" aria-label={`Edit habit: ${text}`} disabled={busy} onClick={onEdit}><Pencil size={13} /></button>
      <button type="button" className="icon-btn size-7" title="Delete habit" aria-label={`Delete habit: ${text}`} disabled={busy} onClick={onDelete}><Trash2 size={13} /></button>
    </div>
  </li>;
}

/**
 * Settings → Habits: plain-English standing preferences added to every Helm agent's context, so Helm
 * adapts to how you work (how to open PRs, when to check in first, how to write to people).
 */
export function HabitsSettings() {
  const { habits, call, notify } = useHelmStore(useShallow((state) => ({ habits: state.habits, call: state.call, notify: state.notify })));
  const [loading, setLoading] = useState(true);
  // A habit left half-written reopens its form.
  const [adding, setAdding] = useState(() => getDraft(habitDraftKey()) !== undefined);
  const [editing, setEditing] = useState<string | undefined>(() => habits.find((h) => getDraft(habitDraftKey(h.id)) !== undefined)?.id);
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
      Habits are standing preferences in plain English, added directly to every Helm agent's context so Helm adapts to how you work:
      how to act, how to communicate, and when to check in with you first.
    </p>
    {adding && <HabitForm submitLabel="Add habit" onDone={() => setAdding(false)} />}
    {loading && !habits.length ? <div className="grid place-items-center p-6"><Spinner /></div>
      : sorted.length ? <ul className={cx("divide-y divide-line", action.busy && "opacity-80")}>{sorted.map((habit) =>
        <HabitRow key={habit.id} habit={habit} busy={action.busy} editing={editing === habit.id}
          onEdit={() => setEditing(habit.id)}
          onDoneEditing={() => setEditing(undefined)}
          onDelete={() => void action.run(async () => {
            await call("habits.delete", { id: habit.id });
            useHelmStore.setState((state) => ({ habits: state.habits.filter((item) => item.id !== habit.id) }));
          })} />)}</ul>
        : !adding && <EmptyState compact icon={Repeat} title="No habits yet">
          Add one here, or just tell Helm in chat, e.g. “remember that I always want test output in PR descriptions”.
        </EmptyState>}
  </Panel>;
}
