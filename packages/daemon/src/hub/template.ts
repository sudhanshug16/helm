import { guideSlug, sourceId, type HelmCore } from "@helm/core";
import {
  DEFAULT_CATCH_ALL_RULE_ID,
  DEFAULT_MAIN_AGENT_ID,
  DictationPolishProvider,
  DictationProvider,
  HUB_TEMPLATE_APPLIED_KEY,
  HubMasterTemplateSchema,
  HubTemplateAppliedStateSchema,
  RoutingSource,
  type DictationConfig,
  type DictationConfigPatch,
  type HubConfig,
  type HubConfigPatch,
  type HubMasterTemplate,
  type HubTemplateAppliedState,
  type HubTemplateApplyResult,
  type HubMasterTemplateInput,
  type HubTemplateChecklistItem,
  type HubTemplateExportInput,
  type HubTemplateExportResult,
  type HubTemplateMcpSecret,
  type HubTemplateMcpServer,
  type HubTemplateOnboardingStep,
  type McpOAuthState,
  type McpServerConfig,
  type WebApp,
  type WebAppUpsertInput,
} from "@helm/protocol";
import type { Logger } from "../util/log";

/**
 * Helm Hub Master Template: fetch the org template, evaluate a live onboarding
 * checklist, and apply it to this pod idempotently and non-destructively.
 *
 * Every template item this pod has seen is recorded (by a namespaced id) in the
 * local setting `local.hub.templateApplied`, so a re-sync never re-adds what the
 * user deleted and never touches what the user customized: items are only ever
 * created when missing, never updated.
 */

/** Source of the evidence a template fact or note became. */
const templateSource = (kind: "fact" | "block", id: string) => `hub-template:${kind}:${id}`;
/** An older Helm stored template facts under this entity, one predicate per fact. */
const OLD_TEMPLATE_ENTITY = "workspace";
const OLD_TEMPLATE_PREFIX = "template.";
/** Recorded with the applied ids for each skill made of a template's `guide:<slug>` note, so the next template has it again. */
const APPLIED_SKILL = "skill:";
/** Recorded on MCP servers and memories created from the template. */
export const TEMPLATE_AUTHOR = "hub-template";

const MAX_DICTIONARY = 200;
const MAX_SNIPPETS = 100;

export interface HubTemplateDeps {
  core: Pick<HelmCore, "settings" | "roles" | "matters" | "skills" | "habits" | "oldMemory" | "clock" | "listRoutingRules" | "upsertRoutingRule" | "getDefaultRoleId">;
  webApps: { listApps(): WebApp[]; upsertApp(input: WebAppUpsertInput): unknown };
  mcp: { get(id: string): McpServerConfig | undefined; register(input: unknown): McpServerConfig };
  /** OAuth sign-in state per MCP server, for servers the template marks `oauth`. */
  mcpOAuthState?: (serverId: string) => McpOAuthState | undefined;
  secrets: { has(name: string): boolean };
  dictation: { getConfig(): DictationConfig; setConfig(patch: DictationConfigPatch): unknown };
  /** Hub settings, for `dictation.proxyViaHub`. */
  hub?: { getConfig(): HubConfig; configure(patch: HubConfigPatch): Promise<unknown> };
  /** Shared automations present on this pod, for `pinnedSharedAutomations`. */
  automations?: { has(id: string): boolean };
  /** PATH lookup for harness detection (default `Bun.which`). */
  which?: (command: string) => string | null | undefined;
  logger?: Logger;
}

/** The template from `GET /api/template` (`null` when the org has not published one). */
export async function fetchHubTemplate(hubClient: { requestJson<T>(path: string): Promise<T> }): Promise<HubMasterTemplate | null> {
  const body = await hubClient.requestJson<{ template?: unknown }>("/api/template");
  if (body?.template === null || body?.template === undefined) return null;
  return HubMasterTemplateSchema.parse(body.template);
}

/** Publish a template to the hub (`PUT /api/admin/template`, admin only) and return what it stored. */
export async function publishHubTemplate(
  hubClient: { requestJson<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> },
  template: HubMasterTemplate,
): Promise<HubMasterTemplate> {
  const { updatedAt: _stamped, ...body } = HubMasterTemplateSchema.parse(template);
  const res = await hubClient.requestJson<{ template?: unknown }>("/api/admin/template", { method: "PUT", body });
  return HubMasterTemplateSchema.parse(res?.template);
}

export function readAppliedState(core: Pick<HelmCore, "settings">): HubTemplateAppliedState | null {
  const parsed = HubTemplateAppliedStateSchema.safeParse(core.settings.get<unknown>(HUB_TEMPLATE_APPLIED_KEY, null));
  return parsed.success ? parsed.data : null;
}

const which = (deps: HubTemplateDeps, command: string): boolean => {
  try {
    return !!(deps.which ?? ((c: string) => Bun.which(c)))(command);
  } catch {
    return false;
  }
};

const secretTargets = (server: HubTemplateMcpServer) => server.requiredSecrets ?? [];
/** The template wants each teammate to sign in to this (HTTP) server with OAuth 2.1. */
export const templateUsesOAuth = (server: HubTemplateMcpServer | undefined): boolean =>
  !!server && server.transport === "http" && !!server.oauth && server.oauth.enabled !== false;

const oauthDetail: Record<McpOAuthState, string> = {
  authorized: "Signed in with OAuth",
  disconnected: "Sign in with your browser (OAuth 2.1)",
  pending: "Finish signing in in your browser",
  expired: "OAuth session expired — sign in again",
  error: "OAuth sign-in failed — try again",
};

/**
 * Live onboarding checklist: every `onboardingSteps` item, plus auto-generated
 * rows for each MCP `requiredSecrets` key, each recommended harness, and each
 * pinned shared automation not already covered by an explicit step.
 */
export function evaluateTemplateChecklist(template: HubMasterTemplate, deps: HubTemplateDeps): HubTemplateChecklistItem[] {
  const apps = deps.webApps.listApps();
  const harnessById = new Map(template.recommendedHarnesses.map((h) => [h.id, h]));
  const serverById = new Map(template.mcpServers.map((s) => [s.id, s]));
  const secretByKey = new Map(template.mcpServers.flatMap((s) => secretTargets(s).map((sec) => [sec.key, { ...sec, server: s }] as const)));
  const items: HubTemplateChecklistItem[] = [];
  const covered = new Set<string>();

  const secretStatus = (key: string) => {
    const done = deps.secrets.has(key);
    const hint = secretByKey.get(key)?.hint;
    return { done, detail: done ? `Saved as secret:${key}` : `Missing secret:${key}${hint ? ` — ${hint}` : ""}` };
  };
  const oauthStatus = (serverId: string) => {
    const state = deps.mcpOAuthState?.(serverId) ?? "disconnected";
    return { done: state === "authorized", detail: oauthDetail[state] };
  };
  const harnessStatus = (command: string, installHint?: string) => {
    const done = which(deps, command);
    return { done, detail: done ? `\`${command}\` found on PATH` : installHint ?? `Install \`${command}\`` };
  };

  for (const step of template.onboardingSteps) {
    const base = { id: step.id, title: step.title, kind: step.kind, ...(step.description ? { description: step.description } : {}), ...(step.refId ? { refId: step.refId } : {}) };
    const ref = step.refId;
    let status: { done: boolean; detail?: string };
    switch (step.kind) {
      case "web_app": {
        const app = ref ? apps.find((a) => a.id === ref) : undefined;
        status = ref
          ? { done: !!app, detail: app ? `Added. If you haven't yet, open ${app.url} in your browser and sign in` : "Apply the template to add it" }
          : { done: false, detail: "Manual step" };
        break;
      }
      case "secret":
        if (ref) covered.add(`secret:${ref}`);
        status = ref ? secretStatus(ref) : { done: false, detail: "Manual step" };
        break;
      case "harness": {
        const harness = ref ? harnessById.get(ref) : undefined;
        if (harness) covered.add(`harness:${harness.id}`);
        status = ref ? harnessStatus(harness?.command ?? ref, harness?.installHint) : { done: false, detail: "Manual step" };
        break;
      }
      case "mcp": {
        const registered = ref ? deps.mcp.get(ref) : undefined;
        const missing = ref ? (serverById.get(ref)?.requiredSecrets ?? []).filter((s) => !deps.secrets.has(s.key)) : [];
        const oauth = !!ref && templateUsesOAuth(serverById.get(ref));
        if (oauth) covered.add(`mcp-oauth:${ref}`);
        status = !ref
          ? { done: false, detail: "Manual step" }
          : !registered
            ? { done: false, detail: "Apply the template to register this MCP server" }
            : missing.length
              ? { done: false, detail: `Missing ${missing.map((s) => `secret:${s.key}`).join(", ")}` }
              : oauth
                ? oauthStatus(ref)
                : { done: true, detail: "Registered and credentialed" };
        break;
      }
      default:
        status = { done: false, detail: "Manual step — complete it on this device" };
    }
    items.push({ ...base, done: status.done, ...(status.detail ? { detail: status.detail } : {}) });
  }

  for (const [key, secret] of secretByKey) {
    if (covered.has(`secret:${key}`)) continue;
    const status = secretStatus(key);
    items.push({
      id: `secret:${key}`,
      title: `Add ${secret.label}`,
      description: `Needed by the ${secret.server.name} MCP server${secret.hint ? `. ${secret.hint}` : ""}`,
      kind: "secret",
      refId: key,
      ...status,
    });
  }

  for (const server of template.mcpServers) {
    if (!templateUsesOAuth(server) || covered.has(`mcp-oauth:${server.id}`)) continue;
    const registered = !!deps.mcp.get(server.id);
    const scopes = server.oauth?.scopes?.length ? ` · scopes ${server.oauth.scopes.join(" ")}` : "";
    items.push({
      id: `mcp-oauth:${server.id}`,
      title: `Sign in to ${server.name}`,
      description: `Connect your own ${server.name} account (OAuth 2.1) — no shared API keys${scopes}`,
      kind: "mcp",
      refId: server.id,
      ...(registered ? oauthStatus(server.id) : { done: false, detail: "Apply the template to register this MCP server, then sign in" }),
    });
  }

  for (const harness of template.recommendedHarnesses) {
    if (covered.has(`harness:${harness.id}`)) continue;
    const status = harnessStatus(harness.command, harness.installHint);
    items.push({
      id: `harness:${harness.id}`,
      title: `Install ${harness.name}`,
      description: `${harness.required ? "Required" : "Recommended"} · \`${harness.command}\`${harness.docsUrl ? ` · ${harness.docsUrl}` : ""}`,
      kind: "harness",
      refId: harness.id,
      ...status,
    });
  }

  if (deps.automations) {
    for (const automationId of template.pinnedSharedAutomations) {
      const done = deps.automations.has(automationId);
      items.push({
        id: `automation:${automationId}`,
        title: `Shared automation ${automationId}`,
        kind: "automation",
        refId: automationId,
        done,
        detail: done ? "Synced from the shared automations repo" : "Sync with Helm Hub to pull it from the shared automations repo",
      });
    }
  }
  return items;
}

/** Comparable form of a URL (case-insensitive host, no trailing slash or fragment). */
export function normalizeTemplateUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return url.trim().replace(/\/+$/, "").toLowerCase();
  }
}

/** Secret reference for one MCP credential: `secret:<key>`, or `<prefix>${secret:<key>}`. */
export function templateSecretRef(secret: { key: string; prefix?: string | undefined }): string {
  return secret.prefix ? `${secret.prefix}\${secret:${secret.key}}` : `secret:${secret.key}`;
}

export interface ApplyHubTemplateOptions {
  dryRun?: boolean;
}

/**
 * Apply the Master Template: add missing web apps, routing rules, MCP
 * servers, memory, habits and dictation vocabulary. Never overwrites or deletes; items
 * this pod already applied once (even if since removed) are skipped.
 */
export async function applyHubMasterTemplate(
  template: HubMasterTemplate,
  deps: HubTemplateDeps,
  opts: ApplyHubTemplateOptions = {},
): Promise<HubTemplateApplyResult> {
  const dryRun = !!opts.dryRun;
  const { core } = deps;
  const prior = readAppliedState(core);
  const applied = new Set(prior?.appliedIds ?? []);
  const failures: HubTemplateChecklistItem[] = [];
  const counts = {
    addedWebApps: 0, addedRoutingRules: 0, addedMcpServers: 0,
    addedMemoryItems: 0, addedHabits: 0, addedDictionaryWords: 0, addedSnippets: 0, skippedExisting: 0,
  };
  const skip = (key: string) => {
    applied.add(key);
    counts.skippedExisting++;
  };
  const attempt = (key: string, title: string, fn: () => void): boolean => {
    try {
      fn();
      applied.add(key);
      return true;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      deps.logger?.warn("hub template item failed", { key, error: message });
      failures.push({ id: `apply-error:${key}`, title: `Could not apply ${title}`, kind: "error", refId: key, done: false, detail: message });
      return false;
    }
  };

  /* web apps */
  const apps = deps.webApps.listApps();
  const appUrls = new Set(apps.map((a) => normalizeTemplateUrl(a.url)));
  for (const app of template.webApps) {
    const key = `webApp:${app.id}`;
    if (applied.has(key) || apps.some((a) => a.id === app.id) || appUrls.has(normalizeTemplateUrl(app.url))) {
      skip(key);
      continue;
    }
    const ok = attempt(key, `web app ${app.name}`, () => {
      if (dryRun) return;
      deps.webApps.upsertApp({
        id: app.id,
        name: app.name,
        url: app.url,
        ...(app.iconUrl ? { icon: app.iconUrl } : {}),
        ...(app.showInTray !== undefined ? { showInDock: app.showInTray } : {}),
        ...(app.silentNotifications !== undefined ? { silentNotifications: app.silentNotifications } : {}),
      });
    });
    if (ok) {
      counts.addedWebApps++;
      appUrls.add(normalizeTemplateUrl(app.url));
    }
  }

  /* routing rules (all route to Helm's single canonical agent) */
  const targetRole = core.roles.get(core.getDefaultRoleId() ?? DEFAULT_MAIN_AGENT_ID);
  const rules = core.listRoutingRules().rules;
  for (const rule of template.routingRules) {
    const key = `rule:${rule.id}`;
    if (applied.has(key)) {
      skip(key);
      continue;
    }
    const source = RoutingSource.safeParse(rule.source);
    if (targetRole && source.success && rules.some((r) => r.name === rule.name ||
      (r.source === source.data && r.matchPattern === rule.pattern && r.targetRoleId === targetRole.id))) {
      skip(key);
      continue;
    }
    const ok = attempt(key, `routing rule ${rule.name}`, () => {
      if (!source.success) throw new Error(`unknown routing source "${rule.source}"`);
      if (!targetRole) throw new Error("pod has no configured Helm agent");
      if (dryRun) return;
      core.upsertRoutingRule({
        rule: {
          name: rule.name,
          source: source.data,
          matchPattern: rule.pattern,
          targetRoleId: targetRole.id,
          action: "wake_role",
          priority: rule.priority ?? 0,
          enabled: rule.enabled ?? true,
        },
      });
    });
    if (ok) counts.addedRoutingRules++;
  }

  /* MCP servers (credentials only ever as secret references) */
  for (const server of template.mcpServers) {
    const key = `mcp:${server.id}`;
    if (applied.has(key) || deps.mcp.get(server.id)) {
      skip(key);
      continue;
    }
    const ok = attempt(key, `MCP server ${server.name}`, () => {
      const headers: Record<string, string> = {};
      const env: Record<string, string> = {};
      for (const secret of secretTargets(server)) (secret.target === "header" ? headers : env)[secret.name] = templateSecretRef(secret);
      if (dryRun) return;
      deps.mcp.register({
        id: server.id,
        name: server.name,
        transport: server.transport,
        ...(server.url ? { url: server.url } : {}),
        ...(server.command ? { command: server.command } : {}),
        args: server.args ?? [],
        headers,
        env,
        enabled: true,
        registeredBy: TEMPLATE_AUTHOR,
        ...(server.oauth && server.transport === "http"
          ? { oauth: { enabled: server.oauth.enabled ?? true, scopes: server.oauth.scopes ?? [] } }
          : {}),
      });
    });
    if (ok) counts.addedMcpServers++;
  }

  /* memory: each fact and note is one Matter, and a note `guide:<name>` is a skill. Ids come from the template, so two pods of one person get the same. */
  for (const fact of template.memory.facts) {
    const key = `fact:${fact.id}`;
    const source = templateSource("fact", fact.id);
    if (applied.has(key) || core.matters.hasSource(source) || core.oldMemory.hasFact(OLD_TEMPLATE_ENTITY, `${OLD_TEMPLATE_PREFIX}${fact.id}`)) {
      skip(key);
      continue;
    }
    if (attempt(key, `shared fact ${fact.id}`, () => {
      if (dryRun) return;
      core.matters.create({
        id: sourceId("matter", source), title: "Team knowledge", summary: fact.content,
        evidence: { sourceKind: "migration", sourceKey: source, body: fact.content, metadata: { by: TEMPLATE_AUTHOR, tags: fact.tags ?? [] } },
      }, { seed: true });
    })) counts.addedMemoryItems++;
  }
  for (const block of template.memory.workingBlocks) {
    const key = `block:${block.id}`;
    const source = templateSource("block", block.id);
    const slug = block.content.trim() ? guideSlug(block.title) : undefined;
    const isSkill = !!slug && core.skills.covers(slug, "body", block.content);
    if (applied.has(key) || isSkill || core.matters.hasSource(source) || core.oldMemory.hasGlobalBlock(block.title)) {
      if (isSkill) applied.add(`${APPLIED_SKILL}${slug}`);
      skip(key);
      continue;
    }
    if (attempt(key, `note ${block.title}`, () => {
      if (dryRun) return;
      // A skill of that name with another text stays as it is, and the note becomes a Matter.
      if (slug && !core.skills.getBySlug(slug)) {
        core.skills.createFromGuide({ slug, body: block.content });
        applied.add(`${APPLIED_SKILL}${slug}`);
        return;
      }
      const body = block.content.trim() || block.title;
      core.matters.create({
        id: sourceId("matter", source), title: block.title, summary: body,
        evidence: { sourceKind: "migration", sourceKey: source, body, metadata: { by: TEMPLATE_AUTHOR, title: block.title } },
      }, { seed: true });
    })) counts.addedMemoryItems++;
  }

  /* habits: one the person has already, even archived, is not added again */
  const habits = new Set(core.habits.list({ includeArchived: true }).map((habit) => habit.contextSummary));
  for (const habit of template.habits) {
    const key = `habit:${habit.id}`;
    if (applied.has(key) || habits.has(habit.text)) {
      skip(key);
      continue;
    }
    if (attempt(key, `habit ${habit.id}`, () => { if (!dryRun) core.habits.seed(`hub-template:habit:${habit.id}`, habit.text); })) counts.addedHabits++;
  }

  /* dictation */
  const dictation = deps.dictation.getConfig();
  const tpl = template.dictation;
  const patch: DictationConfigPatch = {};
  /** Recorded as applied only once the dictation settings write succeeds. */
  const dictationKeys: string[] = [];
  const known = new Set(dictation.dictionary.map((w) => w.toLowerCase()));
  const newWords: string[] = [];
  for (const word of tpl.dictionaryWords) {
    const lower = word.toLowerCase();
    const key = `dict:${lower}`;
    if (applied.has(key) || known.has(lower)) {
      skip(key);
      continue;
    }
    if (dictation.dictionary.length + newWords.length >= MAX_DICTIONARY) break;
    newWords.push(word);
    known.add(lower);
    dictationKeys.push(key);
  }
  if (newWords.length) patch.dictionary = [...dictation.dictionary, ...newWords];
  const triggers = new Set(dictation.snippets.map((s) => s.trigger.toLowerCase()));
  const newSnippets: { trigger: string; replacement: string }[] = [];
  for (const snippet of tpl.snippets) {
    const lower = snippet.trigger.toLowerCase();
    const key = `snippet:${lower}`;
    if (applied.has(key) || triggers.has(lower)) {
      skip(key);
      continue;
    }
    if (dictation.snippets.length + newSnippets.length >= MAX_SNIPPETS) break;
    newSnippets.push({ trigger: snippet.trigger, replacement: snippet.expansion });
    triggers.add(lower);
    dictationKeys.push(key);
  }
  if (newSnippets.length) patch.snippets = [...dictation.snippets, ...newSnippets];
  // Defaults only fill fields the user never set, and only once (a later deliberate reset to "auto" sticks).
  const provider = tpl.defaultProvider ? DictationProvider.safeParse(tpl.defaultProvider) : undefined;
  if (provider?.success && provider.data !== "auto" && dictation.provider === "auto" && !applied.has("dictation:provider")) {
    patch.provider = provider.data;
    dictationKeys.push("dictation:provider");
  }
  const polishProvider = tpl.defaultPolishProvider ? DictationPolishProvider.safeParse(tpl.defaultPolishProvider) : undefined;
  if (polishProvider?.success && polishProvider.data !== "auto" && dictation.polishProvider === "auto" && !applied.has("dictation:polishProvider")) {
    patch.polishProvider = polishProvider.data;
    dictationKeys.push("dictation:polishProvider");
  }
  if (tpl.defaultPolishModel && !dictation.polishModel && !applied.has("dictation:polishModel")) {
    patch.polishModel = tpl.defaultPolishModel;
    dictationKeys.push("dictation:polishModel");
  }
  let dictationOk = true;
  if (!dryRun && Object.keys(patch).length) {
    try {
      deps.dictation.setConfig(patch);
    } catch (e) {
      dictationOk = false;
      const message = e instanceof Error ? e.message : String(e);
      deps.logger?.warn("hub template dictation update failed", { error: message });
      failures.push({ id: "apply-error:dictation", title: "Could not update dictation settings", kind: "error", done: false, detail: message });
    }
  }
  if (dictationOk) {
    for (const key of dictationKeys) applied.add(key);
    counts.addedDictionaryWords = newWords.length;
    counts.addedSnippets = newSnippets.length;
  }
  const wantProxyDictation = Boolean(tpl.proxyViaHub);
  // Explicit `template.proxyLlm` wins; otherwise `dictation.proxyViaHub` turns on both dictation and LLM proxying.
  const wantProxyLlm = template.proxyLlm ?? wantProxyDictation;
  if (deps.hub) {
    const hubCfg = deps.hub.getConfig();
    const hubPatch: { proxyDictation?: boolean; proxyLlm?: boolean } = {};
    const hubKeys: string[] = [];
    if (wantProxyDictation && !hubCfg.proxyDictation && !applied.has("hub:proxyDictation")) {
      hubPatch.proxyDictation = true;
      hubKeys.push("hub:proxyDictation");
    }
    if (wantProxyLlm && !hubCfg.proxyLlm && !applied.has("hub:proxyLlm")) {
      hubPatch.proxyLlm = true;
      hubKeys.push("hub:proxyLlm");
    }
    if (hubKeys.length) {
      if (dryRun) {
        for (const key of hubKeys) applied.add(key);
      } else {
        try {
          await deps.hub.configure(hubPatch);
          for (const key of hubKeys) applied.add(key);
        } catch (e) {
          failures.push({ id: "apply-error:hub:proxy", title: "Could not enable Hub proxying", kind: "error", done: false, detail: e instanceof Error ? e.message : String(e) });
        }
      }
    }
  }

  if (!dryRun) {
    core.settings.set(HUB_TEMPLATE_APPLIED_KEY, {
      version: template.version,
      appliedIds: [...applied].sort(),
      appliedAt: core.clock().toISOString(),
    } satisfies HubTemplateAppliedState);
  }

  return {
    appliedVersion: template.version,
    dryRun,
    ...counts,
    checklist: [...evaluateTemplateChecklist(template, deps), ...failures],
  };
}

/* -------------------------------------------------------------------------- */
/* Export: snapshot this pod into a Master Template                            */
/* -------------------------------------------------------------------------- */

/** What `exportHubMasterTemplate` reads (nothing is written). */
export interface HubTemplateExportDeps {
  core: Pick<HelmCore, "settings" | "matters" | "skills" | "oldMemory" | "listRoutingRules">;
  webApps: { listApps(): WebApp[] };
  mcp: { list(): McpServerConfig[] };
  dictation: { getConfig(): DictationConfig };
  hub?: { getConfig(): HubConfig };
}

const EXPORT_SECTIONS = ["webApps", "routingRules", "mcpServers", "memory", "dictation", "proxyLlm", "proxyDictation", "onboardingSteps"] as const;
const MAX_EXPORT_FACTS = 200;

/** Header names whose values are credentials. */
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|private-token)$|(token|secret|password|passwd|api[-_]?key|auth)/i;
/** Env var names whose values are credentials. */
const SENSITIVE_ENV = /(token|key|secret|password|passwd|auth|credential|cookie|session)/i;
/** `${secret:name}` / `${env:NAME}` placeholders embedded in a value. */
const EMBEDDED_REF_RE = /\$\{(secret|env):([^}]+)\}/;
/** Well-known credential formats, wherever they appear (args, URLs). */
const CREDENTIAL_SHAPES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/, /\bhk_[A-Za-z0-9_-]{6,}/, /\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{6,}/, /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/, /\bglpat-[A-Za-z0-9_-]{10,}/, /\bAIza[0-9A-Za-z_-]{20,}/, /\b(?:lin|pk|rk)_(?:api|live|test)_[A-Za-z0-9]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
const SENSITIVE_ARG_FLAG = /^--?[\w-]*(token|secret|password|passwd|api[-_]?key|auth|credential)[\w-]*$/i;
const SENSITIVE_ARG_INLINE = /^--?[\w-]*(token|secret|password|passwd|api[-_]?key|auth|credential)[\w-]*=/i;
const SENSITIVE_QUERY = /(token|secret|password|passwd|key|auth|sig|signature|session|code)/i;

const looksLikeCredential = (value: string) => CREDENTIAL_SHAPES.some((re) => re.test(value));

/** Lowercase id made of `[a-z0-9-]` (`fallback` when nothing is left). */
function slugify(value: string, fallback: string, max = 64): string {
  const slug = value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");
  return slug || fallback;
}

/** `base`, `base-2`, `base-3`, … — unique within `taken`. */
function uniqueId(base: string, taken: Set<string>, max = 120): string {
  let id = base.slice(0, max);
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, max - String(n).length - 1)}-${n}`;
  taken.add(id);
  return id;
}

const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

/** Drop credential-looking query parameters (and userinfo) from a URL; `undefined` if it is not a URL. */
function scrubUrl(url: string): { url: string | undefined; redacted: number } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url: undefined, redacted: 0 };
  }
  let redacted = 0;
  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
    redacted++;
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY.test(key) || looksLikeCredential(parsed.searchParams.get(key) ?? "")) {
      parsed.searchParams.delete(key);
      redacted++;
    }
  }
  if (parsed.hash && (SENSITIVE_QUERY.test(parsed.hash) || looksLikeCredential(parsed.hash))) {
    parsed.hash = "";
    redacted++;
  }
  if (looksLikeCredential(parsed.host) || looksLikeCredential(parsed.pathname)) return { url: undefined, redacted: redacted + 1 };
  return { url: parsed.toString(), redacted };
}

interface McpExport {
  server: HubTemplateMcpServer;
  /** Raw credential values stripped (each became a `requiredSecrets` placeholder). */
  redacted: number;
}

/** Turn one value (header / env) into a template secret, or `null` when it carries nothing to keep. */
function secretFromValue(serverId: string, target: "header" | "env", name: string, value: string): { secret: HubTemplateMcpSecret | null; redacted: boolean } {
  const sensitive = (target === "header" ? SENSITIVE_HEADER : SENSITIVE_ENV).test(name);
  const label = target === "header" ? `${name} header` : name;
  const whole = /^(secret|env):(.+)$/.exec(value.trim());
  const embedded = EMBEDDED_REF_RE.exec(value);
  const keyFrom = (ref: string) => ref.trim().replace(/[^\w./-]+/g, "_").slice(0, 120) || `${serverId}_${name}`;
  if (whole || embedded) {
    const [, kind, ref] = (whole ?? embedded) as RegExpExecArray;
    const key = kind === "env" ? keyFrom(ref!.toLowerCase()) : keyFrom(ref!);
    const prefix = embedded && !whole ? value.slice(0, embedded.index) : "";
    return {
      secret: { key, label: truncate(`${label} for ${serverId}`, 120), target, name, ...(prefix ? { prefix: prefix.slice(0, 40) } : {}) },
      redacted: false,
    };
  }
  if (!sensitive && !looksLikeCredential(value)) return { secret: null, redacted: false };
  const bearer = /^(bearer|token|basic)\s+/i.exec(value);
  return {
    secret: {
      key: `${serverId}_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`.slice(0, 120),
      label: truncate(`${label} for ${serverId}`, 120),
      hint: "Converted from a shared credential on the template author's pod — add your own.",
      target,
      name,
      ...(bearer ? { prefix: bearer[0].slice(0, 40) } : {}),
    },
    redacted: true,
  };
}

/** One MCP server, credentials reduced to per-teammate `requiredSecrets` (never values). */
export function exportMcpServer(cfg: McpServerConfig): McpExport | null {
  let redacted = 0;
  const secrets = new Map<string, HubTemplateMcpSecret>();
  const add = (target: "header" | "env", entries: Record<string, string>) => {
    for (const [name, value] of Object.entries(entries)) {
      const result = secretFromValue(cfg.id, target, name, value);
      if (result.redacted) redacted++;
      if (result.secret && !secrets.has(`${target}:${name}`)) secrets.set(`${target}:${name}`, result.secret);
    }
  };
  let url: string | undefined;
  if (cfg.transport === "http") {
    if (!cfg.url) return null;
    const scrubbed = scrubUrl(cfg.url);
    if (!scrubbed.url) return null;
    url = scrubbed.url;
    redacted += scrubbed.redacted;
    add("header", cfg.headers);
  } else {
    add("env", cfg.env);
  }
  const args: string[] = [];
  if (cfg.transport === "stdio") {
    for (let i = 0; i < cfg.args.length; i++) {
      const arg = cfg.args[i]!;
      if (SENSITIVE_ARG_FLAG.test(arg) && i + 1 < cfg.args.length) {
        args.push(arg);
        i++; // drop the flag's value
        redacted++;
        continue;
      }
      if (SENSITIVE_ARG_INLINE.test(arg) || looksLikeCredential(arg)) {
        redacted++;
        continue;
      }
      args.push(arg);
    }
  }
  const command = cfg.command?.trim();
  if (cfg.transport === "stdio" && !command) return null;
  const requiredSecrets = [...secrets.values()];
  const oauth = cfg.transport === "http" && cfg.oauth && cfg.oauth.enabled !== false
    ? { enabled: true, ...(cfg.oauth.scopes.length ? { scopes: [...cfg.oauth.scopes] } : {}) }
    : undefined;
  return {
    server: {
      id: cfg.id,
      name: truncate(cfg.name.trim() || cfg.id, 120),
      transport: cfg.transport,
      ...(url ? { url } : {}),
      ...(cfg.transport === "stdio" ? { command: command!, ...(args.length ? { args } : {}) } : {}),
      ...(requiredSecrets.length ? { requiredSecrets } : {}),
      ...(oauth ? { oauth } : {}),
    },
    redacted,
  };
}

/**
 * Snapshot this pod into a Master Template an admin can publish to Helm Hub: sidebar web apps,
 * routing rules (except catch-alls), MCP servers, global memory, dictation
 * vocabulary and Hub proxy flags, plus generated onboarding steps.
 *
 * Security: credential values never leave the pod. Secret references become `requiredSecrets`
 * (each teammate adds their own value); raw credential-looking headers, env vars, args and URL
 * query parameters are stripped and counted in `redactedSecrets`.
 */
export function exportHubMasterTemplate(deps: HubTemplateExportDeps, opts: HubTemplateExportInput = {}): HubTemplateExportResult {
  const include = Object.fromEntries(EXPORT_SECTIONS.map((k) => [k, opts.include?.[k] ?? true])) as Record<(typeof EXPORT_SECTIONS)[number], boolean>;
  let redactedSecrets = 0;
  const input: HubMasterTemplateInput = {
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.version ? { version: opts.version } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };

  /* web apps */
  const webApps: NonNullable<HubMasterTemplateInput["webApps"]> = [];
  if (include.webApps) {
    for (const app of [...deps.webApps.listApps()].sort((a, b) => a.order - b.order)) {
      const scrubbed = scrubUrl(app.url);
      redactedSecrets += scrubbed.redacted;
      if (!scrubbed.url) continue;
      webApps.push({
        id: app.id,
        name: app.name,
        url: scrubbed.url,
        ...(app.icon ? { iconUrl: app.icon } : {}),
        ...((app.showInDock ?? app.showInTray) !== undefined ? { showInTray: app.showInDock ?? app.showInTray } : {}),
        ...(app.silentNotifications !== undefined ? { silentNotifications: app.silentNotifications } : {}),
      });
    }
    input.webApps = webApps;
  }

  /* routing rules (all non-catch-all rules route into Helm) */
  if (include.routingRules) {
    const ids = new Set<string>();
    input.routingRules = deps.core.listRoutingRules().rules
      .filter((rule) => rule.id !== DEFAULT_CATCH_ALL_RULE_ID)
      .map((rule) => ({
        id: uniqueId(slugify(rule.name, "rule", 100), ids),
        name: truncate(rule.name, 120),
        source: rule.source,
        pattern: rule.matchPattern,
        ...(rule.priority ? { priority: rule.priority } : {}),
        ...(rule.enabled === false ? { enabled: false } : {}),
      }));
  }

  /* MCP servers */
  const mcpServers: HubTemplateMcpServer[] = [];
  if (include.mcpServers) {
    for (const cfg of deps.mcp.list()) {
      if (cfg.enabled === false) continue;
      const exported = exportMcpServer(cfg);
      if (!exported) continue;
      redactedSecrets += exported.redacted;
      mcpServers.push(exported.server);
    }
    input.mcpServers = mcpServers;
  }

  /* memory: what came from a template, and the Global rules and notes an older Helm stored, unless archived since. Always the text
     that was stored: titles, summaries and evidence of a Matter can hold what the Memory Writer took from private chats. */
  if (include.memory) {
    const { matters, skills, oldMemory } = deps.core;
    const old = oldMemory.teamKnowledge();
    const factIds = new Set<string>();
    const facts: { id: string; content: string; tags?: string[] }[] = [];
    const addFact = (id: string, content: string, tags?: string[]) =>
      facts.push({ id: uniqueId(id, factIds), content: truncate(content, 4000), ...(tags ? { tags } : {}) });
    for (const f of old.facts) {
      if (f.entity === OLD_TEMPLATE_ENTITY && f.predicate.startsWith(OLD_TEMPLATE_PREFIX)) addFact(f.predicate.slice(OLD_TEMPLATE_PREFIX.length), f.object.trim());
      else addFact(
        slugify(`${f.entity}-${f.predicate}`, "fact", 100),
        `${f.entity} ${f.predicate.replace(/[_.]+/g, " ")} ${f.object}`.trim(),
        f.entity === OLD_TEMPLATE_ENTITY ? undefined : [truncate(f.entity, 60)],
      );
    }
    for (const e of matters.fromSource(templateSource("fact", ""))) addFact(e.key, e.body);

    const blockIds = new Set<string>();
    const workingBlocks: { id: string; title: string; content: string }[] = [];
    const addNote = (id: string, title: string, content: string) =>
      workingBlocks.push({ id: uniqueId(id, blockIds), title: truncate(title, 120), content: content.slice(0, 20_000) });
    const guides = new Set<string>();
    /** Only people edit skills, so a guide goes in as its skill is now. */
    const addSkill = (slug: string, title: string) => {
      const skill = guides.has(slug) ? undefined : skills.getBySlug(slug);
      guides.add(slug);
      if (skill && !skill.archivedAt) addNote(slugify(title, "block", 100), title, skill.body);
    };
    for (const b of old.blocks) {
      if (b.skill) addSkill(b.skill, b.label);
      else addNote(slugify(b.label, "block", 100), b.label, b.content);
    }
    for (const e of matters.fromSource(templateSource("block", ""))) addNote(e.key, e.title, e.body);
    for (const id of readAppliedState(deps.core)?.appliedIds ?? []) if (id.startsWith(APPLIED_SKILL)) addSkill(id.slice(APPLIED_SKILL.length), `guide:${id.slice(APPLIED_SKILL.length)}`);
    input.memory = { facts: facts.slice(0, MAX_EXPORT_FACTS), workingBlocks };
  }

  /* dictation + Hub proxy flags */
  const hubCfg = deps.hub?.getConfig();
  if (include.dictation || include.proxyDictation) {
    const d = deps.dictation.getConfig();
    input.dictation = {
      ...(include.dictation ? {
        ...(d.provider !== "auto" ? { defaultProvider: d.provider } : {}),
        ...(d.polishProvider !== "auto" ? { defaultPolishProvider: d.polishProvider } : {}),
        ...(d.polishModel ? { defaultPolishModel: d.polishModel } : {}),
        dictionaryWords: [...new Set(d.dictionary)],
        snippets: d.snippets.map((sn) => ({ trigger: sn.trigger, expansion: sn.replacement })),
      } : { dictionaryWords: [], snippets: [] }),
      ...(include.proxyDictation && hubCfg ? { proxyViaHub: hubCfg.proxyDictation } : {}),
    };
  }
  if (include.proxyLlm && hubCfg) input.proxyLlm = hubCfg.proxyLlm;

  /* onboarding steps for what teammates must finish themselves */
  if (include.onboardingSteps) {
    const ids = new Set<string>();
    const steps: HubTemplateOnboardingStep[] = [];
    for (const app of webApps) {
      steps.push({ id: uniqueId(`web-app-${slugify(app.id, "app", 100)}`, ids), title: truncate(`Sign in to ${app.name}`, 160), description: truncate(`Open ${app.url} in your browser and sign in.`, 1000), kind: "web_app", refId: app.id });
    }
    const seenSecrets = new Set<string>();
    for (const server of mcpServers) {
      for (const secret of server.requiredSecrets ?? []) {
        if (seenSecrets.has(secret.key)) continue;
        seenSecrets.add(secret.key);
        steps.push({ id: uniqueId(`secret-${slugify(secret.key, "secret", 100)}`, ids), title: truncate(`Add your ${secret.label}`, 160), description: truncate(`Needed by the ${server.name} MCP server. Stored write-only in your pod's secret store.`, 1000), kind: "secret", refId: secret.key });
      }
      if (server.oauth) {
        steps.push({ id: uniqueId(`mcp-${slugify(server.id, "mcp", 100)}`, ids), title: truncate(`Sign in to ${server.name}`, 160), description: `Connect your own ${server.name} account (OAuth 2.1) — no shared API keys.`, kind: "mcp", refId: server.id });
      }
    }
    input.onboardingSteps = steps;
  }

  const template = HubMasterTemplateSchema.parse(input);
  const counts: Record<string, number> = {
    webApps: template.webApps.length,
    routingRules: template.routingRules.length,
    mcpServers: template.mcpServers.length,
    requiredSecrets: template.mcpServers.reduce((n, s) => n + (s.requiredSecrets?.length ?? 0), 0),
    memoryFacts: template.memory.facts.length,
    workingBlocks: template.memory.workingBlocks.length,
    dictionaryWords: template.dictation.dictionaryWords.length,
    snippets: template.dictation.snippets.length,
    onboardingSteps: template.onboardingSteps.length,
  };
  return { template, counts, redactedSecrets };
}
