import { HelmError } from "@helm/core";
import { formatTranspileError, loaderFor } from "./lint";

/** Exported entry points an automation module may define. */
export interface AutomationModule {
  run?: (ctx: unknown) => unknown;
  render?: (ctx: unknown) => unknown;
  onAction?: (action: string, payload: Record<string, unknown>, ctx: unknown) => unknown;
  [name: string]: unknown;
}

/**
 * Globals an automation must not reach. They are passed as `undefined` parameters to the
 * module function, shadowing the real bindings. This is a guard rail against accidental
 * side channels (automations are owner-authored code), not a security sandbox.
 */
export const SHADOWED_GLOBALS = [
  "process", "Bun", "require", "globalThis", "global", "self", "window", "fetch",
  "XMLHttpRequest", "WebSocket", "EventSource", "Deno", "importScripts", "__dirname", "__filename",
] as const;

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;

const EXPORTS = "__helm_exports";

/** Turn transpiled ESM `export` syntax into assignments on a local exports object. */
function rewriteExports(js: string, exportNames: string[]): string {
  const tail: string[] = [];
  let out = js.replace(/^\s*export\s*\{([^}]*)\}\s*(from\s*["'][^"']*["'])?\s*;?/gm, (_m, list: string, from?: string) => {
    if (from) throw new HelmError("bad_request", "re-exports from other modules are not supported in automations");
    for (const part of list.split(",").map((p) => p.trim()).filter(Boolean)) {
      const [local, exported] = part.split(/\s+as\s+/).map((s) => s.trim()) as [string, string | undefined];
      tail.push(`${EXPORTS}[${JSON.stringify(exported ?? local)}] = ${local};`);
    }
    return "";
  });
  out = out.replace(/^(\s*)export\s+default\s+(async\s+function\b|function\b|class\b)(\s*\*?\s*)([A-Za-z_$][\w$]*)?/gm, (_m, ws: string, kw: string, star: string, name?: string) => {
    const local = name ?? "__helm_default";
    tail.push(`${EXPORTS}.default = ${local};`);
    return `${ws}${kw}${star}${local}`;
  });
  out = out.replace(/^(\s*)export\s+default\s+/gm, `$1${EXPORTS}.default = `);
  out = out.replace(/^(\s*)export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "$1");
  const declared = exportNames.filter((n) => n !== "default");
  for (const name of declared) {
    if (/^[A-Za-z_$][\w$]*$/.test(name)) tail.push(`if (typeof ${name} !== "undefined" && !(${JSON.stringify(name)} in ${EXPORTS})) ${EXPORTS}[${JSON.stringify(name)}] = ${name};`);
  }
  return `${out}\n${tail.join("\n")}`;
}

/** Transpile TS/JS automation source and wrap it as an async factory returning the module's exports. */
export function compileAutomation(code: string, fileName = "index.ts"): (consoleShim: unknown) => Promise<AutomationModule> {
  const loader = loaderFor(fileName) ?? "ts";
  const transpiler = new Bun.Transpiler({ loader, target: "browser" });
  let js: string;
  let exportNames: string[];
  try {
    js = transpiler.transformSync(code);
    const scanned = transpiler.scan(code);
    exportNames = scanned.exports;
    if (scanned.imports.length) throw new HelmError("bad_request", "imports are not supported inside automations; use ctx.mcp / ctx.kv instead");
  } catch (e) {
    if (e instanceof HelmError) throw e;
    throw new HelmError("bad_request", `automation failed to compile: ${formatTranspileError(e)}`);
  }
  const body = [
    `const ${EXPORTS} = {};`,
    "const module = { exports: {} };",
    "const exports = module.exports;",
    rewriteExports(js, exportNames),
    `return { module: module.exports, esm: ${EXPORTS} };`,
  ].join("\n");
  let factory: (...args: unknown[]) => Promise<unknown>;
  try {
    factory = new AsyncFunction("console", ...SHADOWED_GLOBALS, body);
  } catch (e) {
    throw new HelmError("bad_request", `automation failed to compile: ${(e as Error).message}`);
  }
  return async (consoleShim) => {
    const raw = (await factory(consoleShim, ...SHADOWED_GLOBALS.map(() => undefined))) as { module: unknown; esm: Record<string, unknown> };
    return normalizeModule(raw.module, raw.esm);
  };
}

function normalizeModule(cjs: unknown, esm: Record<string, unknown>): AutomationModule {
  const merged: Record<string, unknown> = {};
  const absorb = (value: unknown) => {
    if (typeof value === "function") {
      merged.run ??= value;
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) if (merged[k] === undefined) merged[k] = v;
    }
  };
  for (const [k, v] of Object.entries(esm)) if (k !== "default") merged[k] = v;
  absorb(esm.default);
  absorb(cjs);
  return merged as AutomationModule;
}
