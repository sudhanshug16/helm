import { File } from "expo-file-system";
import { Platform } from "react-native";
import type { Attachment } from "@helm/protocol";

const MAX_VOICE_BYTES = 500_000;

export async function voiceAttachment(uri: string): Promise<Attachment> {
  const name = "Voice burst";
  const id = `voice-${Date.now()}`;
  if (Platform.OS === "web") {
    const blob = await (await fetch(uri)).blob();
    try {
      if (blob.size > MAX_VOICE_BYTES) throw new Error("Record a shorter voice burst");
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Voice burst could not be read"));
        reader.readAsDataURL(blob);
      });
      return { kind: "file", id, name, url, sizeBytes: blob.size };
    } finally {
      URL.revokeObjectURL(uri);
    }
  }
  const file = new File(uri);
  try {
    if (file.size > MAX_VOICE_BYTES) throw new Error("Record a shorter voice burst");
    return { kind: "file", id, name, url: `data:audio/mp4;base64,${await file.base64()}`, sizeBytes: file.size };
  } finally {
    if (file.exists) file.delete();
  }
}
