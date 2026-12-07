import { describe, expect, test } from "bun:test";
import { compareSemver, isNewerVersion, isStableVersion } from "./semver";

describe("update semantic versions", () => {
  test("allows v tags and ignores build metadata", () => {
    expect(compareSemver("v1.0.0+first", "1.0.0+second")).toBe(0);
    expect(isNewerVersion("1.10.0", "1.9.99")).toBe(true);
    expect(isNewerVersion("0.9.0", "1.0.0")).toBe(false);
    expect(compareSemver("999999999999999999999.0.0", "999999999999999999998.0.0")).toBe(1);
  });

  test("orders prerelease identifiers per SemVer", () => {
    const ordered = ["alpha", "alpha.1", "alpha.beta", "beta", "beta.2", "beta.11", "rc.1"].map((pre) => `1.0.0-${pre}`);
    ordered.push("1.0.0");
    for (let i = 1; i < ordered.length; i++) {
      expect(compareSemver(ordered[i - 1]!, ordered[i]!)).toBe(-1);
      expect(isNewerVersion(ordered[i], ordered[i - 1])).toBe(true);
    }
    expect(isStableVersion("v1.0.0+build")).toBe(true);
    expect(isStableVersion("1.0.0-rc.1")).toBe(false);
  });

  test("rejects non-SemVer and missing versions", () => {
    expect(() => compareSemver("latest", "1.0.0")).toThrow("Invalid semantic version");
    expect(() => compareSemver("1.0.0-beta.01", "1.0.0")).toThrow();
    expect(isNewerVersion("1.0.0", undefined)).toBe(false);
    expect(isNewerVersion("1.0.0", "local-dev")).toBe(false);
  });
});
