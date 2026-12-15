import type { HelmCore } from "@helm/core";
import {
  DEFAULT_CATCH_ALL_RULE_ID,
  DEFAULT_FLAGSHIP_MODEL,
  DEFAULT_MAIN_AGENT_ID,
  HELM_AGENT_SLUG,
  DictationPolishProvider,
  DictationProvider,
  HUB_TEMPLATE_APPLIED_KEY,
  HubMasterTemplateSchema,
  HubTemplateAppliedStateSchema,
  mainAgentTemplate,
  ModelConfig,
  RoutingSource,
  type DictationConfig,
  type DictationConfigPatch,
  type HubConfig,
  type HubConfigPatch,
  type HubMasterTemplate,
  type HubTemplateAgent,
  type HubTemplateAppliedState,
  type HubTemplateApplyResult,
  type AgentRole,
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

/** Memory facts created from the template live under this entity, one predicate per template fact id. */
export const TEMPLATE_FACT_ENTITY = "workspace";
const templateFactPredicate = (id: string) => `template.${id}`;
/** Recorded on MCP servers (and as the author of memory blocks) created from the template. */
export const TEMPLATE_AUTHOR = "hub-template";

const MAX_DICTIONARY = 200;
const MAX_SNIPPETS = 100;

export interface HubTemplateDeps {
  core: Pick<HelmCore, "settings" | "roles" | "memory" | "clock" | "upsertRole" | "listRoutingRules" | "upsertRoutingRule" | "getDefaultRoleId" | "getConfiguredDefaultRoleId" | "setDefaultAgent">;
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
          ? { done: !!app, detail: app ? `${app.name} is in your sidebar` : "Apply the template to add it to your sidebar" }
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
        const missing = ref ? secretTargets(serverById.get(ref) ?? ({} as HubTemplateMcpServer)).filter((s) => !deps.secrets.has(s.key)) : [];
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

function agentModelConfig(agent: HubTemplateAgent, base: ModelConfig): ModelConfig {
  if (!agent.provider && !agent.model) return base;
  const sameProvider = !agent.provider || agent.provider === base.provider;
  const candidate = sameProvider
    ? { ...base, ...(agent.model ? { model: agent.model } : {}) }
    : { provider: agent.provider, model: agent.model };
  const parsed = ModelConfig.safeParse(candidate);
  return parsed.success ? parsed.data : base;
}

/** Secret reference for one MCP credential: `secret:<key>`, or `<prefix>${secret:<key>}`. */
export function templateSecretRef(secret: { key: string; prefix?: string | undefined }): string {
  return secret.prefix ? `${secret.prefix}\${secret:${secret.key}}` : `secret:${secret.key}`;
}

export interface ApplyHubTemplateOptions {
  dryRun?: boolean;
}

/**
 * Apply the Master Template: add missing web apps, agents, routing rules, MCP
 * servers, memory and dictation vocabulary. Never overwrites or deletes; items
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
    addedWebApps: 0, addedAgents: 0, addedRoutingRules: 0, addedMcpServers: 0,
    addedMemoryItems: 0, addedDictionaryWords: 0, addedSnippets: 0, skippedExisting: 0,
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

  /* agents */
  const plannedAgents = new Set<string>();
  const defaultRoleId = core.getDefaultRoleId();
  const baseModel = (defaultRoleId ? core.roles.get(defaultRoleId)?.modelConfig : undefined) ?? DEFAULT_FLAGSHIP_MODEL;
  for (const agent of template.agents) {
    const key = `agent:${agent.slug}`;
    if (applied.has(key) || core.roles.getBySlug(agent.slug)) {
      skip(key);
      continue;
    }
    const ok = attempt(key, `agent @${agent.slug}`, () => {
      const modelConfig = agentModelConfig(agent, baseModel);
      const role = {
        ...mainAgentTemplate(modelConfig),
        slug: agent.slug,
        name: agent.name,
        description: agent.description ?? "",
        systemInstructions: agent.systemPrompt,
        allowedMcpServers: agent.allowedMcpServers ?? [],
      };
      if (dryRun) return;
      const { role: created } = core.upsertRole({ role });
      const configured = core.getConfiguredDefaultRoleId();
      if (agent.setAsDefault && (!configured || configured === DEFAULT_MAIN_AGENT_ID)) core.setDefaultAgent(created.id);
    });
    if (ok) {
      counts.addedAgents++;
      plannedAgents.add(agent.slug);
    }
  }

  /* routing rules */
  const rules = core.listRoutingRules().rules;
  for (const rule of template.routingRules) {
    const key = `rule:${rule.id}`;
    if (applied.has(key)) {
      skip(key);
      continue;
    }
    const target = core.roles.getBySlug(rule.targetAgentSlug);
    const source = RoutingSource.safeParse(rule.source);
    if (target && source.success && rules.some((r) => r.name === rule.name ||
      (r.source === source.data && r.matchPattern === rule.pattern && r.targetRoleId === target.id))) {
      skip(key);
      continue;
    }
    const ok = attempt(key, `routing rule ${rule.name}`, () => {
      if (!source.success) throw new Error(`unknown routing source "${rule.source}"`);
      if (!target && !(dryRun && plannedAgents.has(rule.targetAgentSlug))) throw new Error(`no agent with slug @${rule.targetAgentSlug}`);
      if (dryRun || !target) return;
      core.upsertRoutingRule({
        rule: {
          name: rule.name,
          source: source.data,
          matchPattern: rule.pattern,
          targetRoleId: target.id,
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

  /* memory */
  for (const fact of template.memory.facts) {
    const key = `fact:${fact.id}`;
    const predicate = templateFactPredicate(fact.id);
    if (applied.has(key) || core.memory.getCurrentFacts({ entity: TEMPLATE_FACT_ENTITY, predicate }).length) {
      skip(key);
      continue;
    }
    if (attempt(key, `memory fact ${fact.id}`, () => {
      if (dryRun) return;
      core.memory.upsertFact({ entity: TEMPLATE_FACT_ENTITY, predicate, object: fact.content, factType: "rule" });
    })) counts.addedMemoryItems++;
  }
  for (const block of template.memory.workingBlocks) {
    const key = `block:${block.id}`;
    if (applied.has(key) || core.memory.getWorkingBlock({ scope: "global", scopeId: "global", label: block.title })) {
      skip(key);
      continue;
    }
    if (attempt(key, `memory block ${block.title}`, () => {
      if (dryRun) return;
      core.memory.createWorkingBlock({ label: block.title, content: block.content, updatedBy: TEMPLATE_AUTHOR });
    })) counts.addedMemoryItems++;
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
  core: Pick<HelmCore, "roles" | "memory" | "listRoutingRules" | "getConfiguredDefaultRoleId">;
  webApps: { listApps(): WebApp[] };
  mcp: { list(): McpServerConfig[] };
  dictation: { getConfig(): DictationConfig };
  hub?: { getConfig(): HubConfig };
}

const EXPORT_SECTIONS = ["webApps", "agents", "routingRules", "mcpServers", "memory", "dictation", "proxyLlm", "proxyDictation", "onboardingSteps"] as const;
const MAX_EXPORT_FACTS = 200;
/** Fact types that describe how the team works (not the owner's personal graph). */
const EXPORT_FACT_TYPES = new Set(["rule", "source_of_record"]);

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

/**
 * The role is a stock seed nobody edited: the canonical Helm agent, or a legacy default role pack
 * (Orchestrator / Builder / ...) left over from before Helm became one agent. Those packs are no
 * longer shipped, so they never travel in a Master Template.
 */
function isStockRole(role: AgentRole): boolean {
  if (role.id === DEFAULT_MAIN_AGENT_ID || role.slug === HELM_AGENT_SLUG || role.slug === "main") {
    const stock = mainAgentTemplate(role.modelConfig);
    return role.systemInstructions.trim() === stock.systemInstructions.trim() && role.name === stock.name;
  }
  return role.isDefaultPack;
}

function exportAgent(role: AgentRole, isDefault: boolean): HubTemplateAgent {
  const slug = /^[a-z][a-z0-9-]{1,31}$/.test(role.slug) ? role.slug : `a-${slugify(role.slug || role.name, "agent", 30)}`.slice(0, 32).replace(/-+$/, "");
  const model = role.modelConfig;
  // ACP / openai-compatible models need machine-local config (commands, base URLs) that does not travel.
  const portableModel = model.provider !== "acp" && model.provider !== "openai-compatible";
  return {
    slug,
    name: truncate(role.name.trim() || slug, 80),
    ...(role.description.trim() ? { description: truncate(role.description.trim(), 500) } : {}),
    systemPrompt: role.systemInstructions,
    ...(portableModel && model.provider ? { provider: model.provider } : {}),
    ...(portableModel && model.model ? { model: model.model } : {}),
    ...(role.allowedMcpServers.length ? { allowedMcpServers: [...role.allowedMcpServers] } : {}),
    ...(isDefault ? { setAsDefault: true } : {}),
  };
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
 * custom (non-stock) agents, routing rules that target them, MCP servers, global memory, dictation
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

  /* agents (custom or customized only) */
  const exportedRoles = new Map<string, string>(); // role id → slug
  if (include.agents || include.routingRules) {
    const defaultId = deps.core.getConfiguredDefaultRoleId();
    const agents: HubTemplateAgent[] = [];
    const slugs = new Set<string>();
    for (const role of deps.core.roles.list()) {
      if (role.kind === "ephemeral" || isStockRole(role)) continue;
      const agent = exportAgent(role, role.id === defaultId);
      if (slugs.has(agent.slug)) continue;
      slugs.add(agent.slug);
      agents.push(agent);
      exportedRoles.set(role.id, agent.slug);
    }
    if (include.agents) input.agents = agents;
    else exportedRoles.clear();
  }

  /* routing rules targeting an exported agent */
  if (include.routingRules) {
    const ids = new Set<string>();
    input.routingRules = deps.core.listRoutingRules().rules
      .filter((rule) => rule.id !== DEFAULT_CATCH_ALL_RULE_ID && exportedRoles.has(rule.targetRoleId))
      .map((rule) => ({
        id: uniqueId(slugify(rule.name, "rule", 100), ids),
        name: truncate(rule.name, 120),
        source: rule.source,
        pattern: rule.matchPattern,
        targetAgentSlug: exportedRoles.get(rule.targetRoleId)!,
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

  /* memory: global team rules + non-empty global working blocks */
  if (include.memory) {
    const factIds = new Set<string>();
    const facts = deps.core.memory.getCurrentFacts({})
      .filter((f) => !f.scopeRoleId && !f.scopeProjectId && EXPORT_FACT_TYPES.has(f.factType) && f.object.trim())
      .slice(0, MAX_EXPORT_FACTS)
      .map((f) => {
        const fromTemplate = f.entity === TEMPLATE_FACT_ENTITY && f.predicate.startsWith("template.");
        const content = fromTemplate ? f.object.trim() : `${f.entity} ${f.predicate.replace(/[_.]+/g, " ")} ${f.object}`.trim();
        return {
          id: uniqueId(fromTemplate ? f.predicate.slice("template.".length) : slugify(`${f.entity}-${f.predicate}`, "fact", 100), factIds),
          content: truncate(content, 4000),
          ...(fromTemplate || f.entity === TEMPLATE_FACT_ENTITY ? {} : { tags: [truncate(f.entity, 60)] }),
        };
      });
    const blockIds = new Set<string>();
    const workingBlocks = deps.core.memory.listWorkingBlocks({ scope: "global" }).blocks
      .filter((b) => b.content.trim())
      .map((b) => ({ id: uniqueId(slugify(b.label, "block", 100), blockIds), title: truncate(b.label, 120), content: b.content.slice(0, 20_000) }));
    input.memory = { facts, workingBlocks };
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
      steps.push({ id: uniqueId(`web-app-${slugify(app.id, "app", 100)}`, ids), title: truncate(`Sign in to ${app.name}`, 160), description: `Open ${app.name} in Helm's sidebar and sign in.`, kind: "web_app", refId: app.id });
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
    agents: template.agents.length,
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
