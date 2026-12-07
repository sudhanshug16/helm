const { withAndroidManifest, withGradleProperties } = require("expo/config-plugins");

const smsPermissions = ["READ_SMS", "RECEIVE_SMS", "SEND_SMS"].map((name) => `android.permission.${name}`);
const service = "dev.helm.androidcontrol.HelmAccessibilityService";
const receiver = "dev.helm.androidcontrol.HelmSmsReceiver";
const action = (name) => ({ action: [{ $: { "android:name": name } }] });

/** @type {import("expo/config-plugins").ConfigPlugin<{ flavor?: "play" | "sideload" } | undefined>} */
module.exports = (config, options) => {
  const flavor = options?.flavor ?? process.env.HELM_BUILD_FLAVOR ?? "play";
  if (flavor !== "play" && flavor !== "sideload") throw new Error("HELM_BUILD_FLAVOR must be play or sideload");

  config = withGradleProperties(config, (mod) => {
    mod.modResults = mod.modResults.filter((entry) => entry.type !== "property" || entry.key !== "helm.buildFlavor");
    mod.modResults.push({ type: "property", key: "helm.buildFlavor", value: flavor });
    return mod;
  });

  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    const app = manifest.application?.[0];
    if (!app) return mod;
    const permissions = (manifest["uses-permission"] ?? []).filter((entry) => !smsPermissions.includes(entry.$["android:name"]));
    const services = (app.service ?? []).filter((entry) => entry.$["android:name"] !== service);
    const receivers = (app.receiver ?? []).filter((entry) => entry.$["android:name"] !== receiver);

    if (flavor === "sideload") {
      permissions.push(...smsPermissions.map((name) => ({ $: { "android:name": name } })));
      services.push({
        $: {
          "android:name": service,
          "android:label": "Helm Accessibility",
          "android:exported": "true",
          "android:permission": "android.permission.BIND_ACCESSIBILITY_SERVICE",
        },
        "intent-filter": [action("android.accessibilityservice.AccessibilityService")],
        "meta-data": [{ $: {
          "android:name": "android.accessibilityservice",
          "android:resource": "@xml/helm_accessibility_service",
        } }],
      });
      receivers.push({
        $: {
          "android:name": receiver,
          "android:exported": "true",
          "android:permission": "android.permission.BROADCAST_SMS",
        },
        "intent-filter": [action("android.provider.Telephony.SMS_RECEIVED")],
      });
    }

    manifest["uses-permission"] = permissions;
    app.service = services;
    app.receiver = receivers;
    return mod;
  });
};
