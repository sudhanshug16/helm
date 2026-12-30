import { createRoot } from "react-dom/client";
import { RecorderPanel } from "./components/RecorderPanel";
import type { HelmRecorderBridge } from "./lib/recorder-state";
import "./recorder.css";

const dark = matchMedia("(prefers-color-scheme: dark)");
function followSystem() {
  document.documentElement.dataset.theme = dark.matches ? "dark" : "light";
}
followSystem();
dark.addEventListener("change", followSystem);

// A browser preview shows the panel with made-up screens: `recorder.html?state=screen-off`.
function preview(state = new URLSearchParams(location.search).get("state")): HelmRecorderBridge {
  const picture = (content: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">${content}</svg>`)}`;
  const desktop = (sky: string, sea: string) => picture(`
    <defs><linearGradient id="sky" x2=".3" y2="1"><stop stop-color="${sky}"/><stop offset="1" stop-color="#ffdfbd"/></linearGradient></defs>
    <rect width="320" height="180" fill="url(#sky)"/>
    <path d="M0 130 Q80 48 170 100 T320 40 V180 H0" fill="${sea}" opacity=".55"/>
    <path d="M0 62 Q100 142 180 118 T320 72 V180 H0" fill="${sea}"/>
    <rect x="63" y="25" width="194" height="126" rx="7" fill="#fafafa"/>
    <path d="M68 31h42v114H68" fill="#e3e6eb"/>
    <path stroke="#c0cbd5" stroke-width="5" d="M125 51h80M125 65h110M125 78h97M125 91h108"/>
    <rect x="90" y="164" width="140" height="12" rx="4" fill="white" opacity=".4"/>`);
  const app = (page: string, rail: string, ink: string) => picture(`
    <rect width="320" height="180" fill="${page}"/>
    <path fill="${rail}" d="M0 0h320v14H0zM0 0h54v180H0zM258 0h62v180h-62z"/>
    <rect x="98" y="35" width="118" height="134" rx="4" fill="${rail}"/>
    <path stroke="${ink}" stroke-width="6" d="M109 51h54M109 68h88M109 81h73M109 94h88M109 107h60"/>
    <rect x="109" y="133" width="96" height="18" rx="4" fill="${ink}"/>`);
  const os = { screen: state === "screen-off" ? "denied" : "granted", microphone: "granted", camera: "granted" } as const;
  return {
    get: async () => ({
      platform: "darwin", os, hub: state !== "no-hub",
      microphones: [{ deviceId: "a", label: "MacBook Pro Microphone" }, { deviceId: "b", label: "AirPods Pro" }], cameras: [{ deviceId: "c", label: "FaceTime HD Camera" }],
    }),
    sources: async () => state === "screen-off" ? [] : [
      { id: "screen:1", name: "Built-in Display", kind: "screen", thumbnailDataUrl: desktop("#73a7da", "#244c70") }, { id: "screen:2", name: "LG UltraFine", kind: "screen", thumbnailDataUrl: desktop("#9387c1", "#584770") },
      { id: "window:1", name: "Checkout: Figma", kind: "window", thumbnailDataUrl: app("#e7e7eb", "#fff", "#797baa") }, { id: "window:2", name: "Pull request 214: a long title that does not fit", kind: "window", thumbnailDataUrl: app("#202831", "#313c48", "#79b1a2") },
      { id: "window:3", name: "Terminal", kind: "window", thumbnailDataUrl: "" },
    ],
    start: async () => { if (state === "error") throw new Error("macOS doesn't let Helm use the microphone."); },
    permission: async () => os, onShown: () => () => {}, close: () => {},
  };
}

createRoot(document.getElementById("root")!).render(<RecorderPanel bridge={window.helmRecorder ?? preview()} />);
