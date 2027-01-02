import * as Haptics from "expo-haptics";
import { Platform } from "react-native";

/**
 * Intentional haptics only (no-ops on web and if hardware haptics fail):
 * - light on send
 * - selection on long-press menu and swipe threshold
 * - success / warning when a run finishes or fails while the chat is open
 */
const canHaptic = () => Platform.OS === "ios" || Platform.OS === "android";

export function hapticSend(): void {
  if (!canHaptic()) return;
  try {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
  } catch {
    // Ignore on unsupported devices.
  }
}

export function hapticSelection(): void {
  if (!canHaptic()) return;
  try {
    void Haptics.selectionAsync().catch(() => undefined);
  } catch {
    // Ignore on unsupported devices.
  }
}

export function hapticSuccess(): void {
  if (!canHaptic()) return;
  try {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
  } catch {
    // Ignore on unsupported devices.
  }
}

export function hapticWarning(): void {
  if (!canHaptic()) return;
  try {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
  } catch {
    // Ignore on unsupported devices.
  }
}
