import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SearchPanel } from "./components/SearchPanel";
import "./search.css";

// At once: the app sends the tabs as soon as the page has loaded, and the panel has to be listening by then.
flushSync(() => createRoot(document.getElementById("root")!).render(<SearchPanel bridge={window.helmSearch!} />));
