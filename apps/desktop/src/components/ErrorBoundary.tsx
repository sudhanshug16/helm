import { Component, type ErrorInfo, type ReactNode } from "react";
import { RotateCw, TriangleAlert } from "lucide-react";
import { getDesktopBridge } from "../lib/desktop-bridge";
import { captureRendererException } from "../lib/sentry";

/** One-line, locally displayed summary (never sent anywhere). */
export function errorSummary(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const line = text.split("\n")[0] ?? text;
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

/** Calm full-window recovery screen shown instead of a blank window after a render crash. */
export function ErrorRecoveryScreen({ error, onReload }: { error: unknown; onReload: () => void }) {
  return <div role="alert" className="flex h-full min-h-screen w-full items-center justify-center bg-canvas px-4 text-fg">
    <main className="flex w-full max-w-[440px] flex-col items-center text-center animate-pop-in">
      <span className="mb-5 grid size-12 place-items-center rounded-2xl border border-line bg-field text-fg-2"><TriangleAlert size={20} /></span>
      <h1 className="text-[20px] leading-7 font-semibold tracking-[-0.02em]">Helm hit an unexpected error</h1>
      <p className="mt-1.5 text-sm text-fg-3">Your pod, agents, and browser tabs are still running. Reloading the window usually fixes this.</p>
      <p className="mt-5 w-full truncate rounded-lg border border-line bg-field px-3 py-2 text-left font-mono text-xs text-fg-2" title={errorSummary(error)}>{errorSummary(error)}</p>
      <button type="button" className="btn btn-primary btn-lg mt-5 w-full" onClick={onReload}><RotateCw size={14} /> Reload Helm</button>
    </main>
  </div>;
}

interface Props {
  children: ReactNode;
  /** Defaults to reporting via renderer Sentry (no-op when reporting is off). */
  onError?: (error: unknown, componentStack?: string) => void;
  /** Defaults to `window.location.reload()`. */
  onReload?: () => void;
}

/** Top-level boundary: reports the crash and shows `ErrorRecoveryScreen` instead of a white screen. */
export class ErrorBoundary extends Component<Props, { error: unknown; failed: boolean }> {
  override state = { error: undefined as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    (this.props.onError ?? captureRendererException)(error, info.componentStack ?? undefined);
    // Native browser tab views sit above the DOM; hide them so the recovery screen is visible.
    try { getDesktopBridge()?.browser.setBounds({ x: 0, y: 0, width: 0, height: 0, visible: false }); } catch { /* bridge unavailable */ }
  }

  private reload = () => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  override render() {
    if (this.state.failed) return <ErrorRecoveryScreen error={this.state.error} onReload={this.reload} />;
    return this.props.children;
  }
}
