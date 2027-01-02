import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, BookOpen, Pencil, Plus } from "lucide-react";
import { SkillEffort, SkillSlug, slugifySkillName, type Skill, type SkillUpsertInput } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, Modal, Panel, Pill, Spinner, useAction } from "../components/ui";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { clearDraft, getDraft, setDraft, useDraft } from "../lib/drafts";
import { useHelmStore } from "../store/useHelmStore";

/** Active skills first (built-ins on top), then archived; alphabetical by slug within each group. */
export function sortSkills(skills: readonly Skill[]): Skill[] {
  return [...skills].sort((a, b) =>
    Number(!!a.archivedAt) - Number(!!b.archivedAt) || Number(b.builtin) - Number(a.builtin) || a.slug.localeCompare(b.slug));
}

/** Comma / newline separated tool globs → list (empty = no scope). */
export function parseScopeTools(text: string): string[] | null {
  const items = text.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
  return items.length ? items : null;
}

/** Form fields → `skills.upsert` input (slug fixed when editing). */
export function skillFormInput(fields: { slug: string; title: string; description: string; body: string; effort: string; scopeTools: string }): SkillUpsertInput {
  return {
    slug: fields.slug.trim(),
    title: fields.title.trim(),
    description: fields.description.trim(),
    body: fields.body,
    defaultEffort: fields.effort ? SkillEffort.parse(fields.effort) : null,
    scopeTools: parseScopeTools(fields.scopeTools),
  };
}

function SkillForm({ skill, close }: { skill?: Skill; close: () => void }) {
  const developerMode = useIsDeveloperMode();
  const upsertSkill = useHelmStore((state) => state.upsertSkill);
  const action = useAction();
  // Unsaved text is kept per skill (and once for a new one): Cancel discards it, closing the dialog another way doesn't.
  const scope = `settings.skills.${skill?.id ?? "new"}`;
  const slugKey = `${scope}.slug`;
  const [title, setTitle, clearTitle] = useDraft(`${scope}.title`, skill?.title);
  const [description, setDescription, clearDescription] = useDraft(`${scope}.description`, skill?.description);
  const [body, setBody, clearBody] = useDraft(`${scope}.body`, skill?.body);
  const [effort, setEffort, clearEffort] = useDraft(`${scope}.effort`, skill?.defaultEffort ?? "");
  const [scopeTools, setScopeTools, clearScopeTools] = useDraft(`${scope}.scopeTools`, skill?.scopeTools?.join(", "));
  // Only a hand-typed slug is a draft; otherwise it follows the title.
  const [slug, setSlug] = useState<{ value: string; manual: boolean }>(() => {
    const typed = skill ? undefined : getDraft(slugKey);
    return { value: skill?.slug ?? typed ?? slugifySkillName(title), manual: !!skill || typed !== undefined };
  });
  const discard = () => { clearTitle(); clearDescription(); clearBody(); clearEffort(); clearScopeTools(); clearDraft(slugKey); };
  const slugError = slug.value && !SkillSlug.safeParse(slug.value).success ? "Lowercase letters, digits and dashes" : undefined;
  return <Modal title={skill ? `Edit ${skill.title}` : "New skill"} width={680} onClose={close}
    description="Helm sees a one-line index of skills and reads a skill's instructions only when a task matches it.">
    <form className="flex flex-col gap-4" onSubmit={(e) => {
      e.preventDefault();
      void action.run(async () => {
        await upsertSkill(skillFormInput({ slug: skill?.slug ?? slug.value, title, description, body, effort, scopeTools }));
        discard();
        close();
      });
    }}>
      <div className={cx("grid gap-3", developerMode ? "grid-cols-2" : "grid-cols-1")}>
        <label className="label">Title<input className="field" name="title" required autoFocus maxLength={120} value={title} placeholder="Vendor payments"
          onChange={(e) => {
            setTitle(e.target.value);
            if (!skill && !slug.manual) setSlug({ value: slugifySkillName(e.target.value), manual: false });
          }} /></label>
        {developerMode && (
          <label className="label">Slug<input className="field font-mono text-sm" name="slug" required disabled={!!skill} value={slug.value}
            onChange={(e) => { const value = e.target.value.toLowerCase(); setSlug({ value, manual: true }); setDraft(slugKey, value); }} placeholder="vendor-payments" />
            {slugError && <span className="text-xs text-bad">{slugError}</span>}
            {skill && <span className="text-xs text-fg-3">Slugs never change.</span>}</label>
        )}
      </div>
      <label className="label">Description<input className="field" name="description" maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)}
        placeholder="One line: when Helm should use this skill" /></label>
      <label className="label">Instructions<textarea className="field min-h-[220px] font-mono text-xs" name="body" value={body} onChange={(e) => setBody(e.target.value)}
        placeholder={"# Vendor payments\n\n- Open the S2B portal…"} /></label>
      {developerMode && (
        <div className="grid grid-cols-2 gap-3">
          <label className="label">Default effort<select className="field" name="effort" value={effort} onChange={(e) => setEffort(e.target.value)}>
            <option value="">Agent default</option>
            {SkillEffort.options.map((value) => <option key={value} value={value}>{value}</option>)}
          </select></label>
          <label className="label">Tool scope (background workers)<input className="field font-mono text-xs" name="scopeTools"
            value={scopeTools} onChange={(e) => setScopeTools(e.target.value)} placeholder="All tools (e.g. helm_browser_*, skill_read)" /></label>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-ghost" onClick={() => { discard(); close(); }}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !!slugError || (!skill && !slug.value)}>
          {action.busy && <Spinner size={12} className="text-primary-ink" />}{skill ? "Save skill" : "Create skill"}</button>
      </div>
    </form>
  </Modal>;
}

export function SkillRow({ skill, onEdit, onArchive, busy }: { skill: Skill; onEdit: () => void; onArchive: (archived: boolean) => void; busy?: boolean }) {
  const developerMode = useIsDeveloperMode();
  return <li data-skill={skill.slug} className={cx("flex items-start gap-3 px-4 py-3", skill.archivedAt && "opacity-60")}>
    <BookOpen size={15} className="mt-0.5 shrink-0 text-fg-3" />
    <div className="min-w-0 flex-1">
      <p className="flex items-center gap-2 text-sm font-medium text-fg">
        <span className="truncate">{skill.title}</span>
        {developerMode && <code className="shrink-0 text-2xs text-fg-3">{skill.slug}</code>}
        {skill.builtin ? <Pill tone="info" className="h-4 px-1.5 text-2xs">Built-in</Pill> : <Pill className="h-4 px-1.5 text-2xs">Custom</Pill>}
        {skill.archivedAt && <Pill className="h-4 px-1.5 text-2xs">Archived</Pill>}
        {developerMode && skill.defaultEffort && <span className="text-2xs text-fg-3">effort {skill.defaultEffort}</span>}
      </p>
      {skill.description && <p className="mt-0.5 line-clamp-2 text-xs text-fg-2">{skill.description}</p>}
      {developerMode && skill.scopeTools && <p className="mt-0.5 truncate text-2xs text-fg-3">Tools: {skill.scopeTools.join(", ")}</p>}
    </div>
    <div className="flex shrink-0 items-center gap-0.5">
      <button type="button" className="icon-btn size-7" title="Edit skill" aria-label={`Edit ${skill.title}`} onClick={onEdit}><Pencil size={13} /></button>
      {!skill.builtin && (skill.archivedAt
        ? <button type="button" className="icon-btn size-7" title="Restore skill" aria-label={`Restore ${skill.title}`} disabled={busy} onClick={() => onArchive(false)}><ArchiveRestore size={13} /></button>
        : <button type="button" className="icon-btn size-7" title="Archive skill" aria-label={`Archive ${skill.title}`} disabled={busy} onClick={() => onArchive(true)}><Archive size={13} /></button>)}
    </div>
  </li>;
}

/** Settings → Skills: list, create, edit and archive the skills Helm loads on demand. */
export function SkillsSettings() {
  const { skills, loadSkills, archiveSkill } = useHelmStore(useShallow((state) => ({
    skills: state.skills, loadSkills: state.loadSkills, archiveSkill: state.archiveSkill,
  })));
  const [editing, setEditing] = useState<Skill | "new">();
  const [loading, setLoading] = useState(true);
  const action = useAction();
  useEffect(() => {
    void loadSkills().catch(() => {}).finally(() => setLoading(false));
  }, [loadSkills]);
  const sorted = sortSkills(skills);
  return <>
    <Panel title="Skills" icon={BookOpen} actions={<button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setEditing("new")}><Plus size={13} /> New skill</button>}>
      {loading && !skills.length ? <div className="grid place-items-center p-6"><Spinner /></div>
        : sorted.length ? <ul className="divide-y divide-line">{sorted.map((skill) =>
          <SkillRow key={skill.id} skill={skill} busy={action.busy} onEdit={() => setEditing(skill)}
            onArchive={(archived) => void action.run(() => archiveSkill(skill.id, archived))} />)}</ul>
        : <EmptyState compact icon={BookOpen} title="No skills yet">Create one for Helm to read when a task matches it.</EmptyState>}
    </Panel>
    {editing && <SkillForm skill={editing === "new" ? undefined : editing} close={() => setEditing(undefined)} />}
  </>;
}
