import { useEffect, useRef, useState, type FormEvent } from "react";
import { Archive, ArchiveRestore, Check, ChevronDown, FolderKanban, Globe2, Pencil, Plus } from "lucide-react";
import { defaultProjectColor, PROJECT_COLORS, slugifyProjectName, type Project, type ProjectId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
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

/**
 * Header switcher shared by Board, Inbox and Memory. `All projects` shows
 * Global + every project; picking a project scopes the view to it.
 */
export function ProjectPicker() {
  const { projects, activeProjectId, setActiveProject, openProjectModal, archiveProject } = useHelmStore(useShallow((state) => ({
    projects: state.projects, activeProjectId: state.activeProjectId, setActiveProject: state.setActiveProject,
    openProjectModal: state.openProjectModal, archiveProject: state.archiveProject,
  })));
  const [open, setOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const action = useAction();
  const current = projectById(projects, activeProjectId ?? undefined);
  const live = activeProjects(projects);
  const archived = projects.filter((project) => project.archivedAt);

  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", escape, true); };
  }, [open]);

  const pick = (id: ProjectId | null) => { setActiveProject(id); setOpen(false); };
  const row = "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition-colors duration-75";

  return <div ref={root} className="relative">
    <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label="Project filter" onClick={() => setOpen((value) => !value)}
      className={cx("inline-flex h-7 max-w-[220px] items-center gap-2 rounded-lg border px-2.5 text-sm font-medium transition-colors",
        current ? "border-line-2 bg-surface text-fg" : "border-line bg-field text-fg-2 hover:text-fg")}>
      {current ? <ProjectDot color={current.color} /> : <FolderKanban size={13} className="text-fg-3" />}
      <span className="truncate">{current?.name ?? "All projects"}</span>
      <ChevronDown size={12} className="shrink-0 text-fg-3" />
    </button>
    {open && <div role="menu" aria-label="Projects"
      className="absolute top-[calc(100%+6px)] right-0 z-50 flex w-[260px] flex-col rounded-xl border border-line-2 bg-raised p-1.5 text-fg shadow-pop animate-pop-in">
      <button role="menuitemradio" aria-checked={!activeProjectId} type="button" onClick={() => pick(null)}
        className={cx(row, !activeProjectId ? "bg-active text-fg" : "text-fg-2 hover:bg-hover")}>
        <Globe2 size={13} className="text-fg-3" /><span className="flex-1">All projects</span>
        <span className="text-2xs text-fg-3">Global + all</span>{!activeProjectId && <Check size={13} />}
      </button>
      {live.length > 0 && <p className="section-title px-2 pt-2.5 pb-1">Projects</p>}
      {live.map((project) => <div key={project.id} className="group relative">
        <button role="menuitemradio" aria-checked={activeProjectId === project.id} type="button" onClick={() => pick(project.id)}
          className={cx(row, "pr-16", activeProjectId === project.id ? "bg-active text-fg" : "text-fg-2 hover:bg-hover")}>
          <ProjectDot color={project.color} /><span className="min-w-0 flex-1 truncate">{project.name}</span>
          {activeProjectId === project.id && <Check size={13} className="group-hover:hidden" />}
        </button>
        <span className="absolute top-1/2 right-1 hidden -translate-y-1/2 items-center gap-0.5 group-hover:flex">
          <button type="button" className="icon-btn size-6" title={`Edit ${project.name}`} aria-label={`Edit ${project.name}`}
            onClick={() => { setOpen(false); openProjectModal({ mode: "edit", id: project.id }); }}><Pencil size={12} /></button>
          <button type="button" className="icon-btn size-6" title={`Archive ${project.name}`} aria-label={`Archive ${project.name}`} disabled={action.busy}
            onClick={() => void action.run(async () => { await archiveProject(project.id, true); useHelmStore.getState().notify(`${project.name} archived`); })}>
            <Archive size={12} /></button>
        </span>
      </div>)}
      {!live.length && <p className="px-2 py-2 text-xs text-fg-3">No projects yet. Everything is Global.</p>}
      {archived.length > 0 && <>
        <button type="button" onClick={() => setShowArchived((value) => !value)} className="section-title flex items-center gap-1 px-2 pt-2.5 pb-1 text-left hover:text-fg-2">
          Archived <span className="tnum">{archived.length}</span><ChevronDown size={11} className={cx("transition-transform", !showArchived && "-rotate-90")} />
        </button>
        {showArchived && archived.map((project) => <div key={project.id} className={cx(row, "text-fg-3")}>
          <ProjectDot color={project.color} className="opacity-50" /><span className="min-w-0 flex-1 truncate">{project.name}</span>
          <button type="button" className="icon-btn size-6" title={`Restore ${project.name}`} aria-label={`Restore ${project.name}`} disabled={action.busy}
            onClick={() => void action.run(() => archiveProject(project.id, false))}><ArchiveRestore size={12} /></button>
        </div>)}
      </>}
      <div className="mt-1.5 border-t border-line pt-1.5">
        <button role="menuitem" type="button" onClick={() => { setOpen(false); openProjectModal({ mode: "create" }); }} className={cx(row, "text-fg-2 hover:bg-hover hover:text-fg")}>
          <Plus size={13} className="text-fg-3" />New project
        </button>
      </div>
    </div>}
  </div>;
}

/** Sidebar quick switcher: one click to scope the workspace to a project. */
export function ProjectsNav() {
  const { projects, activeProjectId, setActiveProject, openProjectModal } = useHelmStore(useShallow((state) => ({
    projects: state.projects, activeProjectId: state.activeProjectId, setActiveProject: state.setActiveProject, openProjectModal: state.openProjectModal,
  })));
  const live = activeProjects(projects);
  const item = "flex h-[28px] w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition-colors";
  return <nav aria-label="Projects" className="mt-4 flex flex-col gap-px px-2.5">
    <div className="group flex h-6 items-center px-2">
      <span className="section-title flex-1">Projects</span>
      <button type="button" className="icon-btn size-5 opacity-60 group-hover:opacity-100" title="New project" aria-label="New project"
        onClick={() => openProjectModal({ mode: "create" })}><Plus size={12} /></button>
    </div>
    <button type="button" aria-pressed={!activeProjectId} onClick={() => setActiveProject(null)}
      className={cx(item, !activeProjectId ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
      <Globe2 size={13} strokeWidth={1.75} className="text-fg-3" /><span className="flex-1">All projects</span>
    </button>
    <div className="flex max-h-[220px] flex-col gap-px overflow-y-auto">
      {live.map((project) => <button key={project.id} type="button" aria-pressed={activeProjectId === project.id} onClick={() => setActiveProject(project.id)}
        className={cx(item, activeProjectId === project.id ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
        <span className="grid w-[13px] place-items-center"><ProjectDot color={project.color} /></span><span className="min-w-0 flex-1 truncate">{project.name}</span>
      </button>)}
    </div>
    {!live.length && <button type="button" onClick={() => openProjectModal({ mode: "create" })} className={cx(item, "text-fg-3 hover:bg-hover hover:text-fg-2")}>
      <Plus size={13} /><span>New project</span></button>}
  </nav>;
}

/** Create / edit / archive. Rendered once by the shell from `projectModal` in the store. */
export function ProjectModal() {
  const { projectModal, projects, openProjectModal, createProject, updateProject, archiveProject, setActiveProject, notify } = useHelmStore(useShallow((state) => ({
    projectModal: state.projectModal, projects: state.projects, openProjectModal: state.openProjectModal, createProject: state.createProject,
    updateProject: state.updateProject, archiveProject: state.archiveProject, setActiveProject: state.setActiveProject, notify: state.notify,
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
        setActiveProject(project.id);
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

function ProjectForm({ project, close, save, archive }: {
  project?: Project; close: () => void; save: (draft: Draft) => Promise<void>; archive?: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft>({ name: project?.name ?? "", description: project?.description ?? "", color: project?.color ?? "", slug: project?.slug ?? "" });
  const action = useAction();
  const color = draft.color || defaultProjectColor(draft.name || "project");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.name.trim()) return;
    void action.run(() => save({ ...draft, name: draft.name.trim(), color, slug: draft.slug.trim() }));
  };
  return <Modal title={project ? "Edit project" : "New project"} width={460} onClose={close}
    description={project ? "Changes sync to every pod in the mesh." : "Group tasks, decisions and memory. Anything without a project stays Global."}>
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
        {archive && <button type="button" className="btn btn-ghost" disabled={action.busy} onClick={() => void action.run(archive)}>
          {project?.archivedAt ? <><ArchiveRestore size={13} /> Restore</> : <><Archive size={13} /> Archive</>}</button>}
        <span className="flex-1" />
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !draft.name.trim()}>{project ? "Save" : "Create project"}</button>
      </div>
    </form>
  </Modal>;
}
