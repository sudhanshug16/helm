import { expect, test } from "bun:test";
import { DEFAULT_RELEASE_VERSION, resolveReleaseVersion } from "../../release-version";

test("falls back to the default version when HELM_RELEASE_VERSION is unset", () => {
  expect(resolveReleaseVersion(undefined)).toEqual({ version: DEFAULT_RELEASE_VERSION, versionCode: 10_000 });
  expect(resolveReleaseVersion("  ")).toEqual({ version: DEFAULT_RELEASE_VERSION, versionCode: 10_000 });
});

test("derives a monotonic Android versionCode from the release version", () => {
  expect(resolveReleaseVersion("0.1.1")).toEqual({ version: "0.1.1", versionCode: 10_001 });
  expect(resolveReleaseVersion("0.1.100")).toEqual({ version: "0.1.100", versionCode: 10_100 });
  expect(resolveReleaseVersion("v0.2.0")).toEqual({ version: "0.2.0", versionCode: 20_000 });
  expect(resolveReleaseVersion("1.2.3-beta.1")).toEqual({ version: "1.2.3-beta.1", versionCode: 10_020_003 });
  expect(resolveReleaseVersion("0.0.0").versionCode).toBe(1);

  const order = ["0.1.0", "0.1.1", "0.1.99", "0.1.100", "0.1.9999", "0.2.0", "0.999.9999", "1.0.0", "1.0.1", "2.0.0"];
  const codes = order.map((version) => resolveReleaseVersion(version).versionCode);
  expect(codes).toEqual([...codes].sort((a, b) => a - b));
  expect(new Set(codes).size).toBe(codes.length);
  // Strictly higher than legacy v0.1.99 (versionCode 199) so sideload upgrades succeed.
  expect(resolveReleaseVersion("0.1.100").versionCode).toBeGreaterThan(199);
});

test("rejects versions that cannot map to a versionCode", () => {
  expect(() => resolveReleaseVersion("latest")).toThrow(/not a valid version/);
  expect(() => resolveReleaseVersion("201.0.0")).toThrow(/must fit monotonic/);
  expect(() => resolveReleaseVersion("0.1000.0")).toThrow(/must fit monotonic/);
  expect(() => resolveReleaseVersion("0.1.10000")).toThrow(/must fit monotonic/);
});
