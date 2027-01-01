import { HelmError } from "@helm/core";
import type { AppDoc } from "@helm/protocol";
import type { StudioConnection } from "./ask";

export const SAMPLE_CONNECTION = "sample-data";

/** This is the only automatic rewrite. Existing real bindings stay intact. */
export function bindSample(draft: AppDoc, connection: string): AppDoc {
  const doc = structuredClone(draft);
  for (const query of Object.values(doc.queries)) if (query.kind !== "script" && query.connection === SAMPLE_CONNECTION) query.connection = connection;
  for (const c of Object.values(doc.components)) {
    if (c.type === "table" && c.batchAction?.connection === SAMPLE_CONNECTION) c.batchAction.connection = connection;
  }
  return doc;
}

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function bindingOnly(server: StudioConnection, prompt: string): boolean {
  const text = normalize(prompt).replace(/^(?:use|using|connect to|bind to|switch to) /, "");
  return [server.id, server.name].some((value) => normalize(value) === text);
}

/** Match the longest complete name at each mention before filtering grants.
 * An inaccessible "Sales West" must never silently fall back to "Sales". */
export function namedConnections(servers: readonly StudioConnection[], prompt: string): StudioConnection[] {
  const text = normalize(prompt);
  if (!text || prompt.startsWith(AMBIGUOUS)) return [];
  const aliases = servers.flatMap((server) => [server.id, server.name].map((name) => ({ server, name: normalize(name) })))
    .filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const exact = aliases.filter(({ name }) => name === text);

  const selected = new Set<StudioConnection>();
  const include = (hits: typeof aliases) => {
    const choices = [...new Set(hits.filter((h) => h.name === hits[0]?.name).map((h) => h.server))];
    if (choices.length > 1) throw new HelmError("bad_request", ambiguous(choices));
    for (const server of choices) selected.add(server);
  };
  if (exact.length) { include(exact); return [...selected]; }
  for (const match of text.matchAll(/\b(?:use|using|from|with|via|on|mcp|connect to|bind to|switch to|and|plus) /g)) {
    if ((match[0] === "and " || match[0] === "plus ") && !selected.size) continue;
    const rest = text.slice(match.index + match[0].length) + " ";
    const hits = aliases.filter(({ name }) => rest.startsWith(name + " "));
    if (!hits.length) continue;
    if (/\b(?:not|never|don t|avoid|without) (?:\w+ )?$/.test(text.slice(0, match.index))) {
      throw new HelmError("bad_request", "Please name the MCP server to use so Studio can verify the connection.");
    }
    include(hits);
  }
  // "Stripe MCP payments" may not have a preceding "from" or "use".
  for (const match of text.matchAll(/\bmcp\b/g)) {
    const prefix = " " + text.slice(0, match.index).trimEnd();
    const hits = aliases.filter(({ name }) => prefix.endsWith(" " + name.replace(/ mcp$/, "")));
    if (!hits.length) continue;
    if (/\b(not|never|avoid|without|don t use)$/.test(prefix.slice(0, -hits[0]!.name.replace(/ mcp$/, "").length).trim())) {
      throw new HelmError("bad_request", "Please name the MCP server to use so Studio can verify the connection.");
    }
    include(hits);
  }
  return [...selected];
}

/** Presentation edits can be made offline. With no metadata the operation
 * checker refuses new queries, changed bindings and new actions. */
export function designOnly(prompt: string): boolean {
  const text = normalize(prompt);
  return /\b(rename|retitle|title|heading|switch|toggle|label|layout|color|text|style|font|spacing|divider|spacer|markdown|reorder)\b/.test(text)
    && !/\b(data|records?|query|filter|group|sort|column|field|server|connect|bind|mcp|fetch|load|list|table|chart|kanban|map|count|aggregate)\b/.test(text);
}

const words = (s: string) => normalize(s).split(" ").map((w) => w.replace(/ies$/, "y").replace(/([^s])s$/, "$1"));

/** Prefer a whole resource name over a partial match on a related resource. */
function score(resource: string, requested: ReadonlySet<string>, phrase: string): number {
  const terms = words(resource);
  const matches = terms.filter((term) => term.length > 1 && requested.has(term)).length;
  if (matches !== terms.length) return matches;
  const name = ` ${terms.join(" ")} `;
  const at = phrase.indexOf(name);
  if (at < 0) return matches;
  if (terms.length > 1) {
    // Both “delivered and undelivered orders” and “delivered orders and
    // undelivered orders” need the shared resource, regardless of order.
    if (/\b(and|or)$/.test(phrase.slice(0, at))) return matches;
    const [join, qualifier, ...rest] = phrase.slice(at + name.length).split(" ", terms.length + 1);
    if ((join === "and" || join === "or") && qualifier !== terms[0] && rest.join(" ") === terms.slice(1).join(" ")) return matches;
  }
  return 100 + matches;
}

export function matchingResources(names: readonly string[], prompt: string) {
  const tokens = words(prompt);
  const requested = new Set(tokens);
  const phrase = ` ${tokens.join(" ")} `;
  return names.map((name) => ({ name, score: score(name, requested, phrase) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);
}

const AMBIGUOUS = "Several MCP servers match.";
export function ambiguous(servers: readonly StudioConnection[]): string {
  const choices = servers.slice(0, 5).map(({ id, name }) => name === id ? id : `${name.slice(0, 32)} (${id})`);
  return `${AMBIGUOUS} Reply in Chat with the full server name or ID. Available servers include ${choices.join(", ")}.`;
}
