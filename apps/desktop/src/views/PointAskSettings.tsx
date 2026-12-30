import { useEffect, useState } from "react";
import { Crosshair, MousePointerClick, ShieldCheck, SquareDashedMousePointer, X } from "lucide-react";
import type { DictationConfig } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Kbd, Panel, Toggle, useAction } from "../components/ui";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { appPointAsk, useHelmApp } from "../lib/helm-app";
import { getDesktopBridge } from "../lib/desktop-bridge";

import { getLastPointAskRegistration, reservedHotkeys, startPointAsk, syncPointAsk } from "../lib/point-ask";
import { subscribePointAskStorage, usePointAskPref, type PointAskConfig } from "../lib/point-context";
import { formatAcceleratorLabel, shortcutsCollide } from "../lib/shortcut-recorder";
import { useHelmStore } from "../store/useHelmStore";
import { HotkeyField } from "./DictationSettings";

const POINT_SHORTCUT_PRESETS = [
  { label: "⌘ / Ctrl + J", value: "CommandOrControl+J" },
  { label: "Option / Alt + Shift + Space", value: "Alt+Shift+Space" },
  { label: "⌘ / Ctrl + Shift + Space", value: "CommandOrControl+Shift+Space" },
  { label: "Control + Option + Space", value: "Control+Alt+Space" },
  { label: "⌘ / Ctrl + Shift + P", value: "CommandOrControl+Shift+P" },
] as const;

/**
 * Device-local Ask shortcut. Dictate & Paste keeps its own shortcut.
 */
export function PointAskSettings({ dictation, isMac }: { dictation: DictationConfig; isMac: boolean }) {
  const { notify, openSettings } = useHelmStore(useShallow((s) => ({ notify: s.notify, openSettings: s.openSettings })));

  const action = useAction();
  const desktop = getDesktopBridge()?.pointAsk;
  const remote = isBrowserTab();
  const appReady = useHelmApp((state) => state.state === "ready");
  const { config, setConfig } = usePointAskPref(useShallow((s) => ({ config: s.config, setConfig: s.setConfig })));
  const [notice, setNotice] = useState<string | undefined>(() => {
    const last = getLastPointAskRegistration();
    return last && !last.ok ? last.error : undefined;
  });
  useEffect(() => subscribePointAskStorage(), []);
  // In Ardia the setting is the Helm app's, not this page's.
  useEffect(() => {
    if (!remote || !appReady) return;
    void appPointAsk.get().then(({ config: current, registration }) => { setConfig(current); setNotice(registration && !registration.ok ? registration.error : undefined); }).catch(() => {});
  }, [remote, appReady, setConfig]);
  const reserved = reservedHotkeys(dictation, isMac ? "darwin" : "other");


  const hotkeyLabel = config.enabled && config.shortcut ? formatAcceleratorLabel(config.shortcut, isMac) : undefined;

  const commit = async (patch: Partial<PointAskConfig>, toast?: string) => {
    const next = { ...config, ...patch };
    if (!next.agentRoleId) delete next.agentRoleId;
    const reg = remote ? await appPointAsk.set(next).then((answer) => { setConfig(answer.config); return answer.registration ?? undefined; }) : (setConfig(next), await syncPointAsk(next));
    setNotice(reg && !reg.ok ? reg.error : undefined);
    if (toast && (!reg || reg.ok)) notify(toast);
  };

  return (
    <Panel
      title="Ask Helm"
      icon={Crosshair}
      actions={<>
        {hotkeyLabel && <span className="hidden sm:inline-flex" data-point-ask-hotkey-badge title="Ask Helm shortcut"><Kbd>{hotkeyLabel}</Kbd></span>}
        {(desktop || (remote && appReady)) && (
          <button type="button" className="btn btn-sm" data-point-ask-try
            onClick={() => void action.run(async () => { if (remote) await appPointAsk.start(); else await startPointAsk(); })}>
            <Crosshair size={12} /> Try it
          </button>
        )}
      </>}
    >
      <div className="flex flex-col gap-4 p-4" data-point-ask-settings>
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-fg-2">
            Type or dictate a question. Choose Point at screen to attach an element or region before sending.
            {remote ? "Also in Helm's menu bar item." : "Also in the Command Palette and the menu bar."}
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-2xs text-fg-3">
            <span className="inline-flex items-center gap-1.5"><MousePointerClick size={12} className="text-fg-2" /> Click to snap to an element</span>
            <span className="inline-flex items-center gap-1.5"><SquareDashedMousePointer size={12} className="text-fg-2" /> Drag to capture a region</span>
            <span className="inline-flex items-center gap-1.5"><Kbd>esc</Kbd> cancels</span>
          </div>
        </div>
        {!desktop && !(remote && appReady) && <p className="text-2xs text-fg-3">{remote ? "Open the Helm app on this computer to change this." : "Available in Helm Desktop."}</p>}
        <Toggle
          name="point-ask-enabled"
          checked={config.enabled}
          onChange={(enabled) => void action.run(() => commit({ enabled }, enabled ? "Ask Helm shortcut on" : "Ask Helm shortcut off"))}
          label="Enable the Ask Helm hotkey"
          description="Opens a floating composer without capturing your screen. Esc returns you to your app."
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <HotkeyField
            kind="point"
            label="Ask Helm hotkey (works over any app)"
            value={config.shortcut}
            isMac={isMac}
            presets={POINT_SHORTCUT_PRESETS}
            recordingPrompt="Press any shortcut — Esc to cancel"
            onCommit={(shortcut) => void action.run(() => commit(
              { shortcut },
              shortcut ? `Ask Helm shortcut set to ${formatAcceleratorLabel(shortcut, isMac)}` : "Ask Helm shortcut cleared",
            ))}
            onRecordingChange={(recording) => {
              // Pause the live hotkey while recording so pressing it doesn't open the overlay.
              if (recording) void desktop?.configure({ enabled: false, shortcut: "" }).catch(() => {});
              else if (!remote) void syncPointAsk(config);
            }}
            onNotice={setNotice}
            presetBlockedReason={(value) => {
              const clash = reserved.find((entry) => shortcutsCollide(entry.shortcut, value, isMac));
              return clash ? `Already your ${clash.label} hotkey` : undefined;
            }}
          >
            {config.shortcut && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" className="btn btn-ghost btn-sm" data-point-shortcut-clear
                  onClick={() => void action.run(() => commit({ shortcut: "" }, "Ask Helm shortcut cleared"))}>
                  <X size={11} /> Clear
                </button>
              </div>
            )}
            {notice && <div className="text-2xs text-warn" data-point-shortcut-error>{notice}</div>}
          </HotkeyField>

        </div>
        {isMac && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-field px-3 py-2.5 text-2xs leading-relaxed text-fg-3">
            <ShieldCheck size={14} className="shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1">
              Snapping to elements in other apps uses macOS Accessibility. Without it you can still drag to select a region
              {remote ? "." : ", and snapping inside Helm's own tabs always works."} Region screenshots need Screen Recording.
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => openSettings("permissions")}>
              Open Permissions
            </button>
          </div>
        )}
      </div>
    </Panel>
  );
}
