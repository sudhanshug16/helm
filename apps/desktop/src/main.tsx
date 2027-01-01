import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { loadSection, PopoutShell } from "./components/PopoutShell";
import { NEW_CHAT_SEARCH, popoutTargetFromSearch } from "./lib/popout";
import { installRendererDiagnostics } from "./lib/renderer-diagnostics";
import { initRendererSentry } from "./lib/sentry";
import "./styles.css";

const lookNonce = new URLSearchParams(window.location.search).get("appLook");
if (lookNonce) {
  const root = document.getElementById("root");
  if (!root) throw new Error("Helm app root is missing.");
  void import("./views/apps/AppLookMount").then(({ mountAppLook }) => mountAppLook(root, lookNonce));
} else {
  const page = popoutTargetFromSearch(window.location.search);
  if (!page) window.location.replace(NEW_CHAT_SEARCH);
  else {
    installRendererDiagnostics(window);
    // Crash & error reporting (lazy; no-op without VITE_SENTRY_DSN or when the user opted out).
    void initRendererSentry();

    const root = document.getElementById("root");
    if (!root) throw new Error("Helm app root is missing.");
    const render = () => createRoot(root).render(<ErrorBoundary><PopoutShell target={page} /></ErrorBoundary>);
    void loadSection(page).catch(() => {}).then(render);
  }
}
