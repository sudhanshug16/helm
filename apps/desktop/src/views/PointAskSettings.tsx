import { useState } from "react";
import { Crosshair, MousePointerClick, ShieldCheck, SquareDashedMousePointer, X } from "lucide-react";
import type { DictationConfig } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Kbd, Panel, Toggle, useAction } from "../components/ui";
import { getDesktopBridge } from "../lib/desktop-bridge";
import { resolveVoiceAgent } from "../lib/dictation-recorder";
import { getLastPointAskRegistration, reservedHotkeys, startPointAsk, syncPointAsk } from "../lib/point-ask";
import { readPointAskConfig, savePointAskConfig, type PointAskConfig } from "../lib/point-context";
import { formatAcceleratorLabel, shortcutsCollide } from "../lib/shortcut-recorder";
import { useHelmStore } from "../store/useHelmStore";
import { HotkeyField } from "./DictationSettings";

const POINT_SHORTCUT_PRESETS = [
  { label: "Option / Alt + Shift + Space", value: "Alt+Shift+Space" },
  { label: "⌘ / Ctrl + Shift + Space", value: "CommandOrControl+Shift+Space" },
  { label: "Control + Option + Space", value: "Control+Alt+Space" },
  { label: "⌘ / Ctrl + Shift + P", value: "CommandOrControl+Shift+P" },
] as const;

/**
 * Settings → Dictation → Point & Ask: enable toggle, global hotkey (refuses the Dictate & Paste /
 * Talk to Agent hotkeys) and the agent questions go to. Stored on this device.
 */
export function PointAskSettings({ dictation, isMac }: { dictation: DictationConfig; isMac: boolean }) {
  const { roles, notify, openSettings } = useHelmStore(useShallow((s) => ({ roles: s.roles, notify: s.notify, openSettings: s.openSettings })));
  const store = useHelmStore.getState();
  const action = useAction();
  const desktop = getDesktopBridge()?.pointAsk;
  const [config, setConfig] = useState<PointAskConfig>(() => readPointAskConfig());
  const [notice, setNotice] = useState<string | undefined>(() => {
    const last = getLastPointAskRegistration();
    return last && !last.ok ? last.error : undefined;
  });
  const reserved = reservedHotkeys(dictation);
  const talkAgent = resolveVoiceAgent(store, dictation.agentRoleId);
  const roleExists = Boolean(config.agentRoleId && roles.some((role) => role.id === config.agentRoleId));
  const hotkeyLabel = config.enabled && config.shortcut ? formatAcceleratorLabel(config.shortcut, isMac) : undefined;

  const commit = async (patch: Partial<PointAskConfig>, toast?: string) => {
    const next = { ...config, ...patch };
    if (!next.agentRoleId) delete next.agentRoleId;
    savePointAskConfig(next);
    setConfig(next);
    const reg = await syncPointAsk(next);
    setNotice(reg && !reg.ok ? reg.error : undefined);
    if (toast && (!reg || reg.ok)) notify(toast);
  };

  return (
    <Panel
      title="Point & Ask"
      icon={Crosshair}
      actions={<>
        {hotkeyLabel && <span className="hidden sm:inline-flex" data-point-ask-hotkey-badge title="Point & Ask hotkey"><Kbd>{hotkeyLabel}</Kbd></span>}
        {desktop && (
          <button type="button" className="btn btn-sm" data-point-ask-try
            onClick={() => void action.run(() => startPointAsk())}>
            <Crosshair size={12} /> Try it
          </button>
        )}
      </>}
    >
      <div className="flex flex-col gap-4 p-4" data-point-ask-settings>
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-fg-2">
            Point at anything on screen and ask an agent about it in a floating chat — without switching apps.
            Also in the Command Palette and the menu bar.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-2xs text-fg-3">
            <span className="inline-flex items-center gap-1.5"><MousePointerClick size={12} className="text-fg-2" /> Click to snap to an element</span>
            <span className="inline-flex items-center gap-1.5"><SquareDashedMousePointer size={12} className="text-fg-2" /> Drag to capture a region</span>
            <span className="inline-flex items-center gap-1.5"><Kbd>esc</Kbd> cancels</span>
          </div>
        </div>
        {!desktop && <p className="text-2xs text-fg-3">Available in Helm Desktop.</p>}
        <Toggle
          name="point-ask-enabled"
          checked={config.enabled}
          onChange={(enabled) => void action.run(() => commit({ enabled }, enabled ? "Point & Ask hotkey on" : "Point & Ask hotkey off"))}
          label="Enable the Point & Ask hotkey"
          description="The overlay opens on the display under your cursor. Esc cancels and returns you to your app."
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <HotkeyField
            kind="point"
            label="Point & Ask hotkey (works over any app)"
            value={config.shortcut}
            isMac={isMac}
            presets={POINT_SHORTCUT_PRESETS}
            recordingPrompt="Press any shortcut — Esc to cancel"
            onCommit={(shortcut) => void action.run(() => commit(
              { shortcut },
              shortcut ? `Point & Ask hotkey set to ${formatAcceleratorLabel(shortcut, isMac)}` : "Point & Ask hotkey cleared",
            ))}
            onRecordingChange={(recording) => {
              // Pause the live hotkey while recording so pressing it doesn't open the overlay.
              if (recording) void desktop?.configure({ enabled: false, shortcut: "" }).catch(() => {});
              else void syncPointAsk(config);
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
                  onClick={() => void action.run(() => commit({ shortcut: "" }, "Point & Ask hotkey cleared"))}>
                  <X size={11} /> Clear
                </button>
              </div>
            )}
            {notice && <div className="text-2xs text-warn" data-point-shortcut-error>{notice}</div>}
          </HotkeyField>

          <label className="flex flex-col gap-1.5 text-xs">
            <span className="font-medium text-fg-2">Ask</span>
            <select
              aria-label="Point & Ask target agent"
              data-point-agent
              className="field h-8 text-xs"
              value={roleExists ? config.agentRoleId : ""}
              onChange={(e) => void action.run(() => commit({ agentRoleId: e.target.value || undefined }))}
            >
              <option value="">{talkAgent ? `Same as Talk to Agent (${talkAgent.name})` : "Default agent"}</option>
              {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
            </select>
            <span className="text-2xs text-fg-3">Each question opens a side chat; follow-ups stay in it. Pick another agent in the composer.</span>
          </label>
        </div>
        {isMac && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-field px-3 py-2.5 text-2xs leading-relaxed text-fg-3">
            <ShieldCheck size={14} className="shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1">
              Snapping to elements in other apps uses macOS Accessibility. Without it you can still drag to select a region,
              and snapping inside Helm's own tabs always works. Region screenshots need Screen Recording.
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
