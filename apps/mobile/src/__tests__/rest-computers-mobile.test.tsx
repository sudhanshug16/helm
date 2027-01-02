import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodePhonePairUri, parsePhonePairInput, toPlainError } from "@helm/protocol";

const appDir = join(import.meta.dir, "..", "..", "app");
const offlineBannerFile = join(import.meta.dir, "..", "components", "kit", "OfflineBanner.tsx");

describe("Mobile pairing and offline UX (Findings 5, 6, 9, 28)", () => {
  test("no mobile screen tells the user to run `helm d --print-token` or says `Pair your pod` / `Not connected to a Helm pod`", () => {
    const files = [
      offlineBannerFile,
      join(appDir, "settings.tsx"),
      join(appDir, "(tabs)", "chat.tsx"),
      join(appDir, "(tabs)", "board.tsx"),
      join(appDir, "(tabs)", "apps.tsx"),
      join(appDir, "pods.tsx"),
      join(appDir, "join.tsx"),
      join(appDir, "memory.tsx"),
      join(appDir, "skills.tsx"),
      join(appDir, "files.tsx"),
      join(appDir, "company.tsx"),
    ];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      expect({ file, hasCli: src.includes("--print-token") }).toEqual({ file, hasCli: false });
      expect({ file, hasPairPod: /Pair (?:your|a) pod/i.test(src) }).toEqual({ file, hasPairPod: false });
      expect({ file, hasNotConnPod: src.includes("Not connected to a Helm pod") }).toEqual({ file, hasNotConnPod: false });
      expect({ file, hasPodOffline: src.includes('title="Pod offline"') }).toEqual({ file, hasPodOffline: false });
    }
  });

  test("pair route exists and phone pairing parses QR `helm://pair?code=` URIs cleanly", () => {
    const pairSrc = readFileSync(join(appDir, "pair.tsx"), "utf8");
    expect(pairSrc).toContain("JoinScreen");

    const uri = encodePhonePairUri({ url: "http://100.64.0.10:4242", ticket: "pt_phone_ticket_123456", podName: "Work Mac" });
    expect(parsePhonePairInput(uri)).toEqual({
      url: "http://100.64.0.10:4242",
      ticket: "pt_phone_ticket_123456",
      podName: "Work Mac",
    });
  });

  test("every offline phone screen offers Try again and Saved chats / Switch computer", () => {
    const chatSrc = readFileSync(join(appDir, "(tabs)", "chat.tsx"), "utf8");
    expect(chatSrc).toContain("Offline ·");
    expect(chatSrc).toContain("Try again");
    expect(chatSrc).toContain("No saved chats on this phone");
    expect(chatSrc).toContain('router.push("/pods")');

    const podsSrc = readFileSync(join(appDir, "pods.tsx"), "utf8");
    expect(podsSrc).toContain("<ErrorLine");
    expect(podsSrc).toContain("Saved chats");

    for (const rel of [
      "(tabs)/board.tsx",
      "(tabs)/apps.tsx",
      "memory.tsx",
      "skills.tsx",
      "files.tsx",
      "company.tsx",
    ]) {
      const src = readFileSync(join(appDir, rel), "utf8");
      const hasOffline = src.includes("<OfflineBanner") || src.includes("<ErrorLine") || src.includes("Offline");
      const offersSaved = src.includes("showSavedChats") || src.includes("Saved chats") || src.includes("/chat");
      expect({ rel, hasOffline }).toEqual({ rel, hasOffline: true });
      expect({ rel, offersSaved }).toEqual({ rel, offersSaved: true });
    }
  });

  test("mobile company and computers screens use shared plain-error wording when company server is down", () => {
    for (const rel of ["company.tsx", "pods.tsx"]) {
      const src = readFileSync(join(appDir, rel), "utf8");
      const usesPlain = src.includes("toPlainError") || (src.includes("<ErrorLine") && src.includes("isHub"));
      expect({ rel, usesPlain }).toEqual({ rel, usesPlain: true });
    }
    const localTs = new Date(2027, 0, 2, 12, 4, 0).toISOString();
    const res = toPlainError('hub GET /api/me failed (503): {"error":"Service temporarily unavailable"}', {
      isHub: true,
      lastContactAt: localTs,
    });
    expect(res.message).toBe("Your company's server isn't answering. Your own work goes on. Last contact 12:04.");
  });
});
