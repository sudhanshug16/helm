import { useEffect, useState } from "react";
import type { HelmSetupBridge, SetupView } from "../lib/setup-state";

declare global { interface Window { helmSetup?: HelmSetupBridge } }

export function SetupWindow() {
  const [view, setView] = useState<SetupView>();
  useEffect(() => {
    void window.helmSetup?.get().then(setView);
    return window.helmSetup?.onChange(setView);
  }, []);
  return <pre>{JSON.stringify(view, null, 1)}</pre>;
}
