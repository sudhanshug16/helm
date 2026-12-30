/**
 * Verifies the generated Android config without writing `android/`:
 * evaluates the Expo config (including the @helm/android-control plugin) in introspection mode and
 * asserts the resulting AndroidManifest.
 *
 *   bun scripts/check-android-config.ts
 */
import { join } from "node:path";

type Named = { $: Record<string, string> };
type Service = Named & { "intent-filter"?: { action?: Named[] }[]; "meta-data"?: Named[] };
type Introspected = {
  version?: string;
  android?: { package?: string; versionCode?: number };
  _internal: {
    modResults: {
      android: {
        manifest: { manifest: { "uses-permission"?: Named[]; application?: (Named & { service?: Service[]; receiver?: Named[] })[] } };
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

function introspect(releaseVersion?: string): { code: number; stdout: string; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, CI: "1", EXPO_NO_TELEMETRY: "1" };
  if (releaseVersion === undefined) delete env.HELM_RELEASE_VERSION;
  else env.HELM_RELEASE_VERSION = releaseVersion;
  const result = Bun.spawnSync([process.execPath, expoCli, "config", "--type", "introspect", "--json"], { cwd: root, env });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) failures.push(message);
};

const baseRun = introspect();
if (baseRun.code !== 0) throw new Error(`expo config failed (exit ${baseRun.code}):\n${baseRun.stderr}`);
const config = JSON.parse(baseRun.stdout) as Introspected;
const android = config._internal.modResults.android;
const manifest = android.manifest.manifest;
const app = manifest.application?.[0];
const names = (entries: Named[] | undefined) => (entries ?? []).map((entry) => entry.$["android:name"]);
const permissions = names(manifest["uses-permission"]);
const services = names(app?.service);
const receivers = names(app?.receiver);

check(config.android?.package === "dev.helm.mobile", `android.package is ${config.android?.package}`);
check(app?.$["android:usesCleartextTraffic"] === "true", "usesCleartextTraffic is not enabled");
for (const permission of sms) check(permissions.includes(permission), `${permission} missing`);
check(new Set(permissions).size === permissions.length, "duplicate uses-permission entries");
check(services.includes(accessibility), `${accessibility} missing`);
check(receivers.includes(smsReceiver), `${smsReceiver} missing`);

// Helm Voice: keyboard (IME), floating bubble (microphone foreground service) and Quick Settings tile.
for (const permission of voicePermissions) check(permissions.includes(permission), `${permission} missing`);
check(new Set(services).size === services.length, "duplicate service entries");
const findService = (name: string) => app?.service?.find((entry) => entry.$["android:name"] === name);
const actions = (entry: Service | undefined) => (entry?.["intent-filter"] ?? []).flatMap((filter) => names(filter.action));
const ime = findService(voiceIme);
check(ime?.$["android:permission"] === "android.permission.BIND_INPUT_METHOD", `${voiceIme} missing or not guarded by BIND_INPUT_METHOD`);
check(actions(ime).includes("android.view.InputMethod"), `${voiceIme} lacks the android.view.InputMethod intent-filter`);
check(ime?.["meta-data"]?.some((entry) => entry.$["android:name"] === "android.view.im" && entry.$["android:resource"] === "@xml/helm_voice_ime") === true,
  `${voiceIme} lacks android.view.im metadata`);
const overlay = findService(voiceOverlay);
check(overlay?.$["android:foregroundServiceType"] === "microphone", `${voiceOverlay} missing or not a microphone foreground service`);
check(overlay?.$["android:exported"] === "false", `${voiceOverlay} must not be exported`);
const tile = findService(voiceTile);
check(tile?.$["android:permission"] === "android.permission.BIND_QUICK_SETTINGS_TILE", `${voiceTile} missing or not guarded by BIND_QUICK_SETTINGS_TILE`);
check(actions(tile).includes("android.service.quicksettings.action.QS_TILE"), `${voiceTile} lacks the QS_TILE intent-filter`);
console.log(`${permissions.length} permissions, services=[${services.join(", ")}], receivers=[${receivers.join(", ")}]`);

// HELM_RELEASE_VERSION drives `version` and a monotonic Android versionCode (default 0.1.0 → 10000).
for (const [releaseVersion, expectedVersion, expectedCode] of [
  [undefined, "0.1.0", 10_000],
  ["0.1.100", "0.1.100", 10_100],
  ["v1.2.3", "1.2.3", 10_020_003],
  ["1.2.3-beta.1", "1.2.3-beta.1", 10_020_003],
] as const) {
  const run = introspect(releaseVersion);
  if (run.code !== 0) throw new Error(`expo config failed for HELM_RELEASE_VERSION=${releaseVersion} (exit ${run.code}):\n${run.stderr}`);
  const config = JSON.parse(run.stdout) as Introspected;
  check(config.version === expectedVersion, `HELM_RELEASE_VERSION=${releaseVersion}: version is ${config.version}, expected ${expectedVersion}`);
  check(config.android?.versionCode === expectedCode, `HELM_RELEASE_VERSION=${releaseVersion}: versionCode is ${config.android?.versionCode}, expected ${expectedCode}`);
  console.log(`HELM_RELEASE_VERSION=${releaseVersion ?? "(unset)"}: version ${config.version}, versionCode ${config.android?.versionCode}`);
}
for (const invalid of ["not-a-version", "201.0.0", "0.1000.0", "0.1.10000"]) {
  check(introspect(invalid).code !== 0, `HELM_RELEASE_VERSION=${invalid} must be rejected`);
}

if (failures.length) {
  console.error(`Android config check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("Android config OK (SMS, accessibility and voice permissions/services, release version/versionCode, invalid version rejected)");
