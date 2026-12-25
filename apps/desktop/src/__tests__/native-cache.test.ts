import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeCachePath } from "../../scripts/prepare-sidecar";

const dir = mkdtempSync(join(tmpdir(), "helm-native-cache-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("macOS helper build cache", () => {
  const source = join(dir, "helper.swift");
  const plan = (outfile = "/a/helper", flags = ["-O"]) => ({ source, outfile, command: ["swiftc", ...flags, "-o", outfile, source] });

  test("is off unless a cache directory is configured", () => {
    writeFileSync(source, "one");
    expect(nativeCachePath(plan(), "swift 6", undefined)).toBeUndefined();
  });

  test("source, flags and compiler version each change the key; the checkout path does not", () => {
    writeFileSync(source, "one");
    const base = nativeCachePath(plan(), "swift 6", dir);
    expect(nativeCachePath(plan("/b/helper"), "swift 6", dir)).toBe(base);
    expect(nativeCachePath(plan("/a/helper", ["-Onone"]), "swift 6", dir)).not.toBe(base);
    expect(nativeCachePath(plan(), "swift 7", dir)).not.toBe(base);
    writeFileSync(source, "two");
    expect(nativeCachePath(plan(), "swift 6", dir)).not.toBe(base);
  });
});
