import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");

test("the app keeps its own interface: no extra resource is taken from a folder the app is packed from", () => {
  // electron-builder leaves every `extraResources` source out of the app, so `from: dist` ships a blank window.
  const { files, extraResources } = Bun.YAML.parse(read("electron-builder.yml")) as { files: string[]; extraResources: { from: string; filter?: string[] }[] };
  const packed = files.filter((pattern) => !pattern.startsWith("!")).map((pattern) => pattern.split("/")[0]);
  expect(packed).toContain("dist");
  expect(extraResources.map(({ from }) => from).filter((from) => packed.includes(from.split("/")[0]!))).toEqual([]);
  expect(extraResources.find(({ from }) => from === "ardia-plugin")?.filter).toEqual(["plugin.json", "NOTICE", "src/**/*"]);
  expect(JSON.parse(read("package.json")).scripts.build).toContain("prepare-web.ts");
});
