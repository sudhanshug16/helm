/**
 * Actionable dictation error classification (ported from Vaani's DictationIssue.swift).
 * Turns raw provider/OS errors into crisp, human-readable guidance with a 1-click recovery target.
 */

export type DictationIssueAction =
  | { kind: "sarvam_dashboard"; label: string; url: string }
  | { kind: "permissions"; label: string }
  | { kind: "microphones"; label: string }
  | { kind: "voice_settings"; label: string }
  | { kind: "polish_settings"; label: string }
  | { kind: "retry"; label: string };

export interface ClassifiedDictationIssue {
  title: string;
  recovery: string;
  detail: string;
  action: DictationIssueAction;
}

export const SARVAM_DASHBOARD_URL = "https://indus.sarvam.ai/";

export function classifyDictationIssue(rawMessage: string): ClassifiedDictationIssue {
  const detail = rawMessage.trim() || "Unknown dictation error";
  const text = detail.toLowerCase();

  if (text.includes("credits exhausted") || text.includes("insufficient credits") || text.includes("credit balance")) {
    return {
      title: "Sarvam credits exhausted",
      recovery: "Add credits in your Sarvam dashboard, then click Retry — your recorded audio is safely saved on disk.",
      detail,
      action: { kind: "sarvam_dashboard", label: "Open Sarvam dashboard", url: SARVAM_DASHBOARD_URL },
    };
  }

  if (text.includes("401") || text.includes("403") || text.includes("unauthorized") || text.includes("invalid api key") || text.includes("invalid subscription") || text.includes("api_key_invalid")) {
    return {
      title: "Speech API key rejected",
      recovery: "Check or replace your API key in Voice & Engine, then click Retry without re-recording.",
      detail,
      action: { kind: "voice_settings", label: "Check API key" },
    };
  }

  if (text.includes("429") || text.includes("rate limit") || text.includes("too many requests") || text.includes("quota")) {
    return {
      title: "Speech rate limit reached",
      recovery: "Wait a few seconds, then click Retry — your recorded audio is preserved on disk.",
      detail,
      action: { kind: "retry", label: "Retry saved audio" },
    };
  }

  if (text.includes("notallowederror") || text.includes("permission denied") || text.includes("microphone access") || text.includes("microphone permission")) {
    return {
      title: "Microphone access is off",
      recovery: "Check OS & site Microphone access in Settings → Permissions.",
      detail,
      action: { kind: "permissions", label: "Open Permissions" },
    };
  }

  if (text.includes("notfounderror") || text.includes("overconstrainederror") || text.includes("preferred microphone") || (text.includes("microphone") && text.includes("disconnected"))) {
    return {
      title: "Selected microphone unavailable",
      recovery: "Pick an active microphone or switch back to Automatic setup in the Microphones tab.",
      detail,
      action: { kind: "microphones", label: "Choose Microphone" },
    };
  }

  if (text.includes("polish")) {
    return {
      title: "Polishing failed",
      recovery: "Your raw transcript is preserved. Check your polish provider or model settings.",
      detail,
      action: { kind: "polish_settings", label: "Polish settings" },
    };
  }

  if (text.includes("timed out") || text.includes("timeout") || text.includes("fetch failed") || text.includes("network") || text.includes("offline") || text.includes("econn")) {
    return {
      title: "Couldn't reach speech service",
      recovery: "Check your internet connection and click Retry — your recorded audio is safely saved on disk.",
      detail,
      action: { kind: "retry", label: "Retry saved audio" },
    };
  }

  return {
    title: "Dictation failed",
    recovery: "Your recorded audio is saved on disk — fix the issue and click Retry without re-recording.",
    detail,
    action: { kind: "retry", label: "Retry" },
  };
}
