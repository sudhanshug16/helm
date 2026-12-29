/**
 * Entry of the trial app "Helm for Ardia": the same Helm beside the installed one, with its own name, profile,
 * helmd port and data. It takes over nothing: no `helm` command, no `helm://` links, no updates, no tailnet address.
 * Packaged only by electron-builder.trial.yml. Everything here has to be set before main.cjs is read.
 */
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { app } from "electron";

for (const key of Object.keys(process.env)) if (/^(HELM_|SLACK_)/.test(key)) delete process.env[key];
const data = join(homedir(), ".helm-ardia");
Object.assign(process.env, {
  HELM_TRIAL: "1",
  HELM_LOCAL_PORT: "4244",
  HELM_DATA_DIR: data,
  HELM_CLOUD_WORKSPACE_DIR: join(data, "cloud"),
  HELM_POD_NAME: "Helm for Ardia",
  HELM_TAILSCALE: "0",
  HELM_UPDATE_CHECK_MS: "0",
  HELM_UPDATE_REPO: "helm-ardia/updates-disabled",
  HELM_REGISTER_PROTOCOL: "0",
});
app.setName("Helm for Ardia");
app.setPath("userData", join(app.getPath("appData"), "Helm for Ardia"));
createRequire(join(app.getAppPath(), "dist-electron", "trial.cjs"))("./main.cjs");
