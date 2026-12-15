import androidControl from "@helm/android-control";
import { Platform, Share } from "react-native";

/** Copies text to the system clipboard (Android native / web), falling back to the share sheet. */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (Platform.OS === "android" && androidControl.isSupported) {
      const result = await androidControl.copyToClipboard(text);
      if (result.ok) return true;
    } else if (Platform.OS === "web" && globalThis.navigator?.clipboard) {
      await globalThis.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the share sheet.
  }
  try {
    const result = await Share.share({ message: text });
    return result.action === Share.sharedAction;
  } catch {
    return false;
  }
}
