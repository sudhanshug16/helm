import { createRoot } from "react-dom/client";
import { SetupWindow } from "./components/SetupWindow";
import { setupView } from "./lib/setup-state";
import "./setup.css";

const dark = matchMedia("(prefers-color-scheme: dark)");
function followSystem() {
  document.documentElement.dataset.theme = dark.matches ? "dark" : "light";
}
followSystem();
dark.addEventListener("change", followSystem);

// A browser preview uses the same steps and copy as the app.
function preview(state = new URLSearchParams(location.search).get("state") ?? "ardia") {
  const connected = state === "permissions" || state === "done";
  const failed = state === "port" || state === "stuck";
  return setupView({
    platform: "darwin", ardiaFound: state !== "ardia", ardiaRunning: connected, connected, turnedOn: connected,
    plugin: connected || state === "enable" ? "added" : "none",
    permissions: { accessibility: true, microphone: state === "done", screen: state === "done" },
    permissionsSkipped: false,
    engine: failed
      ? { state: "failed", port: 47302, reason: state === "port" ? "portTaken" : "stuck", holder: "Node" }
      : { state: "ready", port: 47302 },
  });
}

createRoot(document.getElementById("root")!).render(<SetupWindow initial={window.helmSetup ? undefined : preview()} />);
