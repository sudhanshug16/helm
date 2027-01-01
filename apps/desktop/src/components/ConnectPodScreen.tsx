import { useEffect, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight, Copy, Eye, EyeOff, KeyRound, RotateCw, ShieldAlert, WifiOff } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { urlHost } from "../lib/browser";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Spinner, useCopy } from "./ui";
import logo from "../../assets/icons/icon.png";

const snippets = [
  { label: "Installed", command: "helmd" },
  { label: "From source", command: "bun run dev:daemon" },
];

function CopySnippet({ label, command }: { label: string; command: string }) {
  const { copied, copy } = useCopy(1400);
  return <button type="button" title={`Copy “${command}”`} onClick={() => copy(command)} className="group flex h-9 w-full items-center gap-2.5 rounded-lg border border-line bg-field px-3 text-left transition-colors hover:border-line-2 hover:bg-hover">
    <span className="font-mono text-xs text-fg-3 select-none">$</span>
    <code className="flex-1 truncate font-mono text-sm text-fg">{command}</code>
    <span className="text-2xs text-fg-3 group-hover:hidden">{label}</span>
    <span className="hidden text-fg-2 group-hover:inline">{copied ? <Check size={13} className="text-ok" /> : <Copy size={13} />}</span>
  </button>;
}

function useCountdown(target?: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!target) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [target]);
  return target ? Math.max(0, Math.ceil((target - now) / 1000)) : undefined;
}

/** Shown while Helm on this computer can't be reached: it tries again on its own, or asks for a pairing code. */
export function ConnectPodScreen() {
  const { origin, probing, issue, issueCode, nextRetryAt, hasToken, connect, retryNow } = useHelmStore(useShallow((state) => ({
    origin: state.origin, probing: state.probing, issue: state.issue, issueCode: state.issueCode,
    nextRetryAt: state.nextRetryAt, hasToken: state.hasToken, connect: state.connect, retryNow: state.retryNow,
  })));
  const [token, setToken] = useState("");
  const [revealToken, setRevealToken] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const seconds = useCountdown(nextRetryAt);
  const needsToken = issueCode === "unauthorized";

  const host = urlHost(origin);
  const status = probing
    ? { icon: <Spinner size={13} />, text: <>Looking for Helm on this computer…</> }
    : needsToken
      ? { icon: <KeyRound size={13} className="text-warn" />, text: "This computer requires a pairing code." }
      : issueCode === "forbidden"
        ? { icon: <ShieldAlert size={13} className="text-bad" />, text: "This page isn't allowed to connect to Helm on this computer." }
        : { icon: <WifiOff size={13} className="text-fg-3" />, text: <>Not answering yet
          {seconds !== undefined && <span className="tnum"> · trying again in {seconds}s</span>}</> };

  return <div className="relative flex h-full flex-col overflow-hidden bg-canvas" data-connect-screen>
    {/* Titanium spotlight */}
    <div aria-hidden className="pointer-events-none absolute inset-0"
      style={{ background: "radial-gradient(640px 420px at 50% 18%, color-mix(in srgb, var(--c-fg) 7%, transparent), transparent 70%)" }} />
    <div aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.35]"
      style={{ backgroundImage: "linear-gradient(var(--c-line) 1px, transparent 1px), linear-gradient(90deg, var(--c-line) 1px, transparent 1px)",
        backgroundSize: "48px 48px", maskImage: "radial-gradient(520px 360px at 50% 22%, black, transparent 75%)" }} />

    <main className="relative z-0 m-auto flex w-full max-w-[420px] flex-col items-center px-4 py-10 animate-pop-in">
      <div className="relative mb-6">
        <div aria-hidden className="absolute -inset-6 rounded-full opacity-60 blur-2xl"
          style={{ background: "radial-gradient(circle, color-mix(in srgb, var(--c-fg) 14%, transparent), transparent 70%)" }} />
        <img src={logo} alt="Helm" width={72} height={72} draggable={false}
          className="relative size-[72px] rounded-[18px] shadow-[0_0_0_1px_rgb(255_255_255/0.08),0_18px_40px_-10px_rgb(0_0_0/0.8)]" />
      </div>
      <h1 className="text-center text-[22px] leading-7 font-semibold tracking-[-0.02em] text-fg">
        {needsToken ? "Sign in to this computer" : "Helm isn’t running on this computer"}
      </h1>
      <p className="mt-1.5 text-center text-sm text-fg-3">
        {needsToken
          ? "Enter the pairing code shown by the Helm app on this computer."
          : "Open the Helm app from Applications or your menu bar to reconnect. This page will connect automatically once it starts."}
      </p>

      <div className="mt-7 w-full card p-4 shadow-pop">
        <div role="status" aria-live="polite" className={cx("flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm",
          needsToken ? "bg-warn-soft text-fg-2" : "bg-field text-fg-3")}>
          <span className="grid w-4 shrink-0 place-items-center">{status.icon}</span>
          <span className="min-w-0 flex-1">{status.text}</span>
          {!probing && !needsToken && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={retryNow}>
            <RotateCw size={12} /> Try now</button>}
        </div>
        {(needsToken || hasToken) && <form className="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); connect(origin, token); }}>
          <label className="label">Pairing code
            <div className="relative">
              <input className="field h-9 pr-9 font-mono text-sm" type={revealToken ? "text" : "password"} value={token} onChange={(e) => setToken(e.target.value)}
                autoComplete="off" placeholder="Pairing code from this computer" autoFocus={needsToken} />
              <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
                aria-label={revealToken ? "Hide pairing code" : "Show pairing code"} title={revealToken ? "Hide" : "Show"}
                onClick={() => setRevealToken((v) => !v)}>{revealToken ? <EyeOff size={13} /> : <Eye size={13} />}</button>
            </div>
          </label>
          <button className="btn btn-primary btn-lg mt-1 w-full" disabled={probing || !token}>
            {probing ? <Spinner size={14} className="text-primary-ink" /> : null}
            {probing ? "Connecting" : "Connect"} {!probing && <ArrowRight size={14} />}
          </button>
        </form>}
      </div>

      <div className="mt-5 w-full">
        <button
          type="button"
          data-connect-details-toggle
          aria-expanded={showDetails}
          onClick={() => setShowDetails((v) => !v)}
          className="inline-flex items-center gap-1 px-0.5 text-xs text-fg-3 transition-colors hover:text-fg"
        >
          {showDetails ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Details
        </button>
        {showDetails && (
          <div data-connect-details className="mt-2.5 flex flex-col gap-2 rounded-xl border border-line bg-surface p-3.5 text-xs text-fg-3">
            <p>Address: <span className="font-mono text-fg-2">{host}</span></p>
            {issue && <p className="break-words text-fg-3">{issue}</p>}
            <p className="pt-1 font-medium text-fg-2">Start the background service from a terminal:</p>
            <div className="flex flex-col gap-1.5">{snippets.map((item) => <CopySnippet key={item.command} {...item} />)}</div>
          </div>
        )}
      </div>
    </main>
  </div>;
}
