import { createRoot } from "react-dom/client";
import { AppShell } from "./components/AppShell";
import { installRendererDiagnostics } from "./lib/renderer-diagnostics";
import "./styles.css";

installRendererDiagnostics(window);

const root = document.getElementById("root");
if (!root) throw new Error("Helm app root is missing.");
createRoot(root).render(<AppShell />);
