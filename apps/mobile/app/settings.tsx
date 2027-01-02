import { useEffect, useState } from "react";
import { AppState, Platform, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter, type Href } from "expo-router";
import type { PermissionKind } from "@helm/android-control";
import { parsePhonePairInput } from "@helm/protocol";
import {
  Button,
  ErrorLine,
  Field,
  Icon,
  Menu,
  OfflineBanner,
  Row,
  ScreenHeader,
  Section,
  Sheet,
  StatusDot,
  Text,
  type MenuItem,
  type StatusTone,
} from "../src/components/kit";
import type { BridgePreferences } from "../src/lib/android-bridge";
import { unsentDeleteWarning } from "../src/lib/company-data";
import { outbox, useHelm } from "../src/lib/helm";
import { podSettings } from "../src/lib/pod-address";
import { usePreventScreenCapture } from "../src/lib/screen-security";
import { space, useTheme, useThemeColors, type ThemeMode } from "../src/lib/theme";

type ToggleKey = keyof Pick<BridgePreferences, "notifications" | "sms" | "accessibility">;

const THEME_LABELS: Record<ThemeMode, string> = {
  system: "Like the phone",
  dark: "Dark",
  light: "Light",
};

export default function SettingsScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { android, bridge, connection, pod, pods } = useHelm();

  const [lookMenuOpen, setLookMenuOpen] = useState(false);
  const [connectSheetOpen, setConnectSheetOpen] = useState(false);
  const [disconnectWarningCount, setDisconnectWarningCount] = useState<number>();
  const [allowlistSheetOpen, setAllowlistSheetOpen] = useState(false);
  usePreventScreenCapture(connectSheetOpen);
  const [address, setAddress] = useState(connection.url);
  const [token, setToken] = useState("");
  const [pairLink, setPairLink] = useState("");
  const [packages, setPackages] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();

  const capabilities = android.capabilities;
  const preferences = android.preferences;
  const connected = connection.state === "online";
  const native = Boolean(capabilities?.isSupported);

  useEffect(() => setAddress(connection.url), [connection.url]);
  useEffect(() => setPackages(preferences.allowedPackages.join(", ")), [preferences.allowedPackages]);

  async function run(task: () => Promise<unknown>, okNotice?: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await task();
      if (okNotice) setNotice(okNotice);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function saveManualConnection() {
    const saved = pod.getSettings();
    const secret = token.trim();
    const next = podSettings(address, secret || saved?.token || "");
    if (!secret && saved?.url !== next.url) throw new Error("Enter the access token for this computer");
    if (saved?.url !== next.url || saved?.token !== next.token) {
      await bridge.pauseForwarding();
      try {
        await pod.addPod(next.url, next.token);
      } finally {
        await bridge.syncForwarding();
        bridge.setForeground(AppState.currentState === "active");
      }
    }
    setAddress(next.url);
    setToken("");
    setConnectSheetOpen(false);
    await pod.refreshHealth();
  }

  function connectWithLink() {
    const raw = pairLink.trim();
    if (!raw) return;
    const direct = parsePhonePairInput(raw);
    setPairLink("");
    setConnectSheetOpen(false);
    if (direct) {
      router.push({ pathname: "/join", params: { code: raw } } as Href);
      return;
    }
    router.push({ pathname: "/join", params: { link: raw } } as Href);
  }

  async function forgetConnection() {
    await bridge.pauseForwarding();
    await pod.forget();
    setToken("");
    setDisconnectWarningCount(undefined);
    setConnectSheetOpen(false);
  }

  function requestDisconnect() {
    const meshKey = pod.meshKey(connection.url);
    const hasOtherInMesh = pods.some((entry) => entry.url !== connection.url && pod.meshKey(entry.url) === meshKey);
    const unsent = hasOtherInMesh ? 0 : outbox.getEntriesForMesh(meshKey).length;
    if (unsent > 0) {
      setDisconnectWarningCount(unsent);
      return;
    }
    void run(forgetConnection, "Disconnected");
  }

  const statusText = connected
    ? "Online"
    : connection.url
      ? connection.state === "checking"
        ? "Connecting"
        : "Offline"
      : "Not connected";
  const statusTone: StatusTone = connected
    ? "ok"
    : connection.url
      ? connection.state === "checking"
        ? "warn"
        : "danger"
      : "neutral";

  const keyboardReady = Boolean(capabilities?.voiceImeEnabled);
  const bubbleRunning = Boolean(capabilities?.voiceOverlayRunning);
  const voiceValue = native
    ? bubbleRunning
      ? "Button on"
      : capabilities?.voiceImeSelected
        ? "Keyboard active"
        : keyboardReady
          ? "Ready"
          : "Set up"
    : "Voice";

  const activeComputerName =
    pods.find((item) => item.url === connection.url)?.name ||
    connection.url.replace(/^https?:\/\//, "");

  const lookValue = THEME_LABELS[theme.mode];

  const lookItems: MenuItem[] = (["system", "dark", "light"] as const).map((mode) => ({
    key: mode,
    label: THEME_LABELS[mode],
    icon: mode === "dark" ? "moon" : mode === "light" ? "sun" : "palette",
    selected: theme.mode === mode,
    onPress: () => theme.setMode(mode),
  }));

  const phoneFeatures: { key: ToggleKey; title: string; permission: PermissionKind; available: boolean; granted: boolean }[] = [
    {
      key: "notifications",
      title: "Share phone notifications",
      permission: "notification",
      available: true,
      granted: capabilities?.notificationListener ?? false,
    },
    {
      key: "sms",
      title: "Read my text messages",
      permission: "sms",
      available: capabilities?.smsAvailable ?? false,
      granted: Boolean(capabilities?.smsReceive && capabilities?.smsSend),
    },
    {
      key: "accessibility",
      title: "Control other apps",
      permission: "accessibility",
      available: true,
      granted: capabilities?.accessibilityService ?? false,
    },
  ];

  const phonePermissions: { title: string; permission: PermissionKind; granted: boolean }[] = [
    { title: "Microphone", permission: "microphone", granted: capabilities?.microphone ?? false },
    { title: "Draw over other apps", permission: "overlay", granted: capabilities?.overlayPermission ?? false },
    { title: "Voice keyboard", permission: "ime", granted: capabilities?.voiceImeEnabled ?? false },
  ];

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
      <ScreenHeader
        title="Settings"
        back
        right={
          <View style={styles.statusPill}>
            <StatusDot tone={statusTone} size={7} />
            <Text variant="caption" weight="medium" tone="muted" numberOfLines={1}>
              {statusText}
            </Text>
          </View>
        }
      />

      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: space.xxl + Math.max(insets.bottom, Platform.OS === "android" ? 56 : 0) },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {error ? (
          <View style={styles.gutter}>
            <ErrorLine error={error} onDismiss={() => setError(undefined)} />
          </View>
        ) : null}

        {!connected && connection.error ? (
          <View style={styles.gutter}>
            {connection.state === "offline" ? (
              <OfflineBanner whatWorks="Your saved chats stay readable." onRetry={() => void pod.refreshHealth()} />
            ) : (
              <ErrorLine error={connection.error} onRetry={() => void pod.refreshHealth()} />
            )}
          </View>
        ) : null}

        {notice ? (
          <View style={styles.gutter}>
            <Text variant="meta" tone="ok">{notice}</Text>
          </View>
        ) : null}

        {!connection.url ? (
          <Section title="Connect">
            <Row
              title="Scan QR or paste link"
              leading={<Icon name="qr" size={20} color={c.accent} />}
              chevron
              onPress={() => router.push("/join")}
            />
            <Row
              title="Connect by address"
              leading={<Icon name="link" size={20} color={c.muted} />}
              chevron
              onPress={() => setConnectSheetOpen(true)}
            />
          </Section>
        ) : null}

        <Section>
          <Row
            title="Look"
            value={lookValue}
            leading={<Icon name="palette" size={20} color={c.muted} />}
            chevron
            onPress={() => setLookMenuOpen(true)}
          />
          <Row
            title="Voice"
            value={voiceValue}
            leading={<Icon name="voice" size={20} color={c.muted} />}
            chevron
            onPress={() => router.push("/voice" as Href)}
          />
          <Row
            title="Computers"
            subtitle={connection.url && !connected ? statusText : undefined}
            value={connection.url ? activeComputerName : "Not connected"}
            leading={<Icon name="computer" size={20} color={c.muted} />}
            chevron
            onPress={() => router.push("/pods" as Href)}
          />
        </Section>

        <Section>
          <Row
            title="Files"
            leading={<Icon name="files" size={20} color={c.muted} />}
            chevron
            onPress={() => router.push("/files" as Href)}
          />
          <Row
            title="Memory"
            leading={<Icon name="memory" size={20} color={c.muted} />}
            chevron
            onPress={() => router.push("/memory" as Href)}
          />
          <Row
            title="Skills"
            leading={<Icon name="skills" size={20} color={c.muted} />}
            chevron
            onPress={() => router.push("/skills" as Href)}
          />
          <Row
            title="Company"
            leading={<Icon name="company" size={20} color={c.muted} />}
            chevron
            onPress={() => router.push("/company" as Href)}
          />
        </Section>

        {native ? (
          <Section title="This phone">
            <Row
              title="Floating voice button"
              value={bubbleRunning ? "On" : "Off"}
              leading={<Icon name="mic" size={20} color={c.muted} />}
              trailing={
                <Switch
                  accessibilityLabel="Floating voice button"
                  value={bubbleRunning}
                  disabled={busy}
                  thumbColor={bubbleRunning ? c.accent : c.muted}
                  trackColor={{ false: c.lineStrong, true: c.accentSoft }}
                  onValueChange={(next) =>
                    void run(async () => {
                      if (!next) {
                        const res = await bridge.stopVoiceOverlay();
                        if (!res.ok) throw new Error(res.error ?? "The voice button could not stop");
                        return;
                      }
                      if (!capabilities?.overlayPermission) {
                        await bridge.requestPermission("overlay");
                        return;
                      }
                      const res = await bridge.startVoiceOverlay();
                      if (!res.ok) throw new Error(res.error ?? "The voice button could not start");
                    })
                  }
                />
              }
            />

            {phoneFeatures.map((feature) => (
              <Row
                key={feature.key}
                title={feature.title}
                subtitle={!feature.available ? "Unavailable" : feature.granted ? "Allowed" : "Ask for permission"}
                leading={<Icon name="shield" size={20} color={c.muted} />}
                onPress={
                  feature.available && !feature.granted
                    ? () => void run(() => bridge.requestPermission(feature.permission))
                    : undefined
                }
                trailing={
                  <Switch
                    accessibilityLabel={feature.title}
                    value={feature.available && preferences[feature.key]}
                    disabled={busy || !feature.available}
                    thumbColor={preferences[feature.key] ? c.accent : c.muted}
                    trackColor={{ false: c.lineStrong, true: c.accentSoft }}
                    onValueChange={(enabled) =>
                      void run(() => bridge.savePreferences({ ...preferences, [feature.key]: enabled }))
                    }
                  />
                }
              />
            ))}

            {phonePermissions.map((item) => (
              <Row
                key={item.permission}
                title={item.title}
                value={item.granted ? "Allowed" : "Ask for permission"}
                leading={<StatusDot tone={item.granted ? "ok" : "warn"} size={7} />}
                chevron={!item.granted}
                onPress={item.granted ? undefined : () => void run(() => bridge.requestPermission(item.permission))}
              />
            ))}

            <Row
              title="Allowed apps"
              value={preferences.allowedPackages.length ? `${preferences.allowedPackages.length}` : "None"}
              leading={<Icon name="apps" size={20} color={c.muted} />}
              chevron
              onPress={() => setAllowlistSheetOpen(true)}
            />

            {android.error ? (
              <View style={styles.gutter}>
                <ErrorLine error={android.error} />
              </View>
            ) : null}
          </Section>
        ) : null}

        {native && android.preview.length > 0 ? (
          <Section title="Recent phone events">
            {android.preview.slice(0, 6).map((event) => (
              <Row
                key={event.id}
                title={event.source}
                subtitle={event.description}
                meta={new Date(event.at).toLocaleTimeString()}
              />
            ))}
          </Section>
        ) : null}

        {connection.url ? (
          <Section title="Connection">
            <Row
              title="Edit connection"
              value={pods.length > 1 ? `${pods.length} saved` : undefined}
              leading={<Icon name="link" size={20} color={c.muted} />}
              chevron
              onPress={() => setConnectSheetOpen(true)}
            />
          </Section>
        ) : null}

        {connected && connection.health ? (
          <View style={styles.versionFoot}>
            <Text variant="caption" tone="subtle">
              Helm v{connection.health.version}
            </Text>
          </View>
        ) : null}
      </ScrollView>

      <Menu
        open={lookMenuOpen}
        onClose={() => setLookMenuOpen(false)}
        title="Look"
        items={lookItems}
      />

      <Sheet
        open={connectSheetOpen}
        onClose={() => setConnectSheetOpen(false)}
        title={connection.url ? "Connection" : "Connect computer"}
        footer={
          <View style={styles.sheetActions}>
            {connection.url ? (
              <Button
                label="Disconnect"
                tone="danger"
                disabled={busy}
                onPress={requestDisconnect}
              />
            ) : null}
            <Button
              label={connection.url ? "Save" : "Connect"}
              tone="primary"
              loading={busy}
              disabled={!address.trim()}
              onPress={() => void run(saveManualConnection)}
            />
          </View>
        }
      >
        {!connection.url ? (
          <View style={styles.sheetGroup}>
            <Field
              label="Pairing link"
              placeholder="Paste link from Helm"
              value={pairLink}
              onChangeText={setPairLink}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />
            {pairLink.trim() ? (
              <Button label="Use pairing link" tone="accent" onPress={connectWithLink} />
            ) : null}
          </View>
        ) : null}
        <Field
          label="Computer address"
          placeholder="http://100.64.0.10:4242"
          value={address}
          onChangeText={setAddress}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Field
          label="Access token"
          placeholder={connection.url ? "Leave blank to keep saved token" : "Token from Helm"}
          value={token}
          onChangeText={setToken}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Sheet>

      <Sheet
        open={Boolean(disconnectWarningCount)}
        onClose={() => setDisconnectWarningCount(undefined)}
        title="Disconnect?"
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" disabled={busy} onPress={() => setDisconnectWarningCount(undefined)} />
            <Button
              label="Disconnect"
              tone="danger"
              loading={busy}
              onPress={() => void run(forgetConnection, "Disconnected")}
            />
          </View>
        }
      >
        <Text variant="body" tone="muted">
          {disconnectWarningCount ? unsentDeleteWarning(disconnectWarningCount) : ""}
        </Text>
      </Sheet>

      <Sheet
        open={allowlistSheetOpen}
        onClose={() => setAllowlistSheetOpen(false)}
        title="Allowed apps"
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" onPress={() => setAllowlistSheetOpen(false)} />
            <Button
              label="Save"
              tone="primary"
              loading={busy}
              onPress={() =>
                void run(async () => {
                  await bridge.savePreferences({
                    ...preferences,
                    allowedPackages: packages.split(/[\s,]+/).filter(Boolean),
                  });
                  setAllowlistSheetOpen(false);
                }, "Allowed apps saved")
              }
            />
          </View>
        }
      >
        <Field
          label="Package names"
          placeholder="com.whatsapp, com.Slack"
          value={packages}
          onChangeText={setPackages}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
        />
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    paddingTop: space.xs,
    gap: space.lg,
  },
  gutter: {
    paddingHorizontal: space.gutter,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: space.sm,
  },
  versionFoot: {
    paddingHorizontal: space.gutter,
    paddingTop: space.xs,
  },
  sheetGroup: {
    gap: space.sm,
  },
  sheetActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
