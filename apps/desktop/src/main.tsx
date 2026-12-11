import { createRoot } from "react-dom/client";
import { AppShell } from "./components/AppShell";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { installRendererDiagnostics } from "./lib/renderer-diagnostics";
import { initRendererSentry } from "./lib/sentry";
import "./styles.css";

installRendererDiagnostics(window);
// Crash & error reporting (lazy; no-op without VITE_SENTRY_DSN or when the user opted out).
void initRendererSentry();

const root = document.getElementById("root");
if (!root) throw new Error("Helm app root is missing.");
createRoot(root).render(<ErrorBoundary><AppShell /></ErrorBoundary>);
