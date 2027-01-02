import androidControl from "@helm/android-control";
import { Platform, Share } from "react-native";

export interface CopyTextOptions {
  /** Mark the clipboard entry sensitive on Android (`ClipDescription.EXTRA_IS_SENSITIVE`) and never fall back to Share. */
  sensitive?: boolean;
}

/** Copies text to the system clipboard (Android native / web), falling back to the share sheet for non-sensitive text. */
export async function copyText(text: string, options: CopyTextOptions = {}): Promise<boolean> {
  if (!text) return false;
  const sensitive = options.sensitive === true;
  try {
    if (Platform.OS === "android" && androidControl.isSupported) {
      const result = await androidControl.copyToClipboard(text, sensitive);
      if (result.ok) return true;
    } else if (Platform.OS === "web" && globalThis.navigator?.clipboard) {
      await globalThis.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the share sheet only for non-sensitive text.
  }
  if (sensitive) return false;
  try {
    const result = await Share.share({ message: text });
    return result.action === Share.sharedAction;
  } catch {
    return false;
  }
}
