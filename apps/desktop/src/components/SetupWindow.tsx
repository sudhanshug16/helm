import { useEffect, useLayoutEffect, useRef, useState } from "react";
import icon from "../../assets/icons/64x64.png";
import type { HelmSetupBridge, SetupAction, SetupButton, SetupView } from "../lib/setup-state";

declare global { interface Window { helmSetup?: HelmSetupBridge } }

function Tick() {
  return (
    <svg className="tick" width="16" height="16" viewBox="0 0 16 16" fill="none" role="img" aria-label="Done">
      <path d="M2.8 8.3 6.3 11.7 13.3 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function SetupWindow({ initial }: { initial?: SetupView }) {
  const [view, setView] = useState(initial);
  useEffect(() => {
    const bridge = window.helmSetup;
    if (!bridge) return;
    const unsubscribe = bridge.onChange(setView);
    void bridge.get().then((first) => setView((latest) => latest ?? first));
    return unsubscribe;
  }, []);
  if (!view) return null;

  const current = view.steps.find((step) => step.state === "now");
  return <SetupContent key={view.problem?.title ?? current?.id ?? String(view.done)} view={view} />;
}

function SetupContent({ view }: { view: SetupView }) {
  const { problem, done, steps, permissions, skip, open } = view;
  const [busy, setBusy] = useState<SetupAction>();
  const [error, setError] = useState<string>();
  const primary = useRef<HTMLButtonElement>(null);
  const next = permissions.find((row) => !row.granted);
  const actionableStep = steps.find((step) => step.button)?.id;
  useLayoutEffect(() => { primary.current?.focus(); }, [actionableStep, next?.kind]);

  async function run(action: SetupAction) {
    if (busy) return;
    setBusy(action);
    setError(undefined);
    try {
      await window.helmSetup?.act(action);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }

  function button({ action, label }: SetupButton, first = true, name?: string) {
    const running = busy?.type === "permission"
      ? action.type === "permission" && action.kind === busy.kind
      : busy?.type === action.type;
    return (
      <button ref={first ? primary : undefined} type="button" aria-label={name ?? label} aria-disabled={!!busy} aria-busy={running}
        onClick={() => void run(action)}>
        <span>{label}</span>
      </button>
    );
  }

  if (problem || done) {
    const action = problem?.button ?? open;
    return (
      <main className="flex min-h-full flex-col items-center justify-center gap-2 px-11 pb-8 text-center text-balance">
        <img src={icon} alt="" width="48" height="48" className="mb-2" />
        <h1>{problem?.title ?? "Helm is ready"}</h1>
        {error || problem ? <p role="status">{error ?? problem?.text}</p> : null}
        {action && <div className="mt-3">{button(action)}</div>}
      </main>
    );
  }

  return (
    <main className="px-6">
      <header className="mb-3 flex items-center gap-2.5 px-1.5">
        <img src={icon} alt="" width="36" height="36" />
        <h1>Set up Helm</h1>
      </header>
      <ol>
        {steps.map(({ id, title, state, text, button: action }, index) => (
          <li key={id} className="step" data-state={state} aria-current={state === "now" ? "step" : undefined}>
            <span className="flex h-5 w-4 items-center justify-center tabular-nums">
              {state === "done" ? <Tick /> : index + 1}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex h-5 items-center justify-between">
                <h2>{title}</h2>
                {id === "permissions" && state === "now" && skip && button(skip, false)}
              </div>
              {state === "now" && (
                <>
                  {(error || text) && <p className="mt-1" role="status">{error ?? text}</p>}
                  {action && <div className="mt-3">{button(action)}</div>}
                  {id === "permissions" && permissions.map(({ kind, granted, title, text }) => (
                    <div key={kind} className="mt-2.5 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-medium">{title}</div>
                        <p className="text-xs">{text}</p>
                      </div>
                      {granted ? <div className="px-5"><Tick /></div>
                        : button({ label: "Allow", action: { type: "permission", kind } }, kind === next?.kind, `Allow ${title}`)}
                    </div>
                  ))}
                </>
              )}
            </div>
          </li>
        ))}
      </ol>
    </main>
  );
}
