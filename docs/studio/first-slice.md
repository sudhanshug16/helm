# Helm Studio pilot

Studio builds personal Apps on the current pod. Open **Apps** in Helm Desktop and choose **Blank App**, or try **Orientations** and follow a session to **Roll call**. Scripted apps and Automations remain separate. The [prototype](prototype.html) is historical. Team publishing, roles and updates are [follow-up work](roles-and-updates.md).

## Build and try an App

1. In **Edit**, the canvas sits above **Chat** and **Insert**. On narrow screens, switch between them with the tabs below the canvas. Search **Insert** to find a component. Drag a component onto the page or click to add it after the selection. Use **Outline** to find it again. You can reorder components, edit plain text in place and manage pages directly.
2. Click anywhere on a component to attach it to **Chat**. Click more components to include them in the same request. Their names appear above the message box. Choose **×** to remove one, or remove them all to edit the whole page. Sending clears the attachments for the next message.
3. Send the request and keep working. The pod handles up to ten pending requests per App in order. Accepted work continues if you leave the editor. The status shows **Queued**, **Working**, **Applied** with the saved revision, or **Failed**.
4. Checked changes save automatically to the draft. Try **Preview** to test filters, links and simulated actions. Use **Undo** to reverse the latest edit, or **More → History** to restore an earlier version as a new draft revision.
5. Click **Publish** to check the draft and make it live on this pod. Choose **Open Live** to load records. Published Apps open in Live from the library. Choose **Edit** there to continue working on a draft.

### Example requests

- **No attachment** — “Show delivered and undelivered orders in separate tables. Add a date range for both.”
- **Two tables attached** — “Show orders from No Scuffs Laundry MCP in the first table and recent payment intents from Stripe MCP in the second.”
- **Map attached** — “Plot the delivery stops in order. Use store markers for depots and truck markers for deliveries. Show driving directions.”
- **Custom component attached** — “Make a two-column order summary with a status badge, order total and delivery progress.”

Each page has one conversation, including messages for components you have since removed. Switching pages changes both the conversation and the unsent draft. Older App-wide messages appear on Home. The pod keeps the latest 200 turns across the App.

If a request fails, read its reason, then use **Retry**, **Edit request** or a follow-up. Retry uses the original attachments even if you have since selected another component. A conflicting draft change or interrupted daemon job leaves the request unapplied. Review the current draft before retrying.

## Components

The shared [catalog](../../packages/protocol/src/apps-catalog.ts) supplies Insert and the App Builder with component names, defaults and field bindings.

- **Inputs and choices** include switches, checkboxes, text and search fields, number inputs, sliders, ratings, date and time pickers, date ranges, dropdowns, multiselects, radio groups and segmented controls. They can filter queries on the same page.
- **Data and charts** include tables, record details, lists, cards, Kanban boards, statistics, progress bars, maps and bar, line, area, pie and donut charts. Several views can share the current rows of one query.
- **Content, layout and navigation** include headings, Markdown, badges, alerts, images, dividers, spacers, buttons and links. Links address pages, other Apps or Sites by id. Table cells and detail fields can also use email and phone links.
- **Custom** lets you create a named component and insert it again on any page of this App. Ask for a stack, row or grid of display parts. Text, number and boolean properties have typed defaults. Each instance can override them or read fields from a record. Finish editing the layout in Chat before reusing it. Chat cannot change a definition shared by multiple instances. These layouts cannot run scripts, nest definitions or call tools.

A map can combine fixed pins and rows with latitude and longitude fields. Choose icons and colors by category. A line connects the visible stops in order. Edit and Preview use an offline map. In Live, OpenStreetMap receives tile requests for the visible area. Choosing **Directions** in Live opens Google Maps with coordinates and travel mode only. Pin labels, categories and other row fields stay out of the URL. Studio indicates skipped stops when a route exceeds the waypoint limit or transit omits intermediate stops.

Record views show the rows of one list query through its label, value and category fields. Each view can link a row to a page. The **event calendar** places each record on a month grid by its date (value) field. The **activity timeline** lists records newest first and groups them by day. **Record tabs** show one tab per record and **Accordion** shows one expandable section per record. Both display the record's fields. The **tag list** merges records with the same label into one tag. Its count is the sum of a numeric value field, or the number of records when no value field is set. The **JSON explorer** and **code viewer** each show the value field of a single selected record. The explorer displays it as a collapsible tree, and the viewer displays it as plain text with line numbers. Both limit how much they parse and display, never run code and make no network requests. The calendar, tabs, accordion, tags and JSON tree support keyboard navigation. When a record view has no query, Edit and Preview show clearly labeled sample records. Live shows an empty state instead. In Preview, a view with a query receives sample values in the matching shape, such as dates, JSON objects or code text.

## Data and publishing

**Edit and Preview** render local sample records. Starter fixtures supply the sample rows they know, and other queries use synthetic rows derived from their fields. Simulating a batch action sends no writes. Sample records never become part of the published App.

**Chat and Publish** can read MCP metadata through `tools/list` and `schema_describe`. Studio matches the requested resources against enabled servers granted to the App Builder, without a connection picker. If several match, reply in Chat with `Use <server>`, for example “Use sales-west”. Existing real bindings stay in place. A sample starter needs a server compatible with all of its queries and actions. Check sign-in, grants and tool availability if Studio cannot find a match.

Each query has its own connection. You can add another source to a page without switching existing queries. Name the source alongside each resource when multiple servers offer similar data. If one source goes offline, independent queries on the other source can still load.

For Stripe MCP servers that expose individual list tools, Studio supports recent customers, invoices, payment intents, subscriptions, products and prices. These are read-only lists in server order, limited to one page without filters or sorting. Amounts use Stripe’s original units. Servers exposing only `stripe_api_read` are unsupported.

**Publish** checks fresh metadata, field bindings and action arguments against the current draft revision. A successful sample connection can create a new draft revision as part of publishing. A blocked publish leaves the last Live version in place. Use **Chat** on the reported issue, then publish again. Pending requests are separate from the revision being published. Wait for **Applied** to include an edit.

**Live** runs the published copy with the viewer's own MCP sign-in. The server controls access. A missing tool, missing connection or sign-in requirement shows an unavailable state. A failed query reports the server's error. Joined queries skip empty parent results. Pages use one-based paging and `hasMore` instead of a total.

## Drafts and Chat

The [desktop editor](../../apps/desktop/src/views/studio/) sends `studio.ask` with the saved revision, scope and prompt. The [daemon](../../packages/daemon/src/studio/) tracks the job and conversation through `studio.chat`. It checks scope, query ownership, grants and validation before saving. A component request can read an existing query without gaining permission to change another component's data. A page or component request can create a definition for its own instance or edit a definition used only by that instance.

The App Builder uses the `app-builder` agent or the default agent. The model gets the design, relevant metadata, the author's request and up to six previous completed turns on the same page, each with its original target. Only the current message determines which components or page it may edit. It has no tools and receives no retrieved rows or service credentials. Keep sensitive information out of prompts and design constants, including manually entered map pins. Unsent requests are kept locally. The pod stores accepted conversations, draft snapshots, publication history and cached metadata under `<dataDir>/studio`. Apps do not sync through Git, Hub or other pods.

## App document and edits

The [protocol](../../packages/protocol/src/apps.ts) uses strict version 1 JSON. Stable ids start with `app_`, `pg_`, `cmp_`, `qry_` and `def_`. Each page lists ordered component ids. Components reference page queries and, for custom instances, an entry in the App's optional `definitions` record. The following operations add a switch and connect it to an orders table, assuming the page and compatible server already exist.

```json
[
  { "op": "addComponent", "pageId": "pg_home", "componentId": "cmp_delivered",
    "component": { "type": "widget", "kind": "switch", "label": "Delivered" } },
  { "op": "upsertQuery", "queryId": "qry_orders",
    "query": { "kind": "list", "pageId": "pg_home", "connection": "sales-west", "resource": "orders",
      "filters": [{ "field": "delivered", "op": "eq", "value": { "input": "cmp_delivered", "key": "value" } }] } },
  { "op": "addComponent", "pageId": "pg_home", "componentId": "cmp_orders",
    "component": { "type": "table", "query": "qry_orders", "columns": [{ "label": "Order", "field": "id" }] } }
]
```

Most standalone controls expose `value`. Date ranges expose `start` and `end`. A multiselect uses the `in` operator. Empty inputs omit the filter. A choice control can read labels and values from a separate query. Query arguments can also read page params and constants. A lookup or aggregate joins visible parent ids with a single batched filter.

An edit contains a `baseRevision` and up to 200 [typed operations](../../packages/protocol/src/apps-ops.ts), accepted atomically. Use `upsertDefinition` with `definitionId` and `definition`, then `addComponent` with `{ "type": "custom", "definitionId": "def_summary" }` to place an instance. Remove all instances before `removeDefinition`. The limits include 50 pages, 40 components per page, six query calls per page load, 100 rows per page and 100 selected ids.

Validation errors such as dangling references prevent saving. Incomplete components and missing fields can stay in a draft but block publishing. Warnings such as a page unreachable from Home are informational.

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

- Protocol tests in `studio-apps.test.ts` and `studio-components.test.ts` cover schemas, bindings, edits, validation and runtime helpers.
- Daemon tests in `studio-ask.test.ts`, `studio-suggest.test.ts`, `studio.test.ts` and `studio-pilot.test.ts` exercise background edits, grants, publishing and Live behavior with test doubles.
- Desktop tests cover starter data, draft history, editor interactions, maps, charts and rendering.
