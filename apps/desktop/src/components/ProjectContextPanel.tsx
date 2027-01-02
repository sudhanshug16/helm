import { useEffect, useState, type FormEvent } from "react";
import { Archive, Brain, ChevronUp, ListTodo, Pencil, Plus, Unlink, X } from "lucide-react";
import type { Matter, Project, ProjectId, Task, TaskId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { shortTime, sortTasks, taskStatuses } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";
import { TaskStatusMenu } from "./TaskStatusMenu";
import { cx, Spinner, useAction } from "./ui";

/** Active Matters associated with `projectId`, most recently active first. */
export function mattersForProject(matters: readonly Matter[], projectId: ProjectId): Matter[] {
  return matters
    .filter((matter) => !matter.archivedAt && matter.associations.some((assoc) => assoc.entityType === "project" && assoc.entityId === projectId))
    .sort((a, b) => b.lastOccurredAt.localeCompare(a.lastOccurredAt) || b.id.localeCompare(a.id));
}

/** Active tasks belonging to `projectId`, newest first. */
export function tasksForProject(tasks: readonly Task[], projectId: ProjectId): Task[] {
  return tasks.filter((task) => task.projectId === projectId).sort(sortTasks);
}

/**
 * Fetch Matters scoped to `projectId` from the pod on open (so >200 global matters never hide project
 * memories) and merge them into the live `matters` list in `useHelmStore`.
 */
export function useProjectMatters(projectId?: ProjectId): { loading: boolean } {
  const { call, mode, session } = useHelmStore(useShallow((state) => ({
    call: state.call, mode: state.mode, session: state.session,
  })));
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!projectId || mode !== "live") {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void call("memory.matters.list", { entityType: "project", entityId: projectId, limit: 100, includeArchived: false }, controller.signal)
      .then(({ items }) => {
        if (controller.signal.aborted || !items.length) return;
        useHelmStore.setState((state) => ({ matters: items.reduce(upsert, state.matters) }));
      })
      .catch(() => { /* older pod or offline: rely on already-loaded matters */ })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [projectId, mode, session, call]);

  return { loading };
}

export interface ProjectContextPanelProps {
  project: Project;
  expanded: boolean;
  loadingMemories?: boolean;
  onCollapse: () => void;
  onEditProject: () => void;
  onOpenTask: (taskId: TaskId) => void;
}

/**
 * Collapsible project memory & context panel anchored under a Project Context Chat header:
 * - View & inline-edit `project.description`
 * - View, create (`confirmed` project association), edit, untag (`removeAssociationIds`), or archive project Matters
 * - Compact list of active tasks assigned to this project (with clickable `TaskStatusMenu`)
 */
export function ProjectContextPanel({
  project,
  expanded,
  loadingMemories = false,
  onCollapse,
  onEditProject,
  onOpenTask,
}: ProjectContextPanelProps) {
  const { matters, tasks, call, updateProject, notify } = useHelmStore(useShallow((state) => ({
    matters: state.matters,
    tasks: state.tasks,
    call: state.call,
    updateProject: state.updateProject,
    notify: state.notify,
  })));
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(project.description);
  const [addingMemory, setAddingMemory] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [newBody, setNewBody] = useState("");
  const [editingMemoryId, setEditingMemoryId] = useState<string>();
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editNote, setEditNote] = useState("");
  const action = useAction();

  useEffect(() => {
    setDescDraft(project.description);
    setEditingDesc(false);
    setAddingMemory(false);
    setEditingMemoryId(undefined);
  }, [project.id, project.description]);

  if (!expanded) return null;

  const projectMemories = mattersForProject(matters, project.id);
  const projectTasks = tasksForProject(tasks, project.id);

  const saveDescription = () => {
    const trimmed = descDraft.trim();
    if (trimmed === project.description) {
      setEditingDesc(false);
      return;
    }
    void action.run(async () => {
      await updateProject({ id: project.id, description: trimmed });
      setEditingDesc(false);
      notify("Project description updated");
    });
  };

  const createMemory = (event: FormEvent) => {
    event.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    const summary = newSummary.trim();
    const body = newBody.trim();
    void action.run(async () => {
      const { matter } = await call("memory.matters.create", {
        title,
        summary,
        ...(body ? { body } : {}),
        associations: [{ entityType: "project", entityId: project.id, state: "confirmed" }],
      });
      useHelmStore.setState((state) => ({ matters: upsert(state.matters, matter) }));
      setNewTitle("");
      setNewSummary("");
      setNewBody("");
      setAddingMemory(false);
      notify("Memory added");
    });
  };

  const startEditMemory = (matter: Matter) => {
    setEditingMemoryId(matter.id);
    setEditTitle(matter.title);
    setEditSummary(matter.summary);
    setEditNote("");
  };

  const saveEditMemory = (matter: Matter, event: FormEvent) => {
    event.preventDefault();
    const title = editTitle.trim();
    const summary = editSummary.trim();
    const note = editNote.trim();
    if (!title) return;
    if (title === matter.title && summary === matter.summary && !note) {
      setEditingMemoryId(undefined);
      return;
    }
    void action.run(async () => {
      const { matter: updated } = await call("memory.matters.update", {
        id: matter.id,
        expectedLockVersion: matter.lockVersion,
        ...(title !== matter.title ? { title } : {}),
        ...(summary !== matter.summary ? { summary } : {}),
        ...(note ? { note } : {}),
      });
      useHelmStore.setState((state) => ({ matters: upsert(state.matters, updated) }));
      setEditingMemoryId(undefined);
      notify("Memory updated");
    });
  };

  const untagMemory = (matter: Matter) => {
    const removeAssociationIds = matter.associations
      .filter((assoc) => assoc.entityType === "project" && assoc.entityId === project.id)
      .map((assoc) => assoc.id);
    if (!removeAssociationIds.length) return;
    void action.run(async () => {
      const { matter: updated } = await call("memory.matters.update", {
        id: matter.id,
        expectedLockVersion: matter.lockVersion,
        removeAssociationIds,
      });
      useHelmStore.setState((state) => ({ matters: upsert(state.matters, updated) }));
      notify(`Removed from ${project.name}`);
    });
  };

  const archiveMemory = (matter: Matter) => {
    void action.run(async () => {
      const { matter: updated } = await call("memory.matters.archive", {
        id: matter.id,
        archived: true,
        expectedLockVersion: matter.lockVersion,
      });
      useHelmStore.setState((state) => ({ matters: upsert(state.matters, updated) }));
      notify("Memory archived");
    });
  };

  return (
    <section
      data-project-context-panel={project.id}
      aria-label={`${project.name} context`}
      className="flex max-h-[44vh] shrink-0 flex-col gap-3 overflow-y-auto border-b border-line bg-[color-mix(in_srgb,var(--c-rail)_55%,transparent)] px-4 py-3 animate-fade-in"
    >
      {/* Project brief / description */}
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {editingDesc ? (
            <div className="flex flex-col gap-2">
              <textarea
                aria-label="Project description"
                autoFocus
                rows={2}
                maxLength={2000}
                value={descDraft}
                onChange={(event) => setDescDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setDescDraft(project.description);
                    setEditingDesc(false);
                  } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    saveDescription();
                  }
                }}
                placeholder="Describe this project’s goals, constraints, and key context…"
                className="field min-h-[56px] w-full resize-none py-1.5 text-xs leading-relaxed"
              />
              <div className="flex items-center gap-1.5">
                <button type="button" className="btn btn-primary h-6 px-2 text-xs" disabled={action.busy} onClick={saveDescription}>
                  {action.busy && <Spinner size={11} />} Save
                </button>
                <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => { setDescDraft(project.description); setEditingDesc(false); }}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="group/desc flex items-start gap-2">
              {project.description ? (
                <p className="min-w-0 flex-1 text-xs leading-relaxed whitespace-pre-wrap text-fg-2">{project.description}</p>
              ) : (
                <button
                  type="button"
                  data-edit-project-description
                  onClick={() => setEditingDesc(true)}
                  className="text-left text-xs text-fg-3 transition-colors hover:text-fg-2"
                >
                  Add a project description so Helm carries it into every turn…
                </button>
              )}
              {project.description && (
                <button
                  type="button"
                  data-edit-project-description
                  aria-label="Edit project description"
                  title="Edit description"
                  onClick={() => setEditingDesc(true)}
                  className="icon-btn size-7 shrink-0 opacity-0 transition-opacity group-hover/desc:opacity-100 focus-visible:opacity-100"
                >
                  <Pencil size={11} />
                </button>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="icon-btn size-7"
            title={`Edit ${project.name}`}
            aria-label={`Edit project ${project.name}`}
            onClick={onEditProject}
          >
            <Pencil size={12} />
          </button>
          <button
            type="button"
            className="icon-btn size-7"
            title="Collapse project context"
            aria-label="Collapse project context"
            onClick={onCollapse}
          >
            <ChevronUp size={13} />
          </button>
        </div>
      </div>

      {/* Project memories (Matters) */}
      <div data-project-memories className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <Brain size={12} className="shrink-0 text-fg-3" />
          <h3 className="section-title flex-1">
            Memories <span className="tnum text-fg-3">{projectMemories.length}</span>
          </h3>
          {loadingMemories && <Spinner size={11} />}
          <button
            type="button"
            data-add-project-memory
            onClick={() => setAddingMemory((open) => !open)}
            className="btn btn-ghost h-7 gap-1 px-2 text-2xs text-fg-2 hover:text-fg"
          >
            {addingMemory ? <><X size={11} /> Close</> : <><Plus size={11} /> Add memory</>}
          </button>
        </div>

        {addingMemory && (
          <form
            data-project-memory-form
            onSubmit={createMemory}
            className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-2.5 shadow-card"
          >
            <input
              autoFocus
              aria-label="Memory title"
              maxLength={200}
              placeholder="Title (e.g. Deploy freeze window, API auth model…)"
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              className="field h-7 text-xs"
            />
            <input
              aria-label="Memory summary"
              maxLength={500}
              placeholder="One-line summary loaded into every turn"
              value={newSummary}
              onChange={(event) => setNewSummary(event.target.value)}
              className="field h-7 text-xs"
            />
            <textarea
              aria-label="Memory details"
              rows={2}
              placeholder="Details (optional)"
              value={newBody}
              onChange={(event) => setNewBody(event.target.value)}
              className="field min-h-[48px] resize-none py-1.5 text-xs"
            />
            <div className="flex items-center justify-end gap-1.5">
              <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => setAddingMemory(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary h-6 px-2.5 text-xs" disabled={action.busy || !newTitle.trim()}>
                {action.busy && <Spinner size={11} />} Save memory
              </button>
            </div>
          </form>
        )}

        {projectMemories.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {projectMemories.map((matter) => (
              <li
                key={matter.id}
                data-project-memory={matter.id}
                className="group/mem rounded-lg border border-line bg-surface px-2.5 py-2"
              >
                {editingMemoryId === matter.id ? (
                  <form onSubmit={(event) => saveEditMemory(matter, event)} className="flex flex-col gap-1.5">
                    <input
                      autoFocus
                      aria-label="Edit memory title"
                      maxLength={200}
                      value={editTitle}
                      onChange={(event) => setEditTitle(event.target.value)}
                      className="field h-7 text-xs"
                    />
                    <input
                      aria-label="Edit memory summary"
                      maxLength={500}
                      placeholder="Summary"
                      value={editSummary}
                      onChange={(event) => setEditSummary(event.target.value)}
                      className="field h-7 text-xs"
                    />
                    <input
                      aria-label="Add a note"
                      placeholder="Append a note to the timeline (optional)"
                      value={editNote}
                      onChange={(event) => setEditNote(event.target.value)}
                      className="field h-7 text-xs"
                    />
                    <div className="flex items-center justify-end gap-1.5 pt-0.5">
                      <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => setEditingMemoryId(undefined)}>
                        Cancel
                      </button>
                      <button type="submit" className="btn btn-primary h-6 px-2 text-xs" disabled={action.busy || !editTitle.trim()}>
                        Save
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-fg">{matter.title}</p>
                      {matter.summary && <p className="mt-0.5 line-clamp-2 text-2xs leading-snug text-fg-2">{matter.summary}</p>}
                    </div>
                    <span className="shrink-0 text-2xs text-fg-3 tnum group-hover/mem:hidden group-focus-within/mem:hidden">
                      {shortTime(matter.lastOccurredAt)}
                    </span>
                    <div className="hidden shrink-0 items-center gap-0.5 group-hover/mem:flex group-focus-within/mem:flex">
                      <button
                        type="button"
                        data-edit-project-memory={matter.id}
                        aria-label={`Edit ${matter.title}`}
                        title="Edit memory"
                        disabled={action.busy}
                        onClick={() => startEditMemory(matter)}
                        className="icon-btn size-6"
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        type="button"
                        data-untag-project-memory={matter.id}
                        aria-label={`Remove ${matter.title} from ${project.name}`}
                        title={`Remove from ${project.name}`}
                        disabled={action.busy}
                        onClick={() => untagMemory(matter)}
                        className="icon-btn size-6"
                      >
                        <Unlink size={11} />
                      </button>
                      <button
                        type="button"
                        data-archive-project-memory={matter.id}
                        aria-label={`Archive ${matter.title}`}
                        title="Archive memory"
                        disabled={action.busy}
                        onClick={() => archiveMemory(matter)}
                        className="icon-btn size-6"
                      >
                        <Archive size={11} />
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : !addingMemory && (
          <p className="rounded-lg border border-dashed border-line px-3 py-2 text-xs text-fg-3">
            No project memories yet. Add one above or ask Helm to remember something in this chat.
          </p>
        )}
      </div>

      {/* Compact active tasks in this project */}
      {projectTasks.length > 0 && (
        <div data-project-tasks className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <ListTodo size={12} className="shrink-0 text-fg-3" />
            <h3 className="section-title flex-1">
              Active tasks <span className="tnum text-fg-3">{projectTasks.length}</span>
            </h3>
          </div>
          <div className="flex flex-col gap-0.5">
            {projectTasks.map((task) => (
              <div
                key={task.id}
                data-project-task={task.id}
                className="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-hover"
              >
                <TaskStatusMenu task={task} size={13} className="-mx-1.5" />
                <button
                  type="button"
                  onClick={() => onOpenTask(task.id)}
                  className={cx("flex min-h-7 min-w-0 flex-1 items-center gap-2 text-left text-xs text-fg-2 hover:text-fg focus-visible:outline-none")}
                >
                  <span className="shrink-0 font-mono text-2xs text-fg-3 tnum">{task.key}</span>
                  <span className="min-w-0 flex-1 truncate font-medium text-fg">{task.title}</span>
                  <span className="shrink-0 text-2xs text-fg-3">{taskStatuses[task.status]}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
