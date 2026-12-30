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

test("a trial copy runs beside the installed Helm and takes nothing from it", () => {
  const trial = read("electron/trial.ts");
  for (const line of ['HELM_LOCAL_PORT: "4244"', '".helm-ardia"', 'HELM_REGISTER_PROTOCOL: "0"', 'HELM_UPDATE_CHECK_MS: "0"']) expect(trial).toContain(line);
  expect(read("electron-builder.trial.yml")).toContain("appId: dev.helm.desktop.ardia");
  // The window has to look for the trial's helmd, or it would show and change the real one's data.
  expect(read("scripts/package-trial.sh")).toContain("VITE_HELM_PORT=4244");
  expect(read("src/lib/helm-client.ts")).toContain("import.meta.env?.VITE_HELM_PORT || 4242");
});
