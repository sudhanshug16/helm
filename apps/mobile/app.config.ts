import type { ConfigContext, ExpoConfig } from "expo/config";
import { withAndroidManifest } from "expo/config-plugins";

const DEFAULT_RELEASE_VERSION = "0.1.0";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

// Kept inline so @expo/config's single-file Node CJS loader works on Node 20+ without sibling .ts require().
// Android only installs an APK over the previous one when versionCode grew, so it is major * 10_000_000 + minor * 10_000 + patch.
function resolveReleaseVersion(raw: string | undefined): { version: string; versionCode: number } {
  const version = raw?.trim() ? raw.trim().replace(/^v/, "") : DEFAULT_RELEASE_VERSION;
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`HELM_RELEASE_VERSION '${raw}' is not a valid version (expected X.Y.Z[-pre])`);
  const [major, minor, patch] = match.slice(1, 4).map(Number) as [number, number, number];
  if (major > 200 || minor > 999 || patch > 9999) {
    throw new Error(`HELM_RELEASE_VERSION '${version}': major (<=200), minor (<1000), and patch (<10000) must fit monotonic Android versionCode`);
  }
  return { version, versionCode: Math.max(1, major * 10_000_000 + minor * 10_000 + patch) };
}

const iconBackground = "#0B0D10";

export default ({ config }: ConfigContext): ExpoConfig => {
  const flavor = process.env.HELM_BUILD_FLAVOR ?? "sideload";
  if (flavor !== "sideload") throw new Error("HELM_BUILD_FLAVOR must be sideload");
  const { version, versionCode } = resolveReleaseVersion(process.env.HELM_RELEASE_VERSION);

  return withAndroidManifest({
    ...config,
    name: "Helm",
    slug: "helm-mobile",
    version,
    scheme: "helm",
    userInterfaceStyle: "automatic",
    orientation: "portrait",
    icon: "./assets/icon.png",
    splash: {
      image: "./assets/splash-icon.png",
      resizeMode: "contain",
      backgroundColor: iconBackground,
    },
    plugins: [
      "expo-router",
      ["expo-audio", { microphonePermission: "Let Helm record short voice messages.", recordAudioAndroid: true }],
      ["@helm/android-control", { flavor }],
    ],
    ios: {
      bundleIdentifier: "dev.helm.mobile",
      infoPlist: {
        NSLocalNetworkUsageDescription: "Connect to your Helm pod on your local network.",
        NSAppTransportSecurity: { NSAllowsArbitraryLoads: true },
      },
    },
    android: {
      package: "dev.helm.mobile",
      allowBackup: false,
      versionCode,
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: iconBackground,
      },
    },
    web: { bundler: "metro", output: "single", favicon: "./assets/favicon.png" },
    extra: { helmBuildFlavor: flavor },
  }, (mod) => {
    const application = mod.modResults.manifest.application?.[0];
    if (application) application.$["android:usesCleartextTraffic"] = "true";
    return mod;
  });
};
