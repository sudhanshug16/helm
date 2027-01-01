/** On a Mac, helmd runs on the SQLite of macOS: 3.43 on macOS 15. Tests elsewhere use the newer one inside Bun. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What SQLite 3.44 and later added and macOS 15 doesn't have. */
function tooNew(source: string): string[] {
  const found: string[] = [];
  // `ORDER BY` among the arguments of an aggregate. Deeper brackets (a subquery, `OVER (…)`) may have one.
  for (const call of source.matchAll(/\b(?:json_group_(?:array|object)|group_concat|total|sum|count|min|max|avg)\(/gi)) {
    let depth = 1, own = "", at = call.index + call[0].length;
    for (; depth > 0 && at < source.length; at++) {
      const c = source[at]!;
      if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (depth === 1) own += c;
    }
    if (/\border\s+by\b/i.test(own)) found.push(source.slice(call.index, at));
  }
  return [...found, ...(source.match(/\b(?:string_agg|concat_ws|jsonb(?:_\w+)?|unistr(?:_quote)?)\(/gi) ?? [])];
}

test("no statement needs a newer SQLite than macOS 15 has", () => {
  expect(tooNew("SELECT json_group_array(json(CASE WHEN a THEN (b) END) ORDER BY c.key) FROM c")).toHaveLength(1);
  expect(tooNew("SELECT MAX((SELECT a FROM b ORDER BY c LIMIT 1)), sum(x) OVER (ORDER BY y) FROM b ORDER BY d")).toEqual([]);
  const packages = join(import.meta.dir, "../../..");
  for (const name of ["core", "daemon"]) {
    const src = join(packages, name, "src");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.includes("__tests__"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect({ file, found: tooNew(readFileSync(join(src, file), "utf8")) }).toEqual({ file, found: [] });
  }
});
