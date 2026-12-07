import { copyFile, cp, mkdir } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const outdir = join(root, "dist");
await mkdir(outdir, { recursive: true });

for (const [entrypoint, name] of [
  ["src/background/index.ts", "background.js"],
  ["src/popup/popup.ts", "popup.js"],
] as const) {
  const result = await Bun.build({
    entrypoints: [join(root, entrypoint)],
    outdir,
    naming: name,
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!result.success) throw new AggregateError(result.logs, `Could not build ${name}`);
}

const staticFiles = [
  ["manifest.json", "manifest.json"],
  ["src/popup/popup.html", "popup.html"],
  ["src/popup/popup.css", "popup.css"],
] as const;

await Promise.all([
  ...staticFiles.map(([source, target]) => copyFile(join(root, source), join(outdir, target))),
  cp(join(root, "icons"), join(outdir, "icons"), { recursive: true }),
]);
