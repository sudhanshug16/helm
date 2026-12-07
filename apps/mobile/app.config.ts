import type { ConfigContext, ExpoConfig } from "expo/config";
import { withAndroidManifest } from "expo/config-plugins";
import { resolveReleaseVersion } from "./release-version.ts";

const iconBackground = "#0B0D10";

export default ({ config }: ConfigContext): ExpoConfig => {
  const flavor = process.env.HELM_BUILD_FLAVOR ?? "play";
  if (flavor !== "play" && flavor !== "sideload") throw new Error("HELM_BUILD_FLAVOR must be play or sideload");
  const { version, versionCode } = resolveReleaseVersion(process.env.HELM_RELEASE_VERSION);

  return withAndroidManifest({
    ...config,
    name: "Helm",
    slug: "helm-mobile",
    version,
    scheme: "helm",
    userInterfaceStyle: "dark",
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
