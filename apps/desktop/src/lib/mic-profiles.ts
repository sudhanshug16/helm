/**
 * Machine-local Microphone Setups & Profiles (ported from Vaani's LocalPreferences + SetupLabel):
 *  - Fingerprints the current desk hardware setup from connected audio inputs (excluding virtual/aggregate noise).
 *  - Remembers your preferred microphone automatically for each hardware setup (e.g. "MacBook + AirPods Pro" vs "USB Studio Mic").
 *  - Supports named manual profiles ("Home", "Office") that stay pinned across restarts & hardware changes until switched back to Automatic.
 *  - Flags a missing preferred mic clearly rather than silently switching to the wrong input.
 */

export const MIC_PROFILES_STORAGE_KEY = "helm.dictation.micProfiles.v1";

export interface AudioInputDevice {
  deviceId: string;
  label: string;
  groupId?: string;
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

const EMPTY_STATE: MicProfilesState = {
  setups: {},
  manualProfiles: {},
  manualProfileId: null,
};

/** Filter out Chromium pseudo-devices (`default`, `communications`) and blank entries. */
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
    out.push({ deviceId: id, label: label || "Microphone", groupId: d.groupId });
  }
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
    if (typeof localStorage === "undefined") return { ...EMPTY_STATE, setups: {}, manualProfiles: {} };
    const raw = localStorage.getItem(MIC_PROFILES_STORAGE_KEY);
    if (!raw) return { ...EMPTY_STATE, setups: {}, manualProfiles: {} };
    const parsed = JSON.parse(raw) as Partial<MicProfilesState>;
    return {
      setups: parsed.setups && typeof parsed.setups === "object" ? { ...parsed.setups } : {},
      manualProfiles: parsed.manualProfiles && typeof parsed.manualProfiles === "object" ? { ...parsed.manualProfiles } : {},
      manualProfileId: typeof parsed.manualProfileId === "string" ? parsed.manualProfileId : null,
    };
  } catch {
    return { ...EMPTY_STATE, setups: {}, manualProfiles: {} };
  }
}

export function writeMicProfiles(next: MicProfilesState): MicProfilesState {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MIC_PROFILES_STORAGE_KEY, JSON.stringify(next));
    }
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
  customName?: string,
): MicProfilesState {
  const current = readMicProfiles();
  const { setupId, label } = computeHardwareSetup(devices);
  const next: MicProfilesState = {
    ...current,
    manualProfileId: null,
    setups: {
      ...current.setups,
      [setupId]: {
        name: customName?.trim() || current.setups[setupId]?.name || label,
        micDeviceId: mic.deviceId,
        micLabel: mic.label,
        updatedAt: new Date().toISOString(),
      },
    },
  };
  return writeMicProfiles(next);
}

export function saveManualMicProfile(name: string, mic: AudioInputDevice, activate = true): { state: MicProfilesState; profileId: string } {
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
  return { state: writeMicProfiles(next), profileId };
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
      .map((d) => ({ deviceId: d.deviceId, label: d.label, groupId: d.groupId })),
  );
}
