import type { ConfigContext, ExpoConfig } from "expo/config";
import { withAndroidManifest } from "expo/config-plugins";

export default ({ config }: ConfigContext): ExpoConfig => {
  const flavor = process.env.HELM_BUILD_FLAVOR ?? "play";
  if (flavor !== "play" && flavor !== "sideload") throw new Error("HELM_BUILD_FLAVOR must be play or sideload");

  return withAndroidManifest({
    ...config,
    name: "Helm",
    slug: "helm-mobile",
    version: "0.1.0",
    scheme: "helm",
    userInterfaceStyle: "dark",
    orientation: "portrait",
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
    },
    web: { bundler: "metro", output: "single" },
    extra: { helmBuildFlavor: flavor },
  }, (mod) => {
    const application = mod.modResults.manifest.application?.[0];
    if (application) application.$["android:usesCleartextTraffic"] = "true";
    return mod;
  });
};
