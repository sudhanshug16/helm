import { useEffect, useState } from "react";
import { ArrowRight, Check, Copy, Eye, EyeOff, KeyRound, RotateCw, ShieldAlert, WifiOff } from "lucide-react";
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

/** Shown while the page's pod can't be reached: it is tried again on its own, or needs a pairing token. */
export function ConnectPodScreen() {
  const { origin, probing, issue, issueCode, nextRetryAt, hasToken, connect, retryNow } = useHelmStore(useShallow((state) => ({
    origin: state.origin, probing: state.probing, issue: state.issue, issueCode: state.issueCode,
    nextRetryAt: state.nextRetryAt, hasToken: state.hasToken, connect: state.connect, retryNow: state.retryNow,
  })));
  const [token, setToken] = useState("");
  const [revealToken, setRevealToken] = useState(false);
  const seconds = useCountdown(nextRetryAt);
  const needsToken = issueCode === "unauthorized";

  const host = urlHost(origin);
  const status = probing
    ? { icon: <Spinner size={13} />, text: <>Looking for a pod at <span className="font-mono text-fg-2">{host}</span>…</> }
    : needsToken
      ? { icon: <KeyRound size={13} className="text-warn" />, text: issue ?? "This pod requires a pairing token." }
      : issueCode === "forbidden"
        ? { icon: <ShieldAlert size={13} className="text-bad" />, text: issue }
        : { icon: <WifiOff size={13} className="text-fg-3" />, text: <>No pod at <span className="font-mono text-fg-2">{host}</span>
          {seconds !== undefined && <span className="tnum"> · retry in {seconds}s</span>}</> };

  return <div className="relative flex h-full flex-col overflow-hidden bg-canvas">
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
      <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.02em] text-fg">Connect to your Helm pod</h1>
      <p className="mt-1.5 text-center text-sm text-fg-3">Helm runs on <span className="font-mono text-fg-2">helmd</span>, a local-first daemon on this machine or anywhere on your tailnet.</p>

      <div className="mt-7 w-full card p-4 shadow-pop">
        <div role="status" aria-live="polite" className={cx("flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm",
          needsToken ? "bg-warn-soft text-fg-2" : "bg-field text-fg-3")}>
          <span className="grid w-4 shrink-0 place-items-center">{status.icon}</span>
          <span className="min-w-0 flex-1">{status.text}</span>
          {!probing && !needsToken && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={retryNow}>
            <RotateCw size={12} /> Retry</button>}
        </div>
        {(needsToken || hasToken) && <form className="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); connect(origin, token); }}>
          <label className="label">Pairing token
            <div className="relative">
              <input className="field h-9 pr-9 font-mono text-sm" type={revealToken ? "text" : "password"} value={token} onChange={(e) => setToken(e.target.value)}
                autoComplete="off" placeholder="HELM_TOKEN from the pod" autoFocus={needsToken} />
              <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
                aria-label={revealToken ? "Hide pairing token" : "Show pairing token"} title={revealToken ? "Hide" : "Show"}
                onClick={() => setRevealToken((v) => !v)}>{revealToken ? <EyeOff size={13} /> : <Eye size={13} />}</button>
            </div>
          </label>
          <button className="btn btn-primary btn-lg mt-1 w-full" disabled={probing || !token}>
            {probing ? <Spinner size={14} className="text-primary-ink" /> : null}
            {probing ? "Connecting" : "Connect"} {!probing && <ArrowRight size={14} />}
          </button>
        </form>}
      </div>

      <div className="mt-6 w-full">
        <p className="section-title mb-2 px-0.5">Start a pod locally</p>
        <div className="flex flex-col gap-1.5">{snippets.map((item) => <CopySnippet key={item.command} {...item} />)}</div>
        <p className="mt-3 px-0.5 text-xs text-fg-3">Helm connects automatically once <span className="font-mono">{host}</span> answers.</p>
      </div>
    </main>
  </div>;
}
