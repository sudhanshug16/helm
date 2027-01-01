/**
 * Machine-local Microphone Setups & Profiles (ported from Vaani's LocalPreferences + SetupLabel):
 *  - Fingerprints the current desk hardware setup from connected audio inputs (excluding virtual/aggregate noise).
 *  - Remembers your preferred microphone automatically for each hardware setup (e.g. "MacBook + AirPods Pro" vs "USB Studio Mic").
 *  - Supports named manual profiles ("Home", "Office") that stay pinned across restarts & hardware changes until switched back to Automatic.
 *  - Flags a missing preferred mic clearly rather than silently switching to the wrong input.
 */

import type { MicrophoneChoice } from "@helm/protocol";

export const MIC_PROFILES_STORAGE_KEY = "helm.dictation.micProfiles.v1";

export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

export interface MicSetupPreference {
  /** Human-readable name (e.g. "Home", "Office", or auto-generated "AirPods Pro + MacBook Air"). */
  name: string;
  micDeviceId: string;
  micLabel: string;
  updatedAt: string;
}

export interface MicProfilesState {
  /** Auto-matched preferences keyed by hardware setup fingerprint. */
  setups: Record<string, MicSetupPreference>;
  /** Named manual profiles (e.g. "Home", "Office") keyed by profile ID. */
  manualProfiles: Record<string, MicSetupPreference>;
  /** Active manual profile ID, or `null` for Automatic hardware setup matching. */
  manualProfileId: string | null;
}

export interface ResolvedMicChoice {
  mode: "automatic" | "manual";
  setupId: string;
  setupLabel: string;
  profileName?: string;
  preferred?: MicSetupPreference;
  /** Matched live device to pass to `getUserMedia`, or `undefined` to use OS default / ask user. */
  device?: AudioInputDevice;
  /** True when a remembered/pinned mic is currently disconnected. */
  missingPreferred: boolean;
}

const emptyState = (): MicProfilesState => ({ setups: {}, manualProfiles: {}, manualProfileId: null });

/** Without Chromium's pseudo-devices (`default`, `communications`) and blank entries. The one `default` stands for is first: Helm uses it until another is chosen. */
export function realAudioInputs(devices: readonly AudioInputDevice[]): AudioInputDevice[] {
  const seen = new Set<string>();
  const out: AudioInputDevice[] = [];
  for (const d of devices) {
    const id = d.deviceId?.trim();
    const label = cleanDeviceLabel(d.label || "");
    if (!id || id === "default" || id === "communications") continue;
    if (/cadaggregate|private aggregate/i.test(label)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ deviceId: id, label: label || "Microphone" });
  }
  const system = cleanDeviceLabel(devices.find((d) => d.deviceId === "default")?.label || "");
  const at = system ? out.findIndex((d) => d.label === system) : -1;
  if (at > 0) out.unshift(...out.splice(at, 1));
  return out;
}

export function cleanDeviceLabel(raw: string): string {
  return raw
    .replace(/^Default\s*-\s*/i, "")
    .replace(/^Communications\s*-\s*/i, "")
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "")
    .trim();
}

/** Build a stable hardware fingerprint + readable setup label (like Vaani's SetupLabel). */
export function computeHardwareSetup(devices: readonly AudioInputDevice[]): { setupId: string; label: string } {
  const real = realAudioInputs(devices);
  if (real.length === 0) return { setupId: "default", label: "This Computer" };

  // Stable fingerprint uses sorted normalized labels (since Chromium deviceIds can rotate across profiles, while USB/BT names stay stable).
  const sortedNames = real
    .map((d) => d.label)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

  const counts = new Map<string, number>();
  for (const name of sortedNames) counts.set(name, (counts.get(name) ?? 0) + 1);
  const labelParts = [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} × ${count}` : name));
  const label = labelParts.slice(0, 3).join(" + ") + (labelParts.length > 3 ? ` +${labelParts.length - 3}` : "");
  const setupId = sortedNames.map((n) => n.toLowerCase()).join("|");
  return { setupId, label: label || "This Computer" };
}

export function readMicProfiles(): MicProfilesState {
  try {
    const raw = localStorage.getItem(MIC_PROFILES_STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<MicProfilesState>;
    return {
      setups: parsed.setups && typeof parsed.setups === "object" ? { ...parsed.setups } : {},
      manualProfiles: parsed.manualProfiles && typeof parsed.manualProfiles === "object" ? { ...parsed.manualProfiles } : {},
      manualProfileId: typeof parsed.manualProfileId === "string" ? parsed.manualProfileId : null,
    };
  } catch {
    return emptyState();
  }
}

export function writeMicProfiles(next: MicProfilesState): MicProfilesState {
  try {
    localStorage.setItem(MIC_PROFILES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage failures */
  }
  return next;
}

function findMatchingDevice(pref: MicSetupPreference, live: readonly AudioInputDevice[]): AudioInputDevice | undefined {
  return live.find((d) => d.deviceId === pref.micDeviceId)
    ?? live.find((d) => d.label.toLowerCase() === pref.micLabel.toLowerCase());
}

/** Resolve which microphone Helm Dictation should use right now for the connected audio hardware. */
export function resolveActiveMic(
  devices: readonly AudioInputDevice[],
  state: MicProfilesState = readMicProfiles(),
): ResolvedMicChoice {
  const real = realAudioInputs(devices);
  const { setupId, label: setupLabel } = computeHardwareSetup(real);

  if (state.manualProfileId) {
    const pref = state.manualProfiles[state.manualProfileId];
    if (!pref) {
      return {
        mode: "manual",
        setupId,
        setupLabel,
        profileName: "Missing profile",
        missingPreferred: true,
      };
    }
    const matched = findMatchingDevice(pref, real);
    return {
      mode: "manual",
      setupId,
      setupLabel,
      profileName: pref.name,
      preferred: pref,
      device: matched,
      missingPreferred: !matched,
    };
  }

  const saved = state.setups[setupId];
  if (saved) {
    const matched = findMatchingDevice(saved, real);
    return {
      mode: "automatic",
      setupId,
      setupLabel,
      profileName: saved.name,
      preferred: saved,
      device: matched,
      missingPreferred: !matched,
    };
  }

  return {
    mode: "automatic",
    setupId,
    setupLabel,
    device: real[0],
    missingPreferred: false,
  };
}

export function rememberMicForCurrentSetup(
  devices: readonly AudioInputDevice[],
  mic: AudioInputDevice,
): MicProfilesState {
  const current = readMicProfiles();
  const { setupId, label } = computeHardwareSetup(devices);
  const next: MicProfilesState = {
    ...current,
    manualProfileId: null,
    setups: {
      ...current.setups,
      [setupId]: {
        name: current.setups[setupId]?.name || label,
        micDeviceId: mic.deviceId,
        micLabel: mic.label,
        updatedAt: new Date().toISOString(),
      },
    },
  };
  return writeMicProfiles(next);
}

/** Back to Helm's own pick for the hardware connected now. */
export function forgetMicForCurrentSetup(devices: readonly AudioInputDevice[]): MicProfilesState {
  selectMicProfileMode(null);
  return deleteSavedMicSetup(computeHardwareSetup(devices).setupId);
}

/** The choice as Settings in Ardia shows it. */
export function micChoice(devices: readonly AudioInputDevice[], state: MicProfilesState = readMicProfiles()): MicrophoneChoice {
  const { preferred, device } = resolveActiveMic(devices, state);
  return {
    devices: realAudioInputs(devices),
    setups: Object.entries(state.manualProfiles).map(([id, { name, micLabel }]) => ({ id, name, label: micLabel })).sort((a, b) => a.name.localeCompare(b.name)),
    ...(preferred && { chosen: { label: preferred.micLabel, ...(device && { deviceId: device.deviceId }), ...(state.manualProfileId && { setup: state.manualProfileId }) } }),
  };
}

export function saveManualMicProfile(name: string, mic: AudioInputDevice, activate = true): { state: MicProfilesState } {
  const current = readMicProfiles();
  const cleanName = name.trim() || mic.label || "Custom Setup";
  const profileId = `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const next: MicProfilesState = {
    ...current,
    manualProfileId: activate ? profileId : current.manualProfileId,
    manualProfiles: {
      ...current.manualProfiles,
      [profileId]: {
        name: cleanName,
        micDeviceId: mic.deviceId,
        micLabel: mic.label,
        updatedAt: new Date().toISOString(),
      },
    },
  };
  return { state: writeMicProfiles(next) };
}

export function selectMicProfileMode(profileId: string | null): MicProfilesState {
  const current = readMicProfiles();
  return writeMicProfiles({ ...current, manualProfileId: profileId });
}

export function deleteSavedMicSetup(setupId: string): MicProfilesState {
  const current = readMicProfiles();
  const setups = { ...current.setups };
  delete setups[setupId];
  return writeMicProfiles({ ...current, setups });
}

export function deleteManualMicProfile(profileId: string): MicProfilesState {
  const current = readMicProfiles();
  const manualProfiles = { ...current.manualProfiles };
  delete manualProfiles[profileId];
  return writeMicProfiles({
    ...current,
    manualProfiles,
    manualProfileId: current.manualProfileId === profileId ? null : current.manualProfileId,
  });
}

export async function enumerateLiveAudioInputs(): Promise<AudioInputDevice[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return [];
  const list = await navigator.mediaDevices.enumerateDevices();
  return realAudioInputs(
    list
      .filter((d) => d.kind === "audioinput")
      .map((d) => ({ deviceId: d.deviceId, label: d.label })),
  );
}

/* ---------------------- temporary (in-memory) mic override ---------------------- */

/**
 * A mic picked from the Dictation Pill for "right now" (e.g. Bluetooth headphones to walk and talk).
 * Lives in memory only: it never touches {@link MIC_PROFILES_STORAGE_KEY} or the saved setup default.
 */
export interface TemporaryMicOverride {
  deviceId: string;
  label: string;
}

export interface ActiveDictationMic {
  /** Saved-profile resolution (what Dictation would use without an override). */
  resolved: ResolvedMicChoice;
  /** The saved setup default's live device, if connected. */
  defaultDevice?: AudioInputDevice;
  /** Device to capture from (`undefined` = OS default). */
  device?: AudioInputDevice;
  /** True when `device` comes from a live temporary override (differs from the setup default). */
  isTemporary: boolean;
  /** The override to keep (`null` once it was cleared: disconnected, or equal to the setup default). */
  override: TemporaryMicOverride | null;
  /** The override was dropped because its device is no longer connected. */
  overrideDisconnected: boolean;
}

/**
 * Resolve the mic for the next (or current) dictation: a still-connected temporary override wins;
 * a disconnected one is dropped and the saved setup default is used instead.
 */
export function resolveActiveDictationMic(
  devices: readonly AudioInputDevice[],
  savedProfiles: MicProfilesState = readMicProfiles(),
  tempOverride: TemporaryMicOverride | null = null,
): ActiveDictationMic {
  const resolved = resolveActiveMic(devices, savedProfiles);
  const defaultDevice = resolved.device;
  if (!tempOverride) {
    return { resolved, defaultDevice, device: defaultDevice, isTemporary: false, override: null, overrideDisconnected: false };
  }
  const real = realAudioInputs(devices);
  const matched = real.find((d) => d.deviceId === tempOverride.deviceId)
    ?? real.find((d) => d.label.toLowerCase() === tempOverride.label.toLowerCase());
  if (!matched) {
    return { resolved, defaultDevice, device: defaultDevice, isTemporary: false, override: null, overrideDisconnected: true };
  }
  if (defaultDevice && matched.deviceId === defaultDevice.deviceId) {
    // Picking the setup default is the same as "Reset to default".
    return { resolved, defaultDevice, device: defaultDevice, isTemporary: false, override: null, overrideDisconnected: false };
  }
  return {
    resolved,
    defaultDevice,
    device: matched,
    isTemporary: true,
    override: { deviceId: matched.deviceId, label: matched.label },
    overrideDisconnected: false,
  };
}

/** Short HUD name for a mic ("MacBook Air Microphone" stays; drops "(Bluetooth)"-style OS suffixes). */
export function shortMicLabel(label: string): string {
  const clean = cleanDeviceLabel(label)
    .replace(/\s*\((?:built-in|bluetooth|usb audio|virtual|wireless|hands-free(?: ag audio)?)\)\s*$/i, "")
    .replace(/\s+(?:hands-free(?: ag audio)?|stereo)$/i, "")
    .trim();
  return clean || "Microphone";
}
