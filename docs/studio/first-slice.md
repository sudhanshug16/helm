# Helm Studio, first slice

This page describes the Studio pilot as it exists in this repository. The schemas live in `@helm/protocol` (`apps.ts`, `apps-ops.ts`, `apps-validate.ts`, `apps-runtime.ts`, `studio.ts`), the store and Live runtime live in `packages/daemon/src/studio/`, and the Studio library, editor and starter template live in `apps/desktop/src/views/studio/`. The first Live pilot targets existing Rails admins whose MCP server exposes the required record, schema and attendance tools. This repository holds the Helm client, daemon and contract, with no evidence here of backend rollout.

Roles, team publishing, Git upstreams and updates are a separate follow-up design in [`roles-and-updates.md`](roles-and-updates.md).

## What an operator can do

- **Try the sample offline.** Open **Apps → Orientations**, then follow a session row to **Roll call**. Edit and Preview run on offline synthetic records computed on the device and make no MCP calls. Selecting rows and clicking **Simulate** runs a local dry run that clears the selection and confirms nothing was sent or saved.
- **Connect and discover fields.** Open **Data connections** or **Publish** to point the App at an enabled MCP server whose tools match the contract below. Every query and the action move to that server together. Field discovery happens only when the author clicks **Discover fields** (or **Refresh fields**) or runs **Publish**, reading metadata only so field pickers list what that server reports.
- **Keep a personal draft.** Every accepted change saves as a draft revision on the current pod. **History** lists saves, restores and publishes, and any earlier revision can be restored as a new draft.
- **Publish on this pod only.** **Publish** checks live metadata and promotes the current draft to this pod's published version. Live runs only the published version, so later draft edits leave Live unchanged until the next Publish. Publishing is pod-only in this slice, with no sync to other pods or team sharing.
- **Use it Live under their own access.** The first Live pilot is for existing Rails admins whose server exposes the necessary tools. Live calls run with the viewer's own MCP sign-in, and the server decides what each person may read or change. A missing tool or sign-in requirement shows as unavailable with a reason.
- **Run one confirmed action.** A table may offer one batch action over selected rows. Only rows meeting the table's eligibility rules can be selected. The action stays unavailable with a reason when the viewer lacks the tool, when its required record did not load, or outside its time window. Confirming sends one call.
- **Edit by hand or ask the assistant.** Selecting a component or page opens the Builder with **Ask** and **Configure** (or **Settings** for a page). **Configure** handles page, component, filter, link and data settings by hand with no model, and nothing **Ask** proposes applies until the author clicks **Apply**.
- **Keep older tools.** Scripted apps (structured and sandbox macros) and headless Automations keep running unchanged beside Studio Apps in **Apps**.

## Names

- **Apps** are tools people make in Helm. A person can keep several. Each App has one Home page and any number of linked pages. An App is one JSON document that the runtime interprets. It never loads a file tree or user code.
- **Studio** is the editing side of an App, with Edit and Preview on sample data. It has no artifact of its own.
- **Live** runs the published version against a real connection.
- **Sites** are external web apps from the Web Apps setting. An App can link to a Site by its id.
- **Scripted** apps and **Automations** are the existing UI and headless macros. Studio Apps do not call them in this slice.

## Scope

In the slice

- Several personal Apps per person, each with Home and linked pages.
- Edit and Preview on sample data, with field discovery that reads metadata only.
- Live pages with one-based paging and `hasMore`, row selection and one confirmed batch action per table.
- Pod-local drafts, one published version per App, History and restore.
- An optional assistant that proposes typed edits for the author to review and apply.

Follow-ups, out of the slice

- Team publishing, per-item Git upstreams, forks, team updates and role changes, in [`roles-and-updates.md`](roles-and-updates.md).
- Converting Scripted apps to Studio Apps, and App actions that start an Automation.
- Pinning tool input schemas in the document to detect drift between publishes.

## The App document

`AppDocSchema` in `packages/protocol/src/apps.ts` is strict. Unknown keys are rejected and the document holds no rows, credentials or code.

```ts
AppDoc = {
  schemaVersion: 1, id: "app_…", name, description?, revision, homePageId: "pg_…",
  pages:      { [pg_…]: { name, params?: { [name]: { type: "string" | "number" | "id", required? } },
                          components: cmp_…[], returnTo?: pg_… } },
  components: { [cmp_…]: text | link | filters | detail | table },
  queries:    { [qry_…]: list | lookup | aggregate | get },
}

query   = { kind, pageId, connection, resource, … }
  list      records_query      scopes?, filters?, fields?, includes?, sort?, pageSize? (≤ 100)
  lookup    records_query      via: { parent, parentField, field }, filters?, fields?
  aggregate records_aggregate  via: { parent, parentField, field }, metrics: ["count" | "sum:<field>" | …]
  get       records_get        id: { const } | { param }

table   = { query?, columns: { label, field, from?, format?, sortable?, link? }[], rowIdField?,
            rowLink?, rowButtons?, selection?: { when?: condition[] }, batchAction?, emptyText? }
batchAction = { label, connection, tool, input: { [arg]: { const } | { param } | { selection: true } },
                maxSelected? (≤ 100), record?: qry_…, window?: { field, fromMinutes?, toMinutes? },
                confirm: { title, message?, confirmLabel? }, tone? }
link    = page | app | site | mailto | tel
```

- Ids are random with a fixed prefix (`app_`, `pg_`, `cmp_`, `qry_`) and never derive from a name, so renames keep links and bindings intact.
- `connection` is the id of an MCP server registered in Helm.
- A query argument reads only constants, page params or a filter input. Row data reaches a query only through a `via` join, which turns the parent's visible rows into one `in` filter. A page therefore makes a fixed number of calls known at edit time and never one call per row.
- A link reads constants, page params or a field of its row. Free URLs are limited to `mailto:` and `tel:` built from a non-empty cell value.
- Confirm text may use `{count}` and `{record.<field>}`.
- Limits include 50 pages, 40 components per page, 6 calls per page load, page size 100 and selection 100 (`STUDIO_LIMITS`).

## Edits, validation and History

Authors and the assistant change an App only through typed ops in `apps-ops.ts` (`setApp`, `addPage`, `updatePage`, `removePage`, `setHome`, `addComponent`, `updateComponent`, `moveComponent`, `removeComponent`, `upsertQuery`, `removeQuery`). An edit is a batch of up to 200 ops made against a `baseRevision` and is accepted whole or not at all. Applying ops is pure, so the same op log always yields the same document. Removals cascade so that no reference dangles.

A save on an older base is rejected with the current draft. The desktop replays its pending ops onto that draft, and when they no longer apply the newer draft wins and the author is told which change was dropped. Two windows on one App therefore cannot overwrite each other.

`validateApp` reports issues at three levels.

- **error** blocks saving. Examples are a dangling reference, a bad field path, a query cycle or a page over its call budget.
- **blocker** is allowed in a draft and blocks Publish. Examples are an incomplete component, a field, scope or tool the connection does not list, or an App still on the sample connection.
- **warning** is informative. Examples are a page no link from Home reaches, an unknown cross-App target or an unused query.

Undo is History. Restoring an earlier revision saves its content as a new draft revision.

## Storage and publishing

Apps live in helmd under `<dataDir>/studio` on the current pod. The store keeps each App's draft, draft snapshots, the published copy, history and cached connection metadata. It never stores rows, action results or credentials. It sits outside the Git-backed macro workspace, its Hub pull and the mesh op log, so Apps do not sync between pods and are not shared through Hub in this slice.

Publish takes the current draft revision. It first reads fresh metadata for every connection the App uses, then re-checks that the draft did not move meanwhile. It is blocked by any error or blocker, including an unregistered or disabled connection, a field the server does not list and action arguments that do not fit the tool's input schema. Disconnected pages are returned as warnings for the author to link or remove.

## Edit, Preview and Live

**Edit and Preview** render through the same path as Live, using offline synthetic records computed locally from the draft. Starter fixtures supply realistic sample rows for the resources they know, and other queries get rows derived from their own fields. Sample rows are never stored in the App and never read from a server. Actions only run as simulated dry runs and never send MCP calls.

**Field discovery and Publish** are the explicit actions that contact a server for metadata. Discovering fields reads the connection's `tools/list` and its `schema_describe` tool, which return metadata only. Without an explicit discovery or Publish, Studio answers from cached metadata with no MCP calls.

**Live** runs only the published copy, through helmd's MCP client with the viewer's own sign-in. Helm holds no service credential for an App, so the server's policy stays the only authority. Each query result is one of four states.

- `ok` with rows and, for lists, the one-based `page`, `pageSize` and `hasMore`. There is never a total.
- `skipped` when a joined query has no parent rows or a `get` has no id.
- `unavailable` when the tool is not in the viewer's `tools/list`, the connection is missing or sign-in is needed.
- `error` with the server's message and, when it can tell, the fields the server blamed.

Studio never replaces a missing tool with a loop of smaller calls. A server that returns more rows than asked is trimmed to the page.

## Runtime

`planPageQueries` orders a page's queries into stages. Independent queries run in parallel and joined queries run after their parent. Paging, sort and filter values are page state, and the viewer may sort only on columns marked sortable. A page load has a 30 second budget and never makes more calls than it has queries.

Navigation is a stack. A link pushes the target page with its params, and Back restores the source page's filters, page, sort, selection and the row the viewer left from. A page with `returnTo` shows an explicit Back control. A missing App, page or Site renders as a disabled link with the reason.

A batch action runs through `studio.live.action`. The client sends the App, page, component, published revision, page params and selected ids, and confirmation is required. The tool and every argument come from the published document. helmd then

1. rejects the action when the App was republished since the viewer loaded it,
2. allows one run per table at a time,
3. caps the selection at the smaller of `maxSelected` and the tool's own `maxItems`,
4. re-checks the time window and the selected rows' eligibility with at most two batched reads,
5. re-checks the revision, then sends exactly one call that is never chunked or replayed.

Success reports `structuredContent.count`, or the number of ids sent when the tool returns no count. A tool error returns its message and the page keeps its rows and selection. A call that fails without an answer says it may or may not have applied.

## The assistant

`studio.suggest` asks the App Builder for a proposal anchored to the whole App, one page or one component. It uses the agent with the `app-builder` slug when one exists, otherwise the default agent, in one bounded request with no tools.

The App Builder sees the App document, the anchor, the prompt, the ids of connections its role is granted and metadata the author already discovered for those connections. It never sees rows or credentials and never calls MCP.

Its reply is parsed into typed ops and checked for anchor scope, id ownership and connection grants, then validated on a copy. Nothing is saved. The author reviews the summary and the ops and applies them through the normal save with the same base revision. When no model is configured or a reply cannot be used, the author can edit pages and components by hand in the Configure tab.

## Worked example, Orientations

The starter in `apps/desktop/src/views/studio/templates/orientations.app.json` targets an internal Rails admin that exposes generic record tools over MCP. Its sample fixtures in `orientations.fixtures.json` are invented, with `example.com` emails and `555-01xx` phone numbers.

**Home** lists upcoming orientation sessions and makes at most two calls.

1. `records_query` on `scrubber_orientation_sessions` with the `upcoming` scope, filters for language, location, city, lead and start date, sort by `starts_at`, includes `region` and page size 25.
2. When call 1 returns rows, one `records_aggregate` count on `scrubbers` grouped by `scrubber_orientation_session_id` for the visible sessions, limited to `ORIENTATION_SCHEDULED` and `ORIENTATION_ATTENDED` applicants.

An empty page makes call 1 only. Each row has a button that opens Roll call for that session. The Lead filter searches `lead_name`, because the server hides the lead's email.

**Roll call** takes a `sessionId` param, returns to Home and makes at most three calls.

1. `records_get` for the session, including `region`.
2. In parallel, `records_query` on `scrubbers` for that session with `applicant_detail`, page size 100.
3. When the roster has rows, one `records_query` lookup on `users` for their names, emails and phone numbers.

Contacts load separately because a denied include fails the whole call on this server. When contacts are denied, their columns stay empty and the roster still renders.

**Mark attended** is the roster's batch action. Rows whose `applicant_detail.application_status` is `ORIENTATION_SCHEDULED` are selectable. The action opens 30 minutes before the session starts and accepts up to 100 rows. Confirming sends one `scrubber_orientation_sessions_mark_applicant_attended` call with the session id and the selected `scrubber_ids`. The server re-checks timing and permissions, and the tool appears only for users whose token carries write scope.

### Connection contract

A connection can back this starter when its `tools/list` offers

- `records_query`, which pages from 1, caps page size at 100 and replies with `hasMore` and no total,
- `records_get`, which fetches one record by id,
- `records_aggregate`, which computes grouped metrics such as counts,
- `schema_describe`, which lists resources with no arguments and describes one resource's columns, enums, includes and scopes,
- `scrubber_orientation_sessions_mark_applicant_attended`, taking `id` and an array `scrubber_ids` with `maxItems` 100,

and its resources include `scrubber_orientation_sessions`, `scrubbers`, `users` and `regions` with the fields the template reads. Publish checks all of this against the live metadata and lists anything missing.

## Assumptions

- `readOnlyHint` is advisory and never treated as a safety guarantee. The server must enforce read-only tools and write permissions itself.
- Server rate limits are expected to sit well above what these pages make, at most six calls per load and three per action.
- Opening the example to more roles is a backend decision and needs no Helm change.

## Tests

- `packages/protocol/src/__tests__/studio-apps.test.ts` covers the document, ops, validation and runtime helpers.
- `packages/daemon/src/__tests__/studio.test.ts` covers the store, publish and the Live runtime.
- `packages/daemon/src/__tests__/studio-pilot.test.ts` runs the Orientations starter end to end against a fake server.
- `packages/daemon/src/__tests__/studio-suggest.test.ts` covers assistant proposals and their checks.
- `apps/desktop/src/__tests__/studio-starters.test.ts`, `studio-workspace.test.tsx` and `apps-view.test.tsx` cover starters, sample data, draft persistence, offline Edit and Preview, Live, manual configuration, Studio rendering and the Apps section.
