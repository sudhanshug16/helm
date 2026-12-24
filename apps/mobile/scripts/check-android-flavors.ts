/**
 * Verifies the Android config generated for each HELM_BUILD_FLAVOR without writing `android/`:
 * evaluates the Expo config (including the @helm/android-control plugin) in introspection mode and
 * asserts the resulting AndroidManifest and gradle.properties.
 *
 *   bun scripts/check-android-flavors.ts
 */
import { join } from "node:path";

type Named = { $: Record<string, string> };
type Service = Named & { "intent-filter"?: { action?: Named[] }[]; "meta-data"?: Named[] };
type Introspected = {
  version?: string;
  extra?: { helmBuildFlavor?: string };
  android?: { package?: string; versionCode?: number };
  _internal: {
    modResults: {
      android: {
        manifest: { manifest: { "uses-permission"?: Named[]; application?: (Named & { service?: Service[]; receiver?: Named[] })[] } };
        gradleProperties: { type: string; key?: string; value?: string }[];
      };
    };
  };
};

const root = join(import.meta.dir, "..");
const expoCli = Bun.resolveSync("expo/bin/cli", root);
const sms = ["android.permission.READ_SMS", "android.permission.RECEIVE_SMS", "android.permission.SEND_SMS"];
const accessibility = "dev.helm.androidcontrol.HelmAccessibilityService";
const smsReceiver = "dev.helm.androidcontrol.HelmSmsReceiver";
const voicePermissions = ["RECORD_AUDIO", "SYSTEM_ALERT_WINDOW", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MICROPHONE", "POST_NOTIFICATIONS"]
  .map((name) => `android.permission.${name}`);
const voiceIme = "dev.helm.androidcontrol.HelmVoiceImeService";
const voiceOverlay = "dev.helm.androidcontrol.HelmVoiceOverlayService";
const voiceTile = "dev.helm.androidcontrol.HelmVoiceTileService";

function introspect(flavor: string, releaseVersion?: string): { code: number; stdout: string; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, CI: "1", EXPO_NO_TELEMETRY: "1", HELM_BUILD_FLAVOR: flavor };
  if (releaseVersion === undefined) delete env.HELM_RELEASE_VERSION;
  else env.HELM_RELEASE_VERSION = releaseVersion;
  const result = Bun.spawnSync([process.execPath, expoCli, "config", "--type", "introspect", "--json"], { cwd: root, env });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) failures.push(message);
};

for (const flavor of ["sideload"] as const) {
  const run = introspect(flavor);
  if (run.code !== 0) throw new Error(`expo config failed for ${flavor} (exit ${run.code}):\n${run.stderr}`);
  const config = JSON.parse(run.stdout) as Introspected;
  const android = config._internal.modResults.android;
  const manifest = android.manifest.manifest;
  const app = manifest.application?.[0];
  const names = (entries: Named[] | undefined) => (entries ?? []).map((entry) => entry.$["android:name"]);
  const permissions = names(manifest["uses-permission"]);
  const services = names(app?.service);
  const receivers = names(app?.receiver);
  const gradleFlavor = android.gradleProperties.filter((entry) => entry.type === "property" && entry.key === "helm.buildFlavor");
  const sideload = flavor === "sideload";

  check(config.android?.package === "dev.helm.mobile", `${flavor}: android.package is ${config.android?.package}`);
  check(config.extra?.helmBuildFlavor === flavor, `${flavor}: extra.helmBuildFlavor is ${config.extra?.helmBuildFlavor}`);
  check(app?.$["android:usesCleartextTraffic"] === "true", `${flavor}: usesCleartextTraffic is not enabled`);
  check(gradleFlavor.length === 1 && gradleFlavor[0]?.value === flavor, `${flavor}: gradle.properties helm.buildFlavor is ${JSON.stringify(gradleFlavor)}`);
  for (const permission of sms) check(permissions.includes(permission) === sideload, `${flavor}: ${permission} ${sideload ? "missing" : "must not be declared"}`);
  check(new Set(permissions).size === permissions.length, `${flavor}: duplicate uses-permission entries`);
  check(services.includes(accessibility) === sideload, `${flavor}: ${accessibility} ${sideload ? "missing" : "must not be declared"}`);
  check(receivers.includes(smsReceiver) === sideload, `${flavor}: ${smsReceiver} ${sideload ? "missing" : "must not be declared"}`);

  // Helm Voice: keyboard (IME), floating bubble (microphone foreground service) and Quick Settings tile.
  for (const permission of voicePermissions) check(permissions.includes(permission), `${flavor}: ${permission} missing`);
  check(new Set(services).size === services.length, `${flavor}: duplicate service entries`);
  const findService = (name: string) => app?.service?.find((entry) => entry.$["android:name"] === name);
  const actions = (entry: Service | undefined) => (entry?.["intent-filter"] ?? []).flatMap((filter) => names(filter.action));
  const ime = findService(voiceIme);
  check(ime?.$["android:permission"] === "android.permission.BIND_INPUT_METHOD", `${flavor}: ${voiceIme} missing or not guarded by BIND_INPUT_METHOD`);
  check(actions(ime).includes("android.view.InputMethod"), `${flavor}: ${voiceIme} lacks the android.view.InputMethod intent-filter`);
  check(ime?.["meta-data"]?.some((entry) => entry.$["android:name"] === "android.view.im" && entry.$["android:resource"] === "@xml/helm_voice_ime") === true,
    `${flavor}: ${voiceIme} lacks android.view.im metadata`);
  const overlay = findService(voiceOverlay);
  check(overlay?.$["android:foregroundServiceType"] === "microphone", `${flavor}: ${voiceOverlay} missing or not a microphone foreground service`);
  check(overlay?.$["android:exported"] === "false", `${flavor}: ${voiceOverlay} must not be exported`);
  const tile = findService(voiceTile);
  check(tile?.$["android:permission"] === "android.permission.BIND_QUICK_SETTINGS_TILE", `${flavor}: ${voiceTile} missing or not guarded by BIND_QUICK_SETTINGS_TILE`);
  check(actions(tile).includes("android.service.quicksettings.action.QS_TILE"), `${flavor}: ${voiceTile} lacks the QS_TILE intent-filter`);
  console.log(`${flavor}: ${permissions.length} permissions, services=[${services.join(", ")}], receivers=[${receivers.join(", ")}]`);
}

// HELM_RELEASE_VERSION drives `version` and a monotonic Android versionCode (default 0.1.0 → 10000).
for (const [releaseVersion, expectedVersion, expectedCode] of [
  [undefined, "0.1.0", 10_000],
  ["0.1.100", "0.1.100", 10_100],
  ["v1.2.3", "1.2.3", 10_020_003],
] as const) {
  const run = introspect("sideload", releaseVersion);
  if (run.code !== 0) throw new Error(`expo config failed for HELM_RELEASE_VERSION=${releaseVersion} (exit ${run.code}):\n${run.stderr}`);
  const config = JSON.parse(run.stdout) as Introspected;
  check(config.version === expectedVersion, `HELM_RELEASE_VERSION=${releaseVersion}: version is ${config.version}, expected ${expectedVersion}`);
  check(config.android?.versionCode === expectedCode, `HELM_RELEASE_VERSION=${releaseVersion}: versionCode is ${config.android?.versionCode}, expected ${expectedCode}`);
  console.log(`HELM_RELEASE_VERSION=${releaseVersion ?? "(unset)"}: version ${config.version}, versionCode ${config.android?.versionCode}`);
}
check(introspect("sideload", "not-a-version").code !== 0, "an invalid HELM_RELEASE_VERSION must be rejected");

// app.config.ts throws on unknown flavors; the Expo CLI exits non-zero (it does not echo the message).
check(introspect("bogus").code !== 0, "an invalid HELM_BUILD_FLAVOR must be rejected");

if (failures.length) {
  console.error(`Android flavor check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("Android sideload config OK (sideload + voice permissions/services, release version/versionCode, invalid flavor/version rejected)");
