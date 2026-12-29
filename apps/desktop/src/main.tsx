import { createRoot } from "react-dom/client";
import { AppShell } from "./components/AppShell";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { loadSection, PopoutShell } from "./components/PopoutShell";
import { isBrowserTab } from "./lib/browser-tab-flag";
import { popoutTargetFromSearch } from "./lib/popout";
import { installRendererDiagnostics } from "./lib/renderer-diagnostics";
import { initRendererSentry } from "./lib/sentry";
import "./styles.css";

installRendererDiagnostics(window);
// Crash & error reporting (lazy; no-op without VITE_SENTRY_DSN or when the user opted out).
void initRendererSentry();

const root = document.getElementById("root");
if (!root) throw new Error("Helm app root is missing.");
// A pop-out window (`?popout=app:<id>` / `?popout=section:<id>`) shows just that target; otherwise the main window.
const popout = popoutTargetFromSearch(window.location.search);
const render = () => createRoot(root).render(<ErrorBoundary>{popout ? <PopoutShell target={popout} /> : <AppShell />}</ErrorBoundary>);
if (popout && isBrowserTab()) void loadSection(popout).catch(() => {}).then(render);
else render();
