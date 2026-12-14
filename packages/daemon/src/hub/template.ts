import type { HelmCore } from "@helm/core";
import {
  DEFAULT_FLAGSHIP_MODEL,
  DEFAULT_MAIN_AGENT_ID,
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
  type HubTemplateChecklistItem,
  type HubTemplateMcpServer,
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
  /** Shared macros present on this pod, for `pinnedSharedMacros`. */
  macros?: { has(id: string): boolean };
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
 * pinned shared macro not already covered by an explicit step.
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

  if (deps.macros) {
    for (const macroId of template.pinnedSharedMacros) {
      const done = deps.macros.has(macroId);
      items.push({
        id: `macro:${macroId}`,
        title: `Shared macro ${macroId}`,
        kind: "macro",
        refId: macroId,
        done,
        detail: done ? "Synced from the shared macros repo" : "Sync with Helm Hub to pull it from the shared macros repo",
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
