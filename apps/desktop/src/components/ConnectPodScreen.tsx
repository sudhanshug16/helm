import { useEffect, useState } from "react";
import { ArrowRight, Check, ChevronDown, Cloud, Copy, Eye, EyeOff, Gauge, Globe, KeyRound, Laptop, Play, RotateCw, ShieldAlert, WifiOff } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { isDesktop } from "../lib/desktop-bridge";
import { DEFAULT_DAEMON } from "../lib/helm-client";
import { pendingHubOnboarding, setPendingHubOnboarding } from "../lib/hub";
import { hostOf, latencyText, mergePodsIntoConfig, parsePodTarget, podChoices, type PodChoice, type PodProbe, type SharedPodConfig } from "../lib/pod-config";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Dot, Spinner } from "./ui";
import logo from "../../assets/icons/icon.png";

const snippets = [
  { label: "Installed", command: "helmd" },
  { label: "From source", command: "bun run dev:daemon" },
];

function CopySnippet({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button type="button" title={`Copy “${command}”`} onClick={() => {
    void navigator.clipboard.writeText(command).then(() => setCopied(true))
      .catch(() => useHelmStore.getState().notify("Clipboard is unavailable. Select the command to copy it."));
  }} className="group flex h-9 w-full items-center gap-2.5 rounded-lg border border-line bg-field px-3 text-left transition-colors hover:border-line-2 hover:bg-hover">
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

function PodReach({ pod, probing }: { pod: PodChoice; probing: boolean }) {
  if (pod.reachable === undefined) return probing ? <Spinner size={11} /> : <span className="text-2xs text-fg-3">Not checked</span>;
  return pod.reachable
    ? <span className="flex items-center gap-1.5 text-2xs text-fg-2 tnum"><Dot tone="ok" />{latencyText(pod.latencyMs) || "Reachable"}</span>
    : <span className="flex items-center gap-1.5 text-2xs text-fg-3"><Dot />Unreachable</span>;
}

/** Rows for the Paired pods card: every pod in the shared config (deduplicated by podId) plus this machine. */
export function pairedPodChoices(config: SharedPodConfig, probes: Record<string, PodProbe>): PodChoice[] {
  return config.pods.length ? podChoices({ config, probes, includeLocal: true }) : [];
}

export function PairedPodsList({ pods, origin, connecting, checking, findingPod, connect, findFastest }: {
  pods: PodChoice[]; origin: string; connecting: boolean; checking: boolean; findingPod: boolean;
  connect: (baseUrl: string) => void; findFastest: () => void;
}) {
  if (!pods.length) return null;
  return <section aria-label="Paired pods" className="mb-4 flex flex-col gap-2">
    <div className="flex items-center gap-2">
      <p className="section-title flex-1">Paired pods</p>
      <button type="button" className="btn btn-ghost h-6 px-2 text-xs" disabled={findingPod} onClick={findFastest}>
        {findingPod ? <Spinner size={12} /> : <Gauge size={12} />} Find fastest pod</button>
    </div>
    <div role="list" className="flex flex-col overflow-hidden rounded-lg border border-line">
      {pods.map((pod) => {
        const current = connecting && pod.urls.includes(origin);
        return <div role="listitem" key={pod.key} className="flex items-center gap-2.5 border-b border-line px-3 py-2 last:border-0">
          <span className="grid size-6 shrink-0 place-items-center rounded-md border border-line bg-surface text-fg-3">{pod.isLocal ? <Laptop size={12} /> : <Globe size={12} />}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-fg">{pod.name}</span>
            <span className="block truncate font-mono text-2xs text-fg-3">{hostOf(pod.baseUrl)}</span>
          </span>
          <PodReach pod={pod} probing={checking} />
          <button type="button" className={cx("btn h-7 text-xs", pod.reachable && "btn-primary")} disabled={current}
            aria-label={`Connect to ${pod.name}`} onClick={() => connect(pod.baseUrl)}>
            {current ? <Spinner size={12} /> : "Connect"}</button>
        </div>;
      })}
    </div>
  </section>;
}

/** Pods from the shared config (`~/.helm/pods.json`): one click to connect with the stored token. */
export function PairedPods() {
  const { podConfig, podProbes, findingPod, origin, probing, connect, probeKnownPods, probeAndSelectFastestPod } = useHelmStore(useShallow((state) => ({
    podConfig: state.podConfig, podProbes: state.podProbes, findingPod: state.findingPod, origin: state.origin, probing: state.probing,
    connect: state.connect, probeKnownPods: state.probeKnownPods, probeAndSelectFastestPod: state.probeAndSelectFastestPod,
  })));
  const [checking, setChecking] = useState(false);
  const known = podConfig.pods.length;
  useEffect(() => {
    if (!known) return;
    let alive = true;
    const check = () => { setChecking(true); void probeKnownPods().finally(() => { if (alive) setChecking(false); }); };
    check();
    const timer = setInterval(check, 10_000);
    return () => { alive = false; clearInterval(timer); };
  }, [known, probeKnownPods]);
  return <PairedPodsList pods={pairedPodChoices(podConfig, podProbes)} origin={origin} connecting={probing} checking={checking}
    findingPod={findingPod} connect={(baseUrl) => connect(baseUrl)} findFastest={() => void probeAndSelectFastestPod()} />;
}

/**
 * Optional teammate onboarding: Hub URL + personal API key, applied once a pod
 * is live (key → the pod's secret store, then `hub.configure`). Held in memory only.
 */
export function HubOnboardingSection({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const pending = pendingHubOnboarding();
  const [open, setOpen] = useState(defaultOpen || !!pending);
  const [url, setUrl] = useState(pending?.url ?? "");
  const [apiKey, setApiKey] = useState(pending?.apiKey ?? "");
  const [reveal, setReveal] = useState(false);
  const [error, setError] = useState("");
  const update = (nextUrl: string, nextKey: string) => {
    setUrl(nextUrl);
    setApiKey(nextKey);
    try {
      setPendingHubOnboarding({ url: nextUrl, apiKey: nextKey });
      setError("");
    } catch (reason) {
      setPendingHubOnboarding(undefined);
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const ready = !!url.trim() && !!apiKey.trim() && !error;
  return <section aria-label="Helm Hub" className="mt-4 border-t border-line pt-3">
    <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}
      className="flex w-full items-center gap-2 rounded-md px-0.5 py-1 text-left text-xs text-fg-3 hover:text-fg-2">
      <Cloud size={13} /><span className="flex-1">Connect Helm Hub (Team API Key)</span>
      {ready && <span className="flex items-center gap-1 text-ok"><Check size={11} /> Ready</span>}
      <ChevronDown size={13} className={cx("transition-transform", open && "rotate-180")} />
    </button>
    {open && <div className="mt-2 flex flex-col gap-2.5 animate-fade-in">
      <label className="label">Hub URL
        <input className="field h-8 font-mono text-sm" name="hubUrl" value={url} spellCheck={false} autoComplete="off" placeholder="https://hub.your-team.dev"
          aria-invalid={!!error} onChange={(e) => update(e.target.value, apiKey)} />
      </label>
      <label className="label">Your Hub API key
        <div className="relative">
          <input className="field h-8 pr-9 font-mono text-sm" name="hubApiKey" type={reveal ? "text" : "password"} value={apiKey} spellCheck={false} autoComplete="off"
            placeholder="From your Hub admin" onChange={(e) => update(url, e.target.value)} />
          <button type="button" className="icon-btn absolute top-1/2 right-0.5 size-7 -translate-y-1/2" tabIndex={-1}
            aria-label={reveal ? "Hide Hub API key" : "Show Hub API key"} onClick={() => setReveal((v) => !v)}>{reveal ? <EyeOff size={13} /> : <Eye size={13} />}</button>
        </div>
      </label>
      {error ? <p role="alert" className="text-xs text-bad">{error}</p>
        : <p className="text-2xs text-fg-3">Optional. Applied as soon as a pod connects: the key goes to the pod's secret store, never into settings.</p>}
    </div>}
  </section>;
}

/** Shown whenever no pod is connected: calm, centered, and one click from live. */
export function ConnectPodScreen() {
  const {
    origin, mode, probing, issue, issueCode, nextRetryAt, hasToken, findingPod, connect, retryNow, updatePodConfig,
    localPod, startingLocalPod, startLocalPod, forceRestartLocalPod, refreshLocalPodStatus,
  } = useHelmStore(useShallow((state) => ({
    origin: state.origin, mode: state.mode, probing: state.probing, issue: state.issue, issueCode: state.issueCode,
    nextRetryAt: state.nextRetryAt, hasToken: state.hasToken, findingPod: state.findingPod, connect: state.connect, retryNow: state.retryNow,
    updatePodConfig: state.updatePodConfig, localPod: state.localPod, startingLocalPod: state.startingLocalPod,
    startLocalPod: state.startLocalPod, forceRestartLocalPod: state.forceRestartLocalPod, refreshLocalPodStatus: state.refreshLocalPodStatus,
  })));
  // Helm Desktop ships helmd: one click runs it here. Until the first status arrives, assume the bundle has it.
  const canStartLocal = localPod ? localPod.bundled : isDesktop();
  useEffect(() => { void refreshLocalPodStatus().catch(() => {}); }, [refreshLocalPodStatus]);
  const [url, setUrl] = useState(origin);
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [revealToken, setRevealToken] = useState(false);
  const [error, setError] = useState("");
  const seconds = useCountdown(nextRetryAt);
  const needsToken = issueCode === "unauthorized";
  const tokenVisible = showToken || needsToken || hasToken;
  useEffect(() => { setUrl(origin); }, [origin]);
  useEffect(() => { if (needsToken) setShowToken(true); }, [needsToken]);

  const host = (() => { try { return new URL(origin).host; } catch { return origin; } })();
  const status = startingLocalPod
    ? { icon: <Spinner size={13} />, text: "Starting Helm on this computer…" }
    : findingPod
    ? { icon: <Spinner size={13} />, text: "Finding the fastest pod…" }
    : probing
    ? { icon: <Spinner size={13} />, text: <>Looking for a pod at <span className="font-mono text-fg-2">{host}</span>…</> }
    : mode === "idle"
      ? { icon: <span className="dot" />, text: "Not connected. Enter a pod address to continue." }
      : needsToken
        ? { icon: <KeyRound size={13} className="text-warn" />, text: issue ?? "This pod requires a pairing token." }
        : issueCode === "forbidden"
          ? { icon: <ShieldAlert size={13} className="text-bad" />, text: issue }
          : { icon: <WifiOff size={13} className="text-fg-3" />, text: <>No pod at <span className="font-mono text-fg-2">{host}</span>
            {seconds !== undefined && <span className="tnum"> · retry in {seconds}s</span>}</> };

  return <div className="relative flex h-full flex-col overflow-hidden bg-canvas">
    <div data-drag-region className="absolute inset-x-0 top-0 z-10 h-10" />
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
      <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.02em] text-fg">{canStartLocal ? "Start Helm" : "Connect to your Helm pod"}</h1>
      <p className="mt-1.5 text-center text-sm text-fg-3">{canStartLocal
        ? "Helm runs right here on this computer. Remote pods are optional and sync in the background once paired."
        : <>Helm runs on <span className="font-mono text-fg-2">helmd</span>, a local-first daemon on this machine or anywhere on your tailnet.</>}</p>

      <div className="mt-7 w-full card p-4 shadow-pop">
        <div role="status" aria-live="polite" className={cx("mb-4 flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm",
          needsToken ? "bg-warn-soft text-fg-2" : "bg-field text-fg-3")}>
          <span className="grid w-4 shrink-0 place-items-center">{status.icon}</span>
          <span className="min-w-0 flex-1">{status.text}</span>
          {!probing && !startingLocalPod && mode === "offline" && !needsToken && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={retryNow}>
            <RotateCw size={12} /> Retry</button>}
        </div>
        {canStartLocal && <section aria-label="This computer" className="mb-4 flex flex-col gap-2">
          {localPod?.unresponsive ? <button type="button" className="btn btn-danger btn-lg w-full" disabled={startingLocalPod} onClick={() => void forceRestartLocalPod()}>
            {startingLocalPod ? <Spinner size={14} /> : <RotateCw size={14} />}
            {startingLocalPod ? "Restarting…" : "Force restart on this computer"}
          </button> : <button type="button" className="btn btn-primary btn-lg w-full" disabled={startingLocalPod} onClick={() => void startLocalPod()}>
            {startingLocalPod ? <Spinner size={14} className="text-primary-ink" /> : <Play size={14} />}
            {startingLocalPod ? "Starting…" : "Start on this computer"}
          </button>}
          {localPod?.error && !startingLocalPod && !localPod.running && <p role="alert" className="line-clamp-3 text-xs text-bad selectable"
            title={localPod.error}>{localPod.error}</p>}
          <div className="mt-2 flex items-center gap-2">
            <span className="h-px flex-1 bg-line" />
            <p className="text-2xs text-fg-3">Or connect to a remote pod (optional)</p>
            <span className="h-px flex-1 bg-line" />
          </div>
        </section>}
        <PairedPods />
        <form className="flex flex-col gap-3" onSubmit={(event) => {
          event.preventDefault();
          setError("");
          try {
            const target = parsePodTarget(url, token);
            if (target.meshToken) {
              updatePodConfig((config) => mergePodsIntoConfig({ ...config, meshToken: target.meshToken }, [{ baseUrl: target.baseUrl, ...(target.name && { name: target.name }) }]));
            }
            connect(target.baseUrl, target.token);
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
          }
        }}>
          <label className="label">Pod address or join code
            <input className="field h-9 font-mono text-sm" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false}
              autoComplete="off" placeholder={`${DEFAULT_DAEMON} or helm-mesh:…`} aria-invalid={!!error} />
          </label>
          {tokenVisible ? <label className="label animate-fade-in">Pairing token
            <div className="relative">
              <input className="field h-9 pr-9 font-mono text-sm" type={revealToken ? "text" : "password"} value={token} onChange={(e) => setToken(e.target.value)}
                autoComplete="off" placeholder="HELM_TOKEN from the pod" autoFocus={needsToken} />
              <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
                aria-label={revealToken ? "Hide pairing token" : "Show pairing token"} title={revealToken ? "Hide" : "Show"}
                onClick={() => setRevealToken((v) => !v)}>{revealToken ? <EyeOff size={13} /> : <Eye size={13} />}</button>
            </div>
          </label> : <button type="button" onClick={() => setShowToken(true)}
            className="-mt-1 self-start text-xs text-fg-3 underline decoration-line-2 underline-offset-2 hover:text-fg-2">Remote pod? Add a pairing token</button>}
          {error && <p role="alert" className="text-xs text-bad">{error}</p>}
          <button className={cx("btn btn-lg mt-1 w-full", !canStartLocal && "btn-primary")} disabled={probing && url === origin && !token}>
            {probing ? <Spinner size={14} className={canStartLocal ? undefined : "text-primary-ink"} /> : null}
            {probing ? "Connecting" : "Connect"} {!probing && <ArrowRight size={14} />}
          </button>
        </form>
        <HubOnboardingSection />
      </div>

      {!canStartLocal && <div className="mt-6 w-full">
        <p className="section-title mb-2 px-0.5">Start a pod locally</p>
        <div className="flex flex-col gap-1.5">{snippets.map((item) => <CopySnippet key={item.command} {...item} />)}</div>
        <p className="mt-3 px-0.5 text-xs text-fg-3">Helm connects automatically once <span className="font-mono">127.0.0.1:4242</span> answers. For a remote pod, paste its <span className="font-mono">helm-mesh:</span> join code or its <span className="font-mono">100.x</span> Tailscale address.</p>
      </div>}
    </main>
  </div>;
}
