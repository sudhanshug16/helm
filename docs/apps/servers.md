# Building MCP Servers for Helm Apps

Helm Apps can talk to any [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server. A plain server that only implements `tools/list` and `tools/call` with JSON `inputSchema` already works out of the box. When a server provides richer metadata—typed results, record descriptions, relations, totals, confirmation hints, idempotency, structured errors, and telemetry—Helm uses each capability automatically to deliver faster paging, free record pages, richer forms, and safer actions.

Every optional capability degrades gracefully when omitted. You never need Helm-specific dependencies or private extensions to build a great server.

---

## Summary: What Helm Uses vs. What Happens When It Is Missing

| Capability | What the server provides | What Helm does with it | What happens when missing |
| --- | --- | --- | --- |
| **Read-only & safety annotations** | `annotations.readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` | Allows read-only tools as page sources; warns clearly on destructive actions; gates silent retries. | Any tool without `readOnlyHint: true` is treated as a write: it cannot auto-run on page load and always asks for confirmation. |
| **Structured output & `outputSchema`** | `outputSchema` on `tools/list` and `structuredContent` on `tools/call` | Typed field discovery, reliable result-path extraction without guessing. | Helm parses JSON text from `content[0].text` and infers fields from values. |
| **Records interface** | `schema_describe`, `records_query`, `records_get`, `records_aggregate` | Generates free list, detail, and form pages (`auto:`) for every described resource; performs server-side paging, filtering, sorting, and batched joins. | Apps use plain `tool` sources; Helm builds basic list/form pages from matching tools in `tools/list` when possible. |
| **Totals & server paging** | `page`, `pageSize`, `hasMore`, and optional `total` (or `nextCursor`) | Renders exact totals ("25 of 100,000") and fast page navigation without loading all rows. | Shows Next/Previous via `hasMore`; if a tool returns an unpaged array, Helm pages/filters in memory and tells the user how many items it looked at (`scanned`). |
| **Relations & reverse relations** | `references` on columns and `reverseRelations` in `schema_describe` | Clickable foreign-key links, record ID pickers in forms, and automatic child tables on record detail pages. | Helm matches `*_id` fields heuristically to known resources; child panels are omitted unless added manually. |
| **Action confirmations & undoable hint** | `_meta.ui.confirm`, `_meta.ui.reasonField`, `_meta.ui.undoable` | Shows server-supplied confirmation copy alongside Helm's unforgeable server/tool/arguments summary; allows opting out of confirmation on safe undoable actions. | Helm always asks for confirmation on non-read-only tools using its own summary of the server, tool name, and resolved arguments. |
| **Idempotency** | Accepts `idempotency_key` (or `_meta.idempotencyKey`) | Passes the press's unique `requestId` so retries cannot duplicate writes. | Helm still blocks double clicks and never silently repeats an uncertain call; on a lost reply, it tells the user *"We don't know whether this worked"* and keeps a lookup record. |
| **Structured field errors** | `isError: true` with `{ error: { code, message, fields } }` | Places each field's error message right beside that form input, and translates `forbidden` / `timeout` / `unavailable` into kind, plain language. | Displays the plain text message at the action or part level. |
| **Record history & comments** | `record_versions`, `record_comments`, `record_comment_add` | Adds automatic **History** and **Comments** tabs on free record pages and powers History/Comments parts. | Those tabs are omitted automatically; existing history/comments parts show an empty state. |
| **Budgets & telemetry** | Honors `_meta.budget` / `_meta.trace`; returns `_meta.sqlCount`, `_meta.rowsReturned`, `_meta.nPlusOne` | Propagates page deadlines and call/row limits to the server; surfaces N+1 warnings to app makers. | Helm still enforces client-side call, row, N+1, and wall-clock budgets on every page and script source. |
| **Per-user OAuth 2.1 & RBAC** | OAuth 2.1 PKCE on Streamable HTTP; per-caller `tools/list` and `forbidden` errors | Signs each person in as themselves; hides unavailable actions and shows kind permission messages when blocked. | Shared static headers/tokens can still work for internal tools, though real per-user authorization requires per-user sign-in. |

---

## 1. Plain MCP Server (Minimum Contract)

If your server only implements `initialize`, `tools/list`, and `tools/call`:

1. Mark read-only tools with `annotations.readOnlyHint: true`. Helm refuses to run any unmarked or mutating tool automatically on page load.
2. Provide a clean JSON Schema `inputSchema` with `title`, `description`, `enum`, `required`, and `format` (`"date"`, `"date-time"`). Helm builds forms, pickers, validation, and changed-tool checks directly from `inputSchema`.
3. Return JSON either in `structuredContent` or as a single JSON string inside `content: [{ type: "text", text: "..." }]`.

```json
{
  "name": "orders_search",
  "description": "Search orders by text or status with paging.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "title": "Search" },
      "status": { "type": "string", "title": "Status", "enum": ["scheduled", "washing", "ready", "delivered"] },
      "page": { "type": "integer", "minimum": 1 },
      "page_size": { "type": "integer", "minimum": 1, "maximum": 100 },
      "sort_by": { "type": "string", "enum": ["id", "pickup_at", "total_cents"] },
      "sort_dir": { "type": "string", "enum": ["asc", "desc"] }
    }
  },
  "outputSchema": {
    "type": "object",
    "properties": {
      "items": { "type": "array", "items": { "type": "object" } },
      "page": { "type": "integer" },
      "pageSize": { "type": "integer" },
      "total": { "type": "integer" },
      "hasMore": { "type": "boolean" }
    }
  },
  "annotations": {
    "readOnlyHint": true
  }
}
```

When a server does **not** support paging parameters and returns a plain JSON array (for example, 200 rows), Helm safely filters, sorts, and pages those rows in memory and reports `scanned: 200` so the app tells the person how many records it looked at.

---

## 2. Tool Annotations and Write Safety

Helm uses standard MCP tool annotations and optional `_meta.ui` hints to protect people from accidental or disguised writes:

```json
{
  "name": "orders_refund",
  "description": "Issue a permanent payment refund for an order.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "order_id": { "type": ["integer", "string"], "title": "Order" },
      "amount_cents": { "type": "integer", "title": "Refund amount (cents)", "minimum": 1 },
      "reason": { "type": "string", "title": "Reason", "minLength": 3, "maxLength": 300 }
    },
    "required": ["order_id", "amount_cents", "reason"]
  },
  "annotations": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "_meta": {
    "ui": {
      "confirm": "Refund this order? Money leaves immediately.",
      "reasonField": "reason"
    }
  }
}
```

Key safety guarantees enforced by Helm:
- **Unforgeable confirmation summary:** For every non-read-only tool, Helm always shows its own summary containing the real connection name, real tool name, and resolved arguments alongside any app copy.
- **Dangerous tools cannot hide behind friendly words:** When `destructiveHint: true` is set, Helm explicitly labels the dialog as a permanent action naming the real tool and server—even if an app tries to label the button *"Tidy up"*.
- **Undoable shortcut:** A tool that is safe to undo may declare `_meta.ui.undoable: true` (never combined with `destructiveHint: true`). Non-code buttons may opt into running it without a confirmation dialog; custom `code` parts always confirm non-read-only writes regardless.
- **Changed-tool detection:** Helm records a hash and property summary of each tool's `inputSchema`. If your server adds a new required argument, removes an argument, or changes a type, Helm detects the change deterministically on page open, on failure, and during its daily check, surfacing `"Needs update"` with the exact diff.

---

## 3. Records Interface (Free Pages, Server-Side Paging, Relations)

To unlock automatic list, detail, and form pages for every record type—and fast server-side paging across 100,000+ records—implement four read-only tools:

### `schema_describe`
- Called with `{}`: returns `{ resources: [{ resource, label, actions }] }` (or `{ rows: [...] }`).
- Called with `{ resource: "orders" }`: returns columns, default list columns, enums, forward `includes`, foreign-key `references`, `reverseRelations`, `scopes`, and related `actions`:

```json
{
  "resource": "orders",
  "label": "Orders",
  "columns": [
    { "name": "id", "type": "bigint" },
    { "name": "order_number", "type": "varchar" },
    { "name": "status", "type": "varchar" },
    { "name": "customer_id", "type": "bigint", "references": { "resource": "customers", "labelField": "name" } },
    { "name": "total_cents", "type": "integer" },
    { "name": "pickup_at", "type": "timestamp" }
  ],
  "listColumns": ["order_number", "status", "total_cents", "pickup_at"],
  "enums": {
    "status": ["scheduled", "picked_up", "washing", "ready", "delivered", "cancelled"]
  },
  "includes": [
    { "name": "customer", "resource": "customers" }
  ],
  "reverseRelations": [],
  "scopes": ["open", "rush", "unassigned"],
  "actions": ["orders_create", "orders_assign_driver", "orders_mark_ready", "orders_refund"]
}
```

On the `customers` resource, declaring:
```json
"reverseRelations": [
  { "name": "orders", "resource": "orders", "foreignKey": "customer_id", "label": "Orders" }
]
```
causes Helm's automatic customer detail page to include a lazy **Orders** tab filtered by `customer_id = <id>`, staying within the 6-call page budget.

### `records_query`
Arguments:
```json
{
  "resource": "orders",
  "filters": [{ "field": "status", "op": "eq", "value": "ready" }],
  "scopes": ["open"],
  "fields": ["id", "order_number", "status", "total_cents"],
  "includes": ["customer"],
  "sort": { "field": "pickup_at", "dir": "asc" },
  "search": "Oak St",
  "page": 1,
  "page_size": 25
}
```
Supported filter operators: `eq`, `neq`, `in`, `gt`, `gte`, `lt`, `lte`, `ilike`, `is_null`.

Reply:
```json
{
  "items": [{ "id": 1, "order_number": "LD-100001", "status": "ready", "total_cents": 2700 }],
  "page": 1,
  "pageSize": 25,
  "total": 100000,
  "hasMore": true
}
```
`total` is optional; when present, Helm displays exact counts. If a server returns more rows than `page_size`, Helm trims to `page_size` and sets `hasMore: true`.

### `records_get`
Arguments: `{ "resource": "orders", "id": 42, "includes": ["customer"] }`  
Reply: `{ "item": { "id": 42, ... } }` (a top-level record object without `{ item }` is also accepted).

### `records_aggregate`
Arguments:
```json
{
  "resource": "orders",
  "filters": [{ "field": "customer_id", "op": "in", "value": [1, 2, 3] }],
  "group_by": ["customer_id"],
  "metrics": ["count", "sum:total_cents"],
  "limit": 3
}
```
Reply:
```json
{
  "rows": [
    { "customer_id": 1, "count": 4, "sum:total_cents": 12400 }
  ]
}
```

---

## 4. Forms, Lookups, and Files

Helm generates form fields automatically from a write tool's `inputSchema`:

- `title` -> field label (falls back to humanized property name)
- `description` -> help text under the input
- `required` -> marks required fields and validates before sending
- `enum` -> dropdown picker (`select`)
- `type: "boolean"` -> toggle/checkbox
- `type: "integer" | "number"` -> numeric input
- `format: "date"` / `"date-time"` -> date / date-time picker
- `maxLength > 200` -> multiline `textarea`
- `contentMediaType: "image/*"` -> photo upload; other `contentMediaType` -> file upload
- `_meta.ui.lookupResource` -> record ID picker querying another resource:

```json
"_meta": {
  "ui": {
    "lookupResource": {
      "customer_id": { "resource": "customers", "labelField": "name" }
    }
  }
}
```

When `_meta.ui.lookupResource` is omitted, Helm checks `schema_describe` column `references`, and finally falls back to matching `*_id` fields against known resources.

---

## 5. Idempotency and Once-Per-Press Protection

Every button click or form submission carries a unique `requestId`.

- Helm records the request locally as `in_flight` **before** calling the server.
- If the tool's `inputSchema` declares `idempotency_key` (or `idempotencyKey`), Helm populates it with `requestId`. Helm also sends `_meta.idempotencyKey`.
- If the user double-clicks, Helm deduplicates the in-flight press and never sends a second call.
- If the connection drops, times out, or Helm restarts before the server answers, Helm marks the request `uncertain` and **never retries it automatically**. It tells the user *"We don't know whether this worked"* and keeps the request record so they can inspect what was sent and check the target record first.

If your server stores `idempotency_key` for a short window (e.g. 24 hours) and returns the original reply for duplicate keys, even manual retries after a network hiccup remain safe.

---

## 6. Structured Errors and Kind Permission Messages

Return `isError: true` with a structured error payload:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Please fix the highlighted fields.",
    "fields": {
      "customer_id": "Please pick an existing customer.",
      "bags_count": "Bags must be between 1 and 20."
    }
  }
}
```

Recognized `error.code` values:
- `forbidden` -> shown kindly as a permission notice (*"You don't have permission to … Ask your admin if you need access."*) with no retry button.
- `unauthorized` / `unauthenticated` (or HTTP `401`) -> prompts the user to sign in.
- `validation_failed` -> maps `error.fields` directly next to each matching form field.
- `invalid_input` -> triggers a schema re-check to detect whether the tool's contract changed.
- `timeout` -> shows a slow-server message and falls back to the last kept answer when available.
- `unavailable` (or HTTP `502`/`503`/`504`) -> shows an offline/unreachable notice and falls back to the last kept answer with its timestamp.

---

## 7. Record History and Comments

Servers that want automatic **History** and **Comments** tabs on detail pages can expose:

- `record_versions` (`readOnlyHint: true`): takes `{ resource, id, limit? }`, returns `{ items: [{ id, at, by, summary, details? }] }`.
- `record_comments` (`readOnlyHint: true`): takes `{ resource, id }`, returns `{ items: [{ id, at, by, text }] }`.
- `record_comment_add` (`readOnlyHint: false`): takes `{ resource, id, text }`, returns `{ items: [...] }`.

If a server does not provide these tools, Helm omits the tabs cleanly and returns empty lists without error.

---

## 8. Budgets and Telemetry

On every `tools/call`, Helm sends standard request metadata in `_meta`:

```json
{
  "budget": {
    "maxRows": 25,
    "timeoutMs": 29500,
    "remainingCalls": 4
  },
  "trace": {
    "appId": "app_01J...",
    "pageId": "pg_01J...",
    "runId": "01J...",
    "userId": "usr_123",
    "deviceId": "dev_456"
  }
}
```

- `remainingCalls` counts the call it rides on (so the last allowed call in a page load sends `1`, never `0`).
- Servers may return optional response telemetry in `_meta`:
  ```json
  {
    "durationMs": 14,
    "sqlCount": 3,
    "rowsReturned": 25,
    "nPlusOne": { "count": 24, "message": "Repeated query pattern detected" },
    "warnings": ["Approaching rate limit"]
  }
  ```
- Helm surfaces `nPlusOne` and `warnings` to the app maker so slow or chatty queries are caught early.

---

## 9. Authentication and Access Control

Real access control always lives on the server:
- Use Streamable HTTP (`2025-06-18`) with per-user **OAuth 2.1 (PKCE)** so every person signs in as themselves.
- Filter `tools/list` to what the signed-in caller may use, and enforce authorization again inside `tools/call` (returning `error.code: "forbidden"` when denied).
- Never rely on an app hiding a button for security; Helm treats hidden buttons as kindness, while your server remains the source of truth.
