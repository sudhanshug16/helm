import { useEffect, useState } from "react";
import { Check, Copy, Github, KeyRound, Plus, RefreshCw, Slack, Trash2, Webhook, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  HubWebhookSourceSlugSchema,
  THREAD_LINK_KIND_REGEX,
  type HubEventScope,
  type HubWebhookSource,
  type HubWebhookSourceCreateInput,
  type HubWebhookSourceId,
  type HubWebhookSourceKind,
  type HubWebhookSourceUpdateInput,
} from "@helm/protocol";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { errorText, useHelmStore, type HelmState } from "../store/useHelmStore";
import { EmptyState, Panel, Pill, Segmented, Spinner, Toggle, useAction, useCopy } from "./ui";

/* ------------------------------- pure helpers ------------------------------ */

type CallSystem = HelmState["callSystem"];

export interface HubWebhookCreateForm {
  kind: HubWebhookSourceKind;
  name: string;
  slug: string;
  scope: HubEventScope;
  linkKind: string;
  externalIdPath: string;
  defaultTopic: string;
  generateSecret: boolean;
  secret: string;
}

export function emptyHubWebhookForm(): HubWebhookCreateForm {
  return {
    kind: "generic",
    name: "",
    slug: "",
    scope: "shared",
    linkKind: "",
    externalIdPath: "",
    defaultTopic: "",
    generateSecret: true,
    secret: "",
  };
}

/** Auto-slugify a display name for live `/webhooks/<slug>` previews. */
export function slugifyWebhookName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Source kinds offered in the Create form (GitHub is Developer Mode only). */
export function availableHubWebhookKinds(developerMode: boolean): HubWebhookSourceKind[] {
  return developerMode ? ["slack", "generic", "github"] : ["slack", "generic"];
}

export function hubWebhookKindLabel(kind: HubWebhookSourceKind): string {
  switch (kind) {
    case "github":
      return "GitHub";
    case "slack":
      return "Slack";
    case "generic":
      return "Generic event source";
  }
}

export function hubWebhookShortKindLabel(kind: HubWebhookSourceKind): string {
  switch (kind) {
    case "github":
      return "GitHub";
    case "slack":
      return "Slack";
    case "generic":
      return "Generic";
  }
}

/** Validate the Create Webhook form and produce a typed `hub.webhooks.create` payload. */
export function buildHubWebhookCreateInput(
  form: HubWebhookCreateForm,
  developerMode: boolean,
): { input?: HubWebhookSourceCreateInput; error?: string } {
  const name = form.name.trim();
  if (!name) return { error: "Enter a name for this webhook source." };

  const kind: HubWebhookSourceKind = !developerMode && form.kind === "github" ? "generic" : form.kind;
  const slug = form.slug.trim();
  if (slug && !HubWebhookSourceSlugSchema.safeParse(slug).success) {
    return { error: "Slug must be 2–64 lowercase letters, digits, - or _." };
  }

  const linkKind = form.linkKind.trim().toLowerCase();
  if (kind === "generic" && linkKind && !THREAD_LINK_KIND_REGEX.test(linkKind)) {
    return { error: "Link kind must use lowercase letters, digits, _, :, or - (e.g. linear_issue)." };
  }

  const externalIdPath = form.externalIdPath.trim();
  if (kind === "generic" && externalIdPath && !/^[A-Za-z0-9_.-]+$/.test(externalIdPath)) {
    return { error: "External ID path must be a dot-separated JSON path (e.g. data.id)." };
  }

  const defaultTopic = form.defaultTopic.trim();
  const customSecret = form.secret.trim();

  return {
    input: {
      name,
      kind,
      scope: form.scope,
      enabled: true,
      ...(slug ? { slug } : {}),
      ...(form.generateSecret ? { generateSecret: true } : customSecret ? { secret: customSecret } : {}),
      ...(kind === "generic" && linkKind ? { linkKind } : {}),
      ...(kind === "generic" && externalIdPath ? { externalIdPath } : {}),
      ...(kind === "generic" && defaultTopic ? { defaultTopic } : {}),
    },
  };
}

/* --------------------------------- actions --------------------------------- */

export const loadHubWebhooks = (callSystem: CallSystem, signal?: AbortSignal) =>
  callSystem("hub.webhooks.list", {}, signal);

export const createHubWebhook = (callSystem: CallSystem, input: HubWebhookSourceCreateInput) =>
  callSystem("hub.webhooks.create", input);

export const updateHubWebhook = (callSystem: CallSystem, input: HubWebhookSourceUpdateInput) =>
  callSystem("hub.webhooks.update", input);

export const deleteHubWebhook = (callSystem: CallSystem, id: HubWebhookSourceId) =>
  callSystem("hub.webhooks.delete", { id });

/* ----------------------------------- view ---------------------------------- */

function kindIcon(kind: HubWebhookSourceKind) {
  if (kind === "github") return Github;
  if (kind === "slack") return Slack;
  return Webhook;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const { copied, copy } = useCopy();
  return (
    <button
      type="button"
      className="btn h-6 shrink-0 px-2 text-xs"
      aria-label={`Copy ${label}`}
      onClick={() => copy(value)}
    >
      {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/**
 * Settings → Integrations panel for managing all Helm Hub durable webhook sources
 * (`hub.webhooks.list/create/update/delete`). Always visible so users can manage
 * Slack and generic event sources; offers GitHub in the create form when Developer Mode is on.
 */
export function HubWebhooksPanel({
  initialSources,
  initialError,
  defaultShowCreate = false,
}: {
  initialSources?: HubWebhookSource[];
  initialError?: string;
  defaultShowCreate?: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  const { callSystem, notify } = useHelmStore(
    useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify })),
  );
  const [sources, setSources] = useState<HubWebhookSource[] | undefined>(initialSources);
  const [loadError, setLoadError] = useState<string | undefined>(initialError);
  const [showCreate, setShowCreate] = useState(defaultShowCreate);
  const [form, setForm] = useState<HubWebhookCreateForm>(emptyHubWebhookForm);
  const [formError, setFormError] = useState<string>();
  const [createdBanner, setCreatedBanner] = useState<{ source: HubWebhookSource; secret?: string }>();
  const [confirmDelete, setConfirmDelete] = useState<string>();

  const refreshAction = useAction();
  const createAction = useAction();
  const rowAction = useAction();

  // If Developer Mode turns off while "github" is selected in the Create form, reset to "generic".
  useEffect(() => {
    if (!developerMode && form.kind === "github") {
      setForm((prev) => ({ ...prev, kind: "generic" }));
    }
  }, [developerMode, form.kind]);

  useEffect(() => {
    if (initialSources !== undefined || initialError !== undefined) return;
    const controller = new AbortController();
    loadHubWebhooks(callSystem, controller.signal).then(
      (res) => {
        if (controller.signal.aborted) return;
        setSources(Array.isArray(res?.sources) ? res.sources : []);
        setLoadError(undefined);
      },
      (reason: unknown) => {
        if (!controller.signal.aborted) setLoadError(errorText(reason));
      },
    );
    return () => controller.abort();
  }, [callSystem, initialSources, initialError]);

  const reload = () => {
    void refreshAction.run(async () => {
      const res = await loadHubWebhooks(callSystem);
      setSources(Array.isArray(res?.sources) ? res.sources : []);
      setLoadError(undefined);
    });
  };

  const handleCreate = (event: React.FormEvent) => {
    event.preventDefault();
    const { input, error } = buildHubWebhookCreateInput(form, developerMode);
    if (error || !input) {
      setFormError(error);
      return;
    }
    setFormError(undefined);
    void createAction.run(async () => {
      const result = await createHubWebhook(callSystem, input);
      setSources((prev) => [result.source, ...(prev ?? []).filter((s) => s.id !== result.source.id)]);
      setCreatedBanner({ source: result.source, secret: result.secret });
      setForm(emptyHubWebhookForm());
      setShowCreate(false);
      notify(`Created Hub webhook ${result.source.name}`);
    });
  };

  const handleToggleEnabled = (source: HubWebhookSource) => {
    void rowAction.run(async () => {
      const nextEnabled = !source.enabled;
      const result = await updateHubWebhook(callSystem, { id: source.id, enabled: nextEnabled });
      setSources((prev) => (prev ?? []).map((item) => (item.id === result.source.id ? result.source : item)));
      notify(nextEnabled ? `Enabled ${result.source.name}` : `Paused ${result.source.name}`);
    });
  };

  const handleDelete = (source: HubWebhookSource) => {
    void rowAction.run(async () => {
      setConfirmDelete(undefined);
      await deleteHubWebhook(callSystem, source.id);
      setSources((prev) => (prev ?? []).filter((item) => item.id !== source.id));
      if (createdBanner?.source.id === source.id) setCreatedBanner(undefined);
      notify(`Deleted ${source.name}`);
    });
  };

  const kinds = availableHubWebhookKinds(developerMode);
  const effectiveSlug = form.slug.trim() || slugifyWebhookName(form.name) || "<slug>";

  return (
    <Panel
      title="Helm Hub webhooks"
      icon={Webhook}
      actions={
        <>
          {sources && <span className="text-xs text-fg-3 tnum">{sources.length}</span>}
          <button
            type="button"
            className="btn btn-ghost h-6 px-2 text-xs"
            aria-label="Refresh Hub webhooks"
            disabled={refreshAction.busy}
            onClick={reload}
          >
            {refreshAction.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Refresh
          </button>
          {sources && (
            <button
              type="button"
              className="btn h-6 px-2 text-xs"
              aria-expanded={showCreate}
              onClick={() => {
                setFormError(undefined);
                setShowCreate((v) => !v);
              }}
            >
              <Plus size={12} /> New webhook
            </button>
          )}
        </>
      }
    >
      {/* One-time reveal banner right after creation */}
      {createdBanner && (
        <div
          role="status"
          aria-label="New Hub webhook credentials"
          className="flex flex-col gap-2.5 border-b border-line bg-warn-soft/25 p-4"
        >
          <div className="flex items-center gap-2">
            <KeyRound size={13} className="text-warn" aria-hidden />
            <span className="text-xs font-semibold text-fg">
              Created {createdBanner.source.name}
            </span>
            <button
              type="button"
              className="icon-btn ml-auto size-5"
              aria-label="Dismiss new webhook credentials"
              onClick={() => setCreatedBanner(undefined)}
            >
              <X size={11} />
            </button>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-2xs text-fg-3">Webhook URL</span>
            <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-field px-3 py-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable">
                {createdBanner.source.webhookUrl}
              </code>
              <CopyButton value={createdBanner.source.webhookUrl} label="new webhook URL" />
            </div>
          </div>
          {createdBanner.secret && (
            <div className="flex flex-col gap-1">
              <span className="text-2xs text-warn">
                Signing secret (shown once — copy now, it won’t be shown again)
              </span>
              <div className="flex min-w-0 items-center gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-warn)_40%,transparent)] bg-warn-soft/40 px-3 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable">
                  {createdBanner.secret}
                </code>
                <CopyButton value={createdBanner.secret} label="new webhook secret" />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Inline create form */}
      {showCreate && (
        <form
          aria-label="Create Helm Hub webhook"
          className="flex flex-col gap-3 border-b border-line bg-field/40 p-4 animate-fade-in"
          onSubmit={handleCreate}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="label">
              Kind
              <select
                aria-label="Webhook kind"
                className="field text-sm"
                value={form.kind}
                onChange={(e) => {
                  setForm((prev) => ({ ...prev, kind: e.target.value as HubWebhookSourceKind }));
                  setFormError(undefined);
                }}
              >
                {kinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {hubWebhookKindLabel(kind)}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-fg-2">Scope</span>
              <Segmented
                label="Webhook scope"
                value={form.scope}
                onChange={(scope) => setForm((prev) => ({ ...prev, scope }))}
                options={[
                  { value: "shared", label: "Shared" },
                  { value: "personal", label: "Personal" },
                ]}
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="label">
              Name
              <input
                aria-label="Webhook name"
                className="field text-sm"
                required
                value={form.name}
                onChange={(e) => {
                  setForm((prev) => ({ ...prev, name: e.target.value }));
                  setFormError(undefined);
                }}
                placeholder={
                  form.kind === "slack"
                    ? "Team Slack"
                    : form.kind === "github"
                      ? "GitHub PRs"
                      : "Linear issues"
                }
              />
            </label>
            <label className="label">
              Slug <span className="text-2xs font-normal text-fg-3">optional</span>
              <input
                aria-label="Webhook slug"
                className="field font-mono text-sm"
                spellCheck={false}
                value={form.slug}
                onChange={(e) => {
                  setForm((prev) => ({ ...prev, slug: e.target.value }));
                  setFormError(undefined);
                }}
                placeholder={slugifyWebhookName(form.name) || "linear-issues"}
              />
              <span className="text-2xs font-normal text-fg-3">
                Endpoint: <span className="font-mono text-fg-2">/webhooks/{effectiveSlug}</span>
              </span>
            </label>
          </div>

          {form.kind === "generic" && (
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="label">
                Link kind <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Webhook link kind"
                  className="field font-mono text-xs"
                  spellCheck={false}
                  value={form.linkKind}
                  onChange={(e) => setForm((prev) => ({ ...prev, linkKind: e.target.value }))}
                  placeholder="linear_issue"
                />
              </label>
              <label className="label">
                External ID path <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="External ID JSON path"
                  className="field font-mono text-xs"
                  spellCheck={false}
                  value={form.externalIdPath}
                  onChange={(e) => setForm((prev) => ({ ...prev, externalIdPath: e.target.value }))}
                  placeholder="data.id"
                />
              </label>
              <label className="label">
                Default topic <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Default event topic"
                  className="field font-mono text-xs"
                  spellCheck={false}
                  value={form.defaultTopic}
                  onChange={(e) => setForm((prev) => ({ ...prev, defaultTopic: e.target.value }))}
                  placeholder="linear.issue"
                />
              </label>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Toggle
              name="hub-webhook-generate-secret"
              checked={form.generateSecret}
              onChange={(generateSecret) => setForm((prev) => ({ ...prev, generateSecret }))}
              label="Auto-generate signing secret"
              description="Creates a random secret on Helm Hub and displays it once after creation."
            />
            {!form.generateSecret && (
              <label className="label pl-[42px]">
                Custom signing secret <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Custom signing secret"
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  className="field font-mono text-sm"
                  value={form.secret}
                  onChange={(e) => setForm((prev) => ({ ...prev, secret: e.target.value }))}
                  placeholder="Leave blank for unsigned webhook"
                />
              </label>
            )}
          </div>

          {formError && (
            <p role="alert" className="text-2xs text-warn">
              {formError}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              className="btn btn-ghost h-7 px-2.5 text-xs"
              onClick={() => {
                setShowCreate(false);
                setFormError(undefined);
              }}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary h-7 px-3 text-xs" disabled={createAction.busy}>
              {createAction.busy ? <Spinner size={11} className="text-primary-ink" /> : <Plus size={12} />}
              Create webhook
            </button>
          </div>
        </form>
      )}

      {/* List of configured webhook sources */}
      {sources ? (
        sources.length ? (
          <ul className="divide-y divide-line" aria-label="Configured Hub webhooks">
            {sources.map((source) => {
              const Icon = kindIcon(source.kind);
              return (
                <li
                  key={source.id}
                  data-hub-webhook={source.id}
                  className="flex flex-wrap items-center gap-3 px-4 py-2.5"
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-2">
                    <Icon size={13} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-fg">{source.name}</span>
                      <Pill>{hubWebhookShortKindLabel(source.kind)}</Pill>
                      <Pill tone={source.scope === "shared" ? "info" : "quiet"}>
                        {source.scope === "shared" ? "Shared" : "Personal"}
                      </Pill>
                      {source.linkKind && (
                        <Pill className="font-mono">{source.linkKind}</Pill>
                      )}
                      {source.hasSecret && <Pill tone="ok">Signed</Pill>}
                      {!source.enabled && <Pill>Paused</Pill>}
                    </div>
                    <p
                      className="mt-0.5 truncate font-mono text-2xs text-fg-3 selectable"
                      title={source.webhookUrl}
                    >
                      {source.webhookUrl}
                      {source.externalIdPath ? ` · id: ${source.externalIdPath}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <CopyButton value={source.webhookUrl} label={`URL for ${source.name}`} />
                    <button
                      type="button"
                      className="btn btn-ghost h-6 px-2 text-xs"
                      aria-label={source.enabled ? `Pause ${source.name}` : `Enable ${source.name}`}
                      disabled={rowAction.busy}
                      onClick={() => handleToggleEnabled(source)}
                    >
                      {source.enabled ? "Pause" : "Enable"}
                    </button>
                    {confirmDelete === source.id ? (
                      <button
                        type="button"
                        className="btn btn-danger h-6 px-2 text-xs"
                        autoFocus
                        disabled={rowAction.busy}
                        onBlur={() => setConfirmDelete(undefined)}
                        onClick={() => handleDelete(source)}
                      >
                        Delete?
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="icon-btn size-6 hover:text-bad"
                        title="Delete webhook"
                        aria-label={`Delete ${source.name}`}
                        onClick={() => setConfirmDelete(source.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            compact
            icon={Webhook}
            title="No Helm Hub webhooks yet"
            action={
              !showCreate ? (
                <button type="button" className="btn h-7" onClick={() => setShowCreate(true)}>
                  <Plus size={12} /> New webhook
                </button>
              ) : undefined
            }
          >
            Receive Slack, Linear, Stripe, or custom JSON events on Helm Hub — queued durably even while your pod sleeps.
          </EmptyState>
        )
      ) : loadError ? (
        <div className="flex flex-col gap-1 p-4">
          <p className="text-sm text-fg-3">
            Connect Helm Hub in Settings → Helm Hub to create durable, internet-exposed webhooks.
          </p>
          <p className="truncate text-2xs text-fg-3" title={loadError}>
            {loadError}
          </p>
        </div>
      ) : (
        <div className="grid h-20 place-items-center">
          <Spinner />
        </div>
      )}
    </Panel>
  );
}
