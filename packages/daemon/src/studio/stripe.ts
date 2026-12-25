import { STUDIO_METADATA_TOOL, STUDIO_READ_TOOLS, STUDIO_STRIPE_LIST_TOOLS, type StudioResourceMeta, type StudioRow } from "@helm/protocol";
import type { McpServerConfig, McpToolInfo } from "../tools/mcp-client";

// Stripe's list tools return full objects. Publish only the scalar fields we
// display, and never forward arbitrary model-supplied parameters or tool names.
const columns: Record<typeof STUDIO_STRIPE_LIST_TOOLS[number], string[]> = {
  list_customers: ["name", "email", "currency", "balance"],
  list_invoices: ["number", "customer", "status", "currency", "total", "amount_due", "amount_paid"],
  list_payment_intents: ["customer", "status", "currency", "amount", "amount_received", "description"],
  list_subscriptions: ["customer", "status", "currency", "start_date", "cancel_at"],
  list_products: ["name", "active", "description"],
  list_prices: ["product", "currency", "unit_amount", "active", "type"],
};
const numeric = new Set(["balance", "total", "amount_due", "amount_paid", "amount", "amount_received", "unit_amount", "created", "start_date", "cancel_at"]);

export function stripeResources(server: McpServerConfig | undefined, tools: McpToolInfo[]): StudioResourceMeta[] {
  if (!server || tools.some((t) => t.name === STUDIO_METADATA_TOOL || t.name === STUDIO_READ_TOOLS.list)) return [];
  if (!/(^|[^a-z])stripe([^a-z]|$)/i.test(`${server.id} ${server.name}`) &&
      !tools.some((t) => t.name === "get_stripe_account_info" || t.name === "list_payment_intents")) return [];
  return STUDIO_STRIPE_LIST_TOOLS.flatMap((name) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.inputSchema || tool.annotations?.readOnlyHint === false) return [];
    const { required, properties } = tool.inputSchema;
    if (Array.isArray(required) && required.some((key) => key !== "limit")) return [];
    if (!properties || typeof properties !== "object" || !("limit" in properties)) return [];
    const fields = ["id", "created", ...columns[name]];
    return [{
      resource: name.slice("list_".length), stripeListTool: name,
      columns: fields.map((field) => ({ name: field, type: numeric.has(field) ? "integer" : field === "active" ? "boolean" : "string" })),
      scopes: [], includes: [], extraFields: [],
    }];
  });
}

export function stripeListResult(meta: StudioResourceMeta, value: unknown, limit: number, fields?: string[]) {
  const data = value && typeof value === "object" && "data" in value ? value.data : value;
  if (!Array.isArray(data)) return null;
  const rows: StudioRow[] = [];
  for (const raw of data.slice(0, limit)) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null;
    const row: StudioRow = { id: raw.id };
    for (const { name } of meta.columns) {
      if (fields && !fields.includes(name)) continue;
      const v = raw[name];
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") row[name] = v;
    }
    rows.push(row);
  }
  return { rows, page: 1, pageSize: limit, hasMore: false };
}
