const { AndroidConfig, withAndroidManifest, withGradleProperties } = require("expo/config-plugins");

const permission = (name) => `android.permission.${name}`;
const smsPermissions = ["READ_SMS", "RECEIVE_SMS", "SEND_SMS"].map(permission);
// Helm Voice (keyboard, floating bubble, Quick Settings tile). expo-audio may also declare RECORD_AUDIO.
const voicePermissions = ["RECORD_AUDIO", "SYSTEM_ALERT_WINDOW", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MICROPHONE", "POST_NOTIFICATIONS"]
  .map(permission);
const service = "dev.helm.androidcontrol.HelmAccessibilityService";
const receiver = "dev.helm.androidcontrol.HelmSmsReceiver";
const action = (name) => ({ action: [{ $: { "android:name": name } }] });

// Mirrors packages/android-control/android/src/main/AndroidManifest.xml (identical attributes, so Gradle's merger
// folds them together) so the services are visible in Expo's introspected manifest.
const voiceServices = [
  {
    $: {
      "android:name": "dev.helm.androidcontrol.HelmVoiceImeService",
      "android:label": "Helm Voice",
      "android:exported": "true",
      "android:permission": "android.permission.BIND_INPUT_METHOD",
    },
    "intent-filter": [action("android.view.InputMethod")],
    "meta-data": [{ $: { "android:name": "android.view.im", "android:resource": "@xml/helm_voice_ime" } }],
  },
  {
    $: {
      "android:name": "dev.helm.androidcontrol.HelmVoiceOverlayService",
      "android:exported": "false",
      "android:foregroundServiceType": "microphone",
      // The merger ORs flag attributes ("microphone|microphone"); keep the app's single value instead.
      "tools:replace": "android:foregroundServiceType",
    },
  },
  {
    $: {
      "android:name": "dev.helm.androidcontrol.HelmVoiceTileService",
      "android:label": "Helm Voice",
      "android:icon": "@drawable/helm_voice_mic",
      "android:exported": "true",
      "android:permission": "android.permission.BIND_QUICK_SETTINGS_TILE",
    },
    "intent-filter": [action("android.service.quicksettings.action.QS_TILE")],
  },
];
const managedServices = new Set([service, ...voiceServices.map((entry) => entry.$["android:name"])]);

/** Keep the first `uses-permission` per android:name (other plugins such as expo-audio add overlapping ones). */
function dedupePermissions(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    const name = entry.$?.["android:name"];
    if (!name) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** @type {import("expo/config-plugins").ConfigPlugin<{ flavor?: "sideload" } | undefined>} */
module.exports = (config, options) => {
  const flavor = options?.flavor ?? process.env.HELM_BUILD_FLAVOR ?? "sideload";
  if (flavor !== "sideload") throw new Error("HELM_BUILD_FLAVOR must be sideload");

  config = withGradleProperties(config, (mod) => {
    mod.modResults = mod.modResults.filter((entry) => entry.type !== "property" || entry.key !== "helm.buildFlavor");
    mod.modResults.push({ type: "property", key: "helm.buildFlavor", value: flavor });
    return mod;
  });

  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    const app = manifest.application?.[0];
    if (!app) return mod;
    AndroidConfig.Manifest.ensureToolsAvailable(mod.modResults);
    const permissions = (manifest["uses-permission"] ?? []).filter((entry) => !smsPermissions.includes(entry.$["android:name"]));
    const services = (app.service ?? []).filter((entry) => !managedServices.has(entry.$["android:name"]));
    const receivers = (app.receiver ?? []).filter((entry) => entry.$["android:name"] !== receiver);

    permissions.push(...voicePermissions.map((name) => ({ $: { "android:name": name } })));
    services.push(...voiceServices.map((entry) => structuredClone(entry)));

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

    manifest["uses-permission"] = dedupePermissions(permissions);
    app.service = services;
    app.receiver = receivers;
    return mod;
  });
};
