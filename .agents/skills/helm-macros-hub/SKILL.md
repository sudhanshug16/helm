---
name: helm-macros-hub
description: Author, debug, and evolve Helm Deterministic Macros (UI & Headless), Helm Hub (proxy, webhooks, Git sync, Master Template), and MCP _meta.helm integrations.
---

# Helm Macros, Hub & MCP System Guide

Use this skill whenever you are creating or editing **Helm Macros** (ActiveAdmin replacements / event automations), evolving **Helm Hub** (`packages/hub`), or integrating any backend **MCP server** with Helm.

## Core Architecture (Keep Helm 100% Generic)

- **Helm never contains company-specific or Rails-specific logic.** Every backend connects as a standard Streamable HTTP or stdio **MCP server** (protocol `2025-06-18`) plus optional webhook events.
- **Deterministic execution, agent authoring:** Agents write and maintain macros as plain Git-backed JS/TS files, but **execution is 100% deterministic** (no LLM in the hot path).
- **Prefer introspected read tools over per-model CRUD tools:** When talking to an MCP backend that exposes generic read tools (`schema_describe`, `records_query`, `records_get`, `records_aggregate`), call `schema_describe` once to learn columns/enums/includes/scopes, then build macros using batched `records_query` / `records_aggregate` calls and explicit domain write actions.

## Key Paths in This Repo

- **Contracts & RPCs:** `packages/protocol/src/hub.ts`, `packages/protocol/src/macros.ts`, `packages/protocol/src/rpc.ts`
- **Pod SQLite storage:** `packages/core/src/repositories/macros.ts`, `packages/core/src/repositories/issues.ts`
- **Helm Hub server:** `packages/hub/src/` (`server.ts`, `routes/{admin,events,proxy,git,telemetry,template}.ts`, `cliproxy.ts`, `dashboard.ts`), Docker deploy in `deploy/hub/`
- **Daemon Macros & Hub client:** `packages/daemon/src/macros/{store,runner,lint,compile,cron}.ts`, `packages/daemon/src/hub/{client,template}.ts`, `packages/daemon/src/agents/macro-tools.ts`
- **Desktop UI:** `apps/desktop/src/views/{MacrosView,HubSettings}.tsx`, `apps/desktop/src/components/{MacroUiRenderer,MacroSandboxFrame,IssueReportModal}.tsx`

## Writing Deterministic Macros

Macros live in `<dataDir>/workspace/macros/{personal,shared}/<id>/` (`macro.json`, `index.ts`, optional `ui.html`/`ui.tsx`) and are versioned in Git.

### Export Signatures (executed by `packages/daemon/src/macros/runner.ts`)

1. **Headless Macro** (`kind: "headless"`, triggers: `manual` | `webhook` | `cron`):
   ```ts
   export async function run(ctx) {
     // ctx.event (for webhooks), ctx.input / ctx.params, ctx.mcp.call(server, tool, args)
     // ctx.kv.get/set/delete/list, ctx.log.info/warn/error, ctx.notify({ title, body }), ctx.emit(topic, payload)
     return { ok: true };
   }
   ```
2. **Structured UI Macro** (`kind: "ui"`, `uiMode: "structured"`):
   ```ts
   export async function render(ctx) {
     const params = ctx.params ?? {};
     const data = await ctx.mcp.call("backend", "records_query", {
       resource: "users",
       page: Number(params.page ?? 0),
       page_size: 25,
       includes: ["hub"],
     });
     return {
       title: "Users",
       blocks: [
         { type: "header", title: "Users", subtitle: "Live via MCP" },
         { type: "filters", fields: [{ name: "q", label: "Search", type: "text" }], values: params },
         {
           type: "table",
           rowIdKey: "id",
           columns: [
             { key: "id", label: "ID", kind: "mono" },
             { key: "name", label: "Name" },
             { key: "status", label: "Status", kind: "badge" },
           ],
           rows: data.items,
           pagination: { page: data.page, pageSize: data.pageSize, total: data.total },
           rowActions: [
             {
               id: "deactivate",
               label: "Deactivate",
               action: "deactivate",
               tone: "danger",
               confirm: { title: "Deactivate?", message: "Confirm deactivation." },
             },
           ],
         },
       ],
     };
   }

   export async function onAction(action, payload, ctx) {
     if (action === "deactivate") {
       await ctx.mcp.call("backend", "users_deactivate", { id: payload.rowId, reason: "Ops action" });
       return { toast: { tone: "ok", message: "Deactivated" } };
     }
   }
   ```
3. **Sandboxed Custom UI Macro** (`kind: "ui"`, `uiMode: "sandbox"`, `uiEntryFile: "ui.html"`):
   - `render(ctx)` returns `{ initialData }`.
   - `ui.html` runs inside `<iframe sandbox="allow-scripts">` (loaded via `public/macro-sandbox.html` so packaged Electron CSP never blocks scripts) and talks to `helmd` strictly through `window.helmMacro` (`initialData`, `callAction(name, payload)`, `refresh(params)`, `toast(msg, tone)`, `flagIssue(draft)`).

## Anti-N+1 & Budget Rules (Mandatory)

- **Never call `ctx.mcp.call(...)` inside `for`/`while`/`.map`/`.forEach` loops.** Always use batched queries (`includes`, `in` filters) or server-side aggregations (`records_aggregate`).
- Respect `manifest.budget` defaults (`maxMcpCalls: 20`, `maxCallsPerTool: 5`, `maxDurationMs: 30_000`, `maxRowsReturned: 5_000`).
- **Generic MCP `_meta` convention (zero Helm coupling required on servers):**
  - `MacroRunner` attaches generic `_meta.budget: { maxRows, timeoutMs, remainingCalls }` and `_meta.trace: { macroId, runId, userId, deviceId }` (plus `_meta.helm` alias) on every MCP `tools/call`.
  - Any MCP server can return generic top-level `_meta: { sqlCount, durationMs, rowsReturned, nPlusOne: { count, message }, warnings }` (or `_meta.telemetry` / `_meta.helm`) to surface backend N+1s directly in Helm's UI and Hub dashboard.
  - Webhook ingress accepts standard `X-Webhook-Dedupe-Key`, `X-Event-Dedupe-Key`, `Idempotency-Key`, or `X-Helm-Dedupe-Key`.
- **When a backend tool itself has an N+1 or missing capability:** Do NOT work around it with client-side loops — call `helm_report_issue` (redacts secrets automatically; user reviews attachments) so the backend team sees the exact tool, macro, and SQL trace on Helm Hub.

## Webhooks & Shared-Event Deduplication

- Every Hub user has a universal webhook URL: `<hubUrl>/hooks/<userToken>/<topic/path>` (and org-wide `<hubUrl>/hooks/org/<orgToken>/<topic/path>`).
- Trailing `/` segments normalize to `.` (`noscrubs/scrubber.deactivated` ↔ `noscrubs.scrubber.deactivated`); `topicMatches` accepts both styles plus `*` and `**` globs.
- For **shared channel alerts** (e.g. posting to `#ops` in Slack), set `dedupe: "once_globally"` on the webhook trigger so Helm Hub's atomic `/api/events/:id/claim` guarantees only one laptop executes it even when 5 teammates subscribe.

## Helm Hub Master Template & Proxy

- Org onboarding templates live on Helm Hub (`GET /api/template`, `PUT /api/admin/template`) and apply **idempotently & non-destructively** via `hub.template.apply` (Web Apps, Agents, Routing Rules, MCP Servers with `${secret:key}` header/env interpolation, Seed Memory, Dictation dictionary words/snippets, Harness & Onboarding Checklist).
- LLM proxy routes (`/proxy/llm/{anthropic,openai,gemini,openrouter}/*`) support optional **CLIProxyAPI** upstream delegation (`HELM_HUB_CLIPROXY_URL` + `HELM_HUB_CLIPROXY_KEY`) via `deploy/hub/docker-compose.yml`; dictation routes (`/proxy/dictation/{sarvam,gemini,groq,openai}/*`) use direct vendor keys.

## Evolving the System (Checklist)

1. Put all new shared schemas & RPC methods in `packages/protocol` first (`hub.ts`, `macros.ts`, `rpc.ts`).
2. Keep pod-local runtime tables (`macro_runs`, `macro_kv`, `issue_reports`) out of the mesh op log.
3. Keep `HubClient` proxy URL suffixes aligned with daemon provider adapters (`openai`/`openrouter`/`groq` → `/v1`, `gemini` LLM → `/v1beta`, `anthropic`/`sarvam`/`gemini` dictation → root).
4. Always run before pushing:
   ```bash
   bun run --filter '*' typecheck
   bun test packages/protocol packages/core packages/hub packages/daemon apps/desktop
   ```
