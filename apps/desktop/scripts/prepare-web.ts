/** Copies the built interface into `resources/web` for the Blood desktop app and its bundled helmd to serve at `/app/`. */
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const desktop = join(import.meta.dir, "..");
const web = join(desktop, "resources", "web");
rmSync(web, { recursive: true, force: true });
cpSync(join(desktop, "dist"), web, { recursive: true, filter: (path) => !path.endsWith(".map") });
