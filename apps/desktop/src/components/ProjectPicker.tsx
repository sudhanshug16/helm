import { type FormEvent } from "react";
import { Archive, ArchiveRestore } from "lucide-react";
import { defaultProjectColor, PROJECT_COLORS, slugifyProjectName, type Project, type ProjectId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { useFormDraft } from "../lib/drafts";
import { activeProjects, projectById } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Modal, useAction } from "./ui";

export function ProjectDot({ color, size = 8, className }: { color?: string; size?: number; className?: string }) {
  return <span aria-hidden className={cx("inline-block shrink-0 rounded-full", !color && "border border-fg-3", className)}
    style={{ width: size, height: size, ...(color && { background: color, boxShadow: `0 0 0 2px color-mix(in srgb, ${color} 22%, transparent)` }) }} />;
}

/** Subtle project pill for cards and rows. Renders nothing for Global items. */
export function ProjectBadge({ projectId, className }: { projectId?: ProjectId; className?: string }) {
  const project = useHelmStore((state) => projectById(state.projects, projectId));
  if (!project) return null;
  return <span className={cx("pill max-w-[140px] gap-1.5", project.archivedAt && "opacity-60", className)} title={`Project: ${project.name}`} data-project={project.id}>
    <ProjectDot color={project.color} size={6} /><span className="truncate">{project.name}</span>
  </span>;
}

/** Native select for forms: Global + active projects (keeps a currently assigned archived project visible). */
export function ProjectSelect({ value, onChange, disabled, className, label = "Project" }: {
  value: ProjectId | null; onChange: (value: ProjectId | null) => void; disabled?: boolean; className?: string; label?: string;
}) {
  const projects = useHelmStore((state) => state.projects);
  const options = activeProjects(projects);
  const current = projectById(projects, value ?? undefined);
  if (current?.archivedAt) options.push(current);
  return <select className={cx("field h-7 text-sm", className)} aria-label={label} value={value ?? ""} disabled={disabled}
    onChange={(event) => onChange(event.target.value ? event.target.value as ProjectId : null)}>
    <option value="">Global</option>
    {options.map((project) => <option key={project.id} value={project.id}>{project.name}{project.archivedAt ? " (archived)" : ""}</option>)}
  </select>;
}

/** Create / edit / archive. Rendered once by the shell from `projectModal` in the store. */
export function ProjectModal() {
  const { projectModal, projects, openProjectModal, createProject, updateProject, archiveProject, openProjectChat, notify } = useHelmStore(useShallow((state) => ({
    projectModal: state.projectModal, projects: state.projects, openProjectModal: state.openProjectModal, createProject: state.createProject,
    updateProject: state.updateProject, archiveProject: state.archiveProject, openProjectChat: state.openProjectChat, notify: state.notify,
  })));
  if (!projectModal) return null;
  const editing = projectModal.mode === "edit" ? projectById(projects, projectModal.id) : undefined;
  const close = () => openProjectModal(undefined);
  return <ProjectForm key={editing?.id ?? "new"} project={editing} close={close}
    save={async (draft) => {
      if (editing) {
        const project = await updateProject({ id: editing.id, name: draft.name, description: draft.description, color: draft.color,
          ...(draft.slug && draft.slug !== editing.slug && { slug: draft.slug }) });
        notify(`${project.name} updated`);
      } else {
        const project = await createProject({ name: draft.name, description: draft.description || undefined, color: draft.color, ...(draft.slug && { slug: draft.slug }) });
        await openProjectChat(project.id).catch(() => {});
        notify(`${project.name} created`);
      }
      close();
    }}
    archive={editing ? async () => {
      await archiveProject(editing.id, !editing.archivedAt);
      notify(`${editing.name} ${editing.archivedAt ? "restored" : "archived"}`);
      close();
    } : undefined} />;
}

interface Draft { name: string; description: string; color: string; slug: string }

function ProjectForm({ project, close: onClose, save, archive }: {
  project?: Project; close: () => void; save: (draft: Draft) => Promise<void>; archive?: () => Promise<void>;
}) {
  const [draft, setDraft, clearFormDraft] = useFormDraft<Draft>(`project.${project?.id ?? "new"}`, { name: project?.name ?? "", description: project?.description ?? "", color: project?.color ?? "", slug: project?.slug ?? "" });
  const close = () => { clearFormDraft(); onClose(); };
  const action = useAction();
  const color = draft.color || defaultProjectColor(draft.name || "project");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.name.trim()) return;
    void action.run(async () => { await save({ ...draft, name: draft.name.trim(), color, slug: draft.slug.trim() }); clearFormDraft(); });
  };
  return <Modal title={project ? "Edit project" : "New project"} width={460} onClose={close}
    description={project ? "Changes sync to every pod in the mesh." : "A dedicated context chat and memory space for a project. Anything without a project stays Global."}>
    <form className="flex flex-col gap-4" onSubmit={submit}>
      <label className="label">Name
        <span className="flex items-center gap-2">
          <ProjectDot color={color} size={10} />
          <input className="field flex-1" autoFocus required maxLength={80} placeholder="Core, Support, Growth, Acme…" value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </span>
      </label>
      <label className="label"><span>Description <span className="font-normal text-fg-3">· optional</span></span>
        <textarea className="field min-h-[64px] resize-none py-2" maxLength={2000} placeholder="What belongs here?" value={draft.description}
          onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
      </label>
      <div className="label">Color
        <div role="radiogroup" aria-label="Project color" className="flex flex-wrap gap-2">
          {PROJECT_COLORS.map((swatch) => <button key={swatch} type="button" role="radio" aria-checked={color === swatch} aria-label={swatch}
            onClick={() => setDraft({ ...draft, color: swatch })}
            className={cx("grid size-7 place-items-center rounded-lg border transition-colors", color === swatch ? "border-line-2 bg-active" : "border-line hover:border-line-2")}>
            <ProjectDot color={swatch} size={12} />
          </button>)}
        </div>
      </div>
      <label className="label"><span>Slug <span className="font-normal text-fg-3">· optional</span></span>
        <input className="field font-mono text-sm" maxLength={48} pattern="[a-z0-9][a-z0-9-]*" placeholder={slugifyProjectName(draft.name || "project")} value={draft.slug}
          onChange={(event) => setDraft({ ...draft, slug: event.target.value.toLowerCase() })} />
      </label>
      <div className="flex items-center gap-2 border-t border-line pt-4">
        {archive && <button type="button" className="btn btn-ghost" disabled={action.busy} onClick={() => void action.run(async () => { await archive(); clearFormDraft(); })}>
          {project?.archivedAt ? <><ArchiveRestore size={13} /> Restore</> : <><Archive size={13} /> Archive</>}</button>}
        <span className="flex-1" />
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !draft.name.trim()}>{project ? "Save" : "Create project"}</button>
      </div>
    </form>
  </Modal>;
}
