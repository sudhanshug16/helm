import { useEffect } from "react";
import androidControl from "@helm/android-control";
import { Platform } from "react-native";

let secureHoldCount = 0;

function applySecureFlag(secure: boolean): void {
  if (Platform.OS !== "android" || !androidControl.isSupported) return;
  void androidControl.setScreenSecure(secure).catch(() => undefined);
}

/**
 * Acquires Android `FLAG_SECURE` while a secret field is visible, keeping a ref count so
 * overlapping secret surfaces never clear the flag early. Returns the release function.
 */
export function acquireScreenSecure(): () => void {
  let released = false;
  secureHoldCount += 1;
  if (secureHoldCount === 1) applySecureFlag(true);
  return () => {
    if (released) return;
    released = true;
    secureHoldCount = Math.max(0, secureHoldCount - 1);
    if (secureHoldCount === 0) applySecureFlag(false);
  };
}

/**
 * Keeps the screen out of Android's recent-apps preview (`FLAG_SECURE`) ONLY while `active` is true
 * (i.e. while a secret entry field is visible on screen).
 */
export function usePreventScreenCapture(active = true): void {
  useEffect(() => {
    if (!active) return;
    return acquireScreenSecure();
  }, [active]);
}

/** Test helper: resets the in-memory ref count between tests. */
export function resetScreenSecurityForTests(): void {
  secureHoldCount = 0;
}
