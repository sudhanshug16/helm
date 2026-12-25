import { expect, test } from "bun:test";
import { createRequire } from "node:module";

// `expo export` (the Android release build) reads tsconfig paths through TypeScript's JavaScript API, which
// TypeScript 7 no longer has. This app keeps its own 5.x for that; `typecheck` uses the repo's compiler.
test("Expo finds a TypeScript with the JavaScript API it needs", () => {
  const typescript = createRequire(import.meta.url)("typescript");
  expect(typeof typescript.sys?.getCurrentDirectory).toBe("function");
  expect(typeof typescript.parseJsonConfigFileContent).toBe("function");
});
