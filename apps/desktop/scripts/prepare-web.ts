/** Copies the built interface for helmd to serve at `/app/`: it cannot read the one packed inside the app (electron-builder.yml). */
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const desktop = join(import.meta.dir, "..");
const web = join(desktop, "resources", "web");
rmSync(web, { recursive: true, force: true });
cpSync(join(desktop, "dist"), web, { recursive: true, filter: (path) => !path.endsWith(".map") });
