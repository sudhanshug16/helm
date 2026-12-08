import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { Bot, Hand, Play, RotateCw, Unplug } from "lucide-react";
import { BrowserStreamServerMessage, type BrowserStreamClientMessage } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isShellShortcut, modifierMask, toViewport } from "../lib/browser";
import { browserStreamUrl, useHelmStore } from "../store/useHelmStore";
import { Spinner, useAction } from "./ui";

type StreamStatus = "connecting" | "live" | "closed" | "disconnected";
type Viewport = { width: number; height: number; dpr: number };

const RESIZE_DEBOUNCE_MS = 120;
/** ~30Hz pointer moves keep the remote page responsive without flooding a tailnet link. */
const MOVE_INTERVAL_MS = 33;
const QUALITY = 78;
const buttonNames = ["left", "middle", "right"] as const;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function measure(element: HTMLElement): Viewport {
  const rect = element.getBoundingClientRect();
  return {
    width: clamp(Math.round(rect.width), 160, 4096),
    height: clamp(Math.round(rect.height), 120, 4096),
    dpr: clamp(Math.round((window.devicePixelRatio || 1) * 100) / 100, 0.5, 3),
  };
}

function base64Blob(data: string, type: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** Text a keydown should insert remotely (printable keys, Enter, Tab). */
function keyText(event: ReactKeyboardEvent): string | undefined {
  if (event.metaKey || event.ctrlKey) return undefined;
  if (event.key.length === 1) return event.key;
  if (event.key === "Enter") return "\r";
  return undefined;
}

/**
 * Live, interactive view of one pod-hosted Chromium tab streamed over `WS /api/browser/stream`.
 * Binary messages are JPEG frames; text messages are JSON control frames. Input is forwarded while the canvas is focused.
 */
export function BrowserCanvas({ tabId }: { tabId: number }) {
  const { streamUrl, tab, receiveBrowserTab, dropBrowserTab, updateBrowserTab } = useHelmStore(useShallow((state) => ({
    streamUrl: browserStreamUrl(state), tab: state.browserTabs.find((item) => item.tabId === tabId),
    receiveBrowserTab: state.receiveBrowserTab, dropBrowserTab: state.dropBrowserTab, updateBrowserTab: state.updateBrowserTab,
  })));
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const viewport = useRef<Viewport>({ width: 1280, height: 800, dpr: 1 });
  const lastMove = useRef(0);
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [error, setError] = useState<string>();
  const [hasFrame, setHasFrame] = useState(false);
  const [generation, setGeneration] = useState(0);
  const action = useAction();

  const send = (message: BrowserStreamClientMessage) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  useEffect(() => {
    const element = wrap.current;
    if (!element) return;
    let disposed = false;
    let drawing = false;
    let queued: Blob | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    setStatus("connecting");
    setError(undefined);
    setHasFrame(false);

    const ws = new WebSocket(streamUrl);
    ws.binaryType = "blob";
    socket.current = ws;
    const emit = (message: BrowserStreamClientMessage) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };

    /** Draw the newest frame; frames arriving mid-decode replace each other so we never fall behind. */
    const draw = async (blob: Blob) => {
      if (drawing) { queued = blob; return; }
      drawing = true;
      try {
        const bitmap = await createImageBitmap(blob);
        try {
          const target = canvas.current;
          const context = target?.getContext("2d");
          if (!disposed && target && context) {
            if (target.width !== bitmap.width || target.height !== bitmap.height) {
              target.width = bitmap.width;
              target.height = bitmap.height;
            }
            context.drawImage(bitmap, 0, 0);
            setHasFrame(true);
          }
        } finally {
          bitmap.close();
        }
      } catch {
        // A corrupt frame is skipped; the next one repaints.
      } finally {
        drawing = false;
        const next = queued;
        queued = undefined;
        if (next && !disposed) void draw(next);
      }
    };

    ws.onopen = () => {
      viewport.current = measure(element);
      emit({ type: "subscribe", tabId, ...viewport.current, quality: QUALITY });
      setStatus("live");
    };
    ws.onmessage = (event: MessageEvent) => {
      if (disposed) return;
      if (event.data instanceof Blob) { void draw(event.data); return; }
      if (event.data instanceof ArrayBuffer) { void draw(new Blob([event.data], { type: "image/jpeg" })); return; }
      if (typeof event.data !== "string") return;
      let parsed: unknown;
      try { parsed = JSON.parse(event.data); } catch { return; }
      const message = BrowserStreamServerMessage.safeParse(parsed);
      if (!message.success) return;
      const frame = message.data;
      switch (frame.type) {
        case "meta":
          receiveBrowserTab(frame.tab);
          break;
        case "frame":
          if (frame.tabId === tabId) void draw(base64Blob(frame.data, frame.mimeType));
          break;
        case "closed":
          if (frame.tabId === tabId) { dropBrowserTab(tabId); setStatus("closed"); }
          break;
        case "error":
          setError(frame.message);
          break;
      }
    };
    ws.onerror = () => { if (!disposed) setError((current) => current ?? "Could not reach the pod browser stream."); };
    ws.onclose = () => { if (!disposed) setStatus((current) => current === "closed" ? current : "disconnected"); };

    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const next = measure(element);
        const current = viewport.current;
        if (next.width === current.width && next.height === current.height && next.dpr === current.dpr) return;
        viewport.current = next;
        emit({ type: "resize", ...next });
      }, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(element);

    // Wheel must be non-passive so the remote page scrolls instead of the Helm shell.
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = toViewport(event.clientX, event.clientY, element.getBoundingClientRect(), viewport.current);
      emit({ type: "mouse", action: "wheel", ...point, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifierMask(event) });
    };
    element.addEventListener("wheel", wheel, { passive: false });

    return () => {
      disposed = true;
      clearTimeout(resizeTimer);
      observer.disconnect();
      element.removeEventListener("wheel", wheel);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      ws.close();
      if (socket.current === ws) socket.current = null;
    };
  }, [streamUrl, tabId, generation, receiveBrowserTab, dropBrowserTab]);

  const point = (event: ReactMouseEvent) => toViewport(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect(), viewport.current);
  const mouse = (kind: "down" | "up", event: ReactMouseEvent) => {
    send({
      type: "mouse", action: kind, ...point(event), button: buttonNames[event.button] ?? "none", buttons: event.buttons,
      clickCount: clamp(event.detail || 1, 1, 4), modifiers: modifierMask(event),
    });
  };
  const key = (kind: "down" | "up", event: ReactKeyboardEvent) => {
    if (isShellShortcut(event)) return; // ⌘K / ⌘J / ⌘, / ⌘1… stay with Helm.
    // Let ⌘V / Ctrl+V reach the paste handler so the local clipboard goes to the remote page.
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
    if (event.nativeEvent.isComposing) return;
    // Forwarded keys belong to the remote page: keep Helm's single-key shortcuts (`C` new task, `/` filter) out of it.
    event.preventDefault();
    event.stopPropagation();
    send({
      type: "key", action: kind, key: event.key, code: event.code, keyCode: event.keyCode, modifiers: modifierMask(event),
      ...(kind === "down" && keyText(event) && { text: keyText(event) }),
    });
  };

  const paused = !!tab?.paused;
  const agentActive = !!tab?.agentActive && !paused;

  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
    {(agentActive || paused) && <div role="status"
      className="flex h-9 shrink-0 items-center gap-2.5 border-b border-line bg-surface px-3 text-xs text-fg-2">
      {agentActive ? <Bot size={13} className="text-info" /> : <Hand size={13} className="text-warn" />}
      <span className="min-w-0 flex-1 truncate">{agentActive ? "Agent is controlling this tab" : "Paused for human control — sign in or click freely"}</span>
      <button type="button" className="btn btn-ghost h-6 px-2 text-xs" disabled={action.busy}
        onClick={() => void action.run(() => updateBrowserTab({ tabId, paused: !paused }))}>
        {agentActive ? <><Hand size={12} /> Take over</> : <><Play size={12} /> Resume agent</>}
      </button>
    </div>}
    <div ref={wrap} tabIndex={0} aria-label={tab ? `Remote browser: ${tab.title || tab.url}` : "Remote browser"} data-browser-canvas
      className="relative min-h-0 flex-1 overflow-hidden bg-white outline-none focus-visible:ring-1 focus-visible:ring-line-2 focus-visible:ring-inset"
      onMouseMove={(event) => {
        const now = performance.now();
        if (now - lastMove.current < MOVE_INTERVAL_MS) return;
        lastMove.current = now;
        send({ type: "mouse", action: "move", ...point(event), buttons: event.buttons, modifiers: modifierMask(event) });
      }}
      onMouseDown={(event) => { event.currentTarget.focus({ preventScroll: true }); mouse("down", event); }}
      onMouseUp={(event) => mouse("up", event)}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => key("down", event)}
      onKeyUp={(event) => key("up", event)}
      onPaste={(event) => {
        const text = event.clipboardData.getData("text/plain");
        if (!text) return;
        event.preventDefault();
        send({ type: "paste", text });
      }}>
      <canvas ref={canvas} className="block size-full select-none" draggable={false} />
      {(!hasFrame || status !== "live") && <div className="absolute inset-0 grid place-items-center bg-canvas">
        <div className="flex flex-col items-center gap-3 text-center text-sm text-fg-3">
          {status === "connecting" || (status === "live" && !error)
            ? <><Spinner size={16} /><span>{status === "connecting" ? "Connecting to the pod browser…" : "Waiting for the first frame…"}</span></>
            : <>
              <Unplug size={18} />
              <span>{status === "closed" ? "This tab was closed." : error ?? "The browser stream disconnected."}</span>
              {status !== "closed" && <button type="button" className="btn btn-ghost h-7 text-xs" onClick={() => setGeneration((value) => value + 1)}>
                <RotateCw size={12} /> Reconnect</button>}
            </>}
        </div>
      </div>}
    </div>
  </div>;
}
