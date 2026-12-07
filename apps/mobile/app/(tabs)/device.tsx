import { useEffect, useState } from "react";
import { AppState, Switch, Text, View } from "react-native";
import type { PermissionKind } from "@helm/android-control";
import { Button, Feedback, Field, Panel, Screen, colors, ui } from "../../src/components/ui";
import type { BridgePreferences } from "../../src/lib/android-bridge";
import { errorText, useHelm } from "../../src/lib/helm";
import { podSettings } from "../../src/lib/pod-address";

type ToggleKey = keyof Pick<BridgePreferences, "notifications" | "sms" | "accessibility">;

export default function Device() {
  const { android, bridge, connection, pod } = useHelm();
  const [address, setAddress] = useState(connection.url);
  const [token, setToken] = useState("");
  const [packages, setPackages] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const capabilities = android.capabilities;
  const preferences = android.preferences;
  const connected = connection.state === "online";

  useEffect(() => setAddress(connection.url), [connection.url]);
  useEffect(() => setPackages(preferences.allowedPackages.join(", ")), [preferences.allowedPackages]);

  async function update(task: () => Promise<void>, message?: string) {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      await task();
      if (message) setFeedback({ text: message });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function connect() {
    const saved = pod.getSettings();
    const secret = token.trim();
    const next = podSettings(address, secret || saved?.token || "");
    if (!secret && saved?.url !== next.url) throw new Error("Enter the access token for this pod");
    if (saved?.url !== next.url || saved?.token !== next.token) {
      await bridge.pauseForwarding();
      try {
        await pod.save(next.url, next.token);
      } finally {
        await bridge.syncForwarding();
        bridge.setForeground(AppState.currentState === "active");
      }
    }
    setAddress(next.url);
    setToken("");
    await pod.refreshHealth();
  }

  async function forget() {
    await bridge.pauseForwarding();
    await pod.forget();
    setToken("");
  }

  const features: { key: ToggleKey; title: string; permission: PermissionKind; available: boolean; granted: boolean }[] = [
    { key: "notifications", title: "Notification Listener", permission: "notification", available: true, granted: capabilities?.notificationListener ?? false },
    { key: "sms", title: "SMS Bridge", permission: "sms", available: capabilities?.smsAvailable ?? false,
      granted: Boolean(capabilities?.smsReceive && capabilities.smsSend) },
    { key: "accessibility", title: "Accessibility Service", permission: "accessibility", available: capabilities?.accessibilityAvailable ?? false,
      granted: capabilities?.accessibilityService ?? false },
  ];

  return (
    <Screen title="Device" badge={connected ? "Pod online" : connection.url ? connection.state === "checking" ? "Connecting" : "Pod offline" : "Unpaired"}>
      <Panel title="Pod connection">
        <Field label="Tailscale or LAN URL" placeholder="http://100.64.0.10:4242" value={address}
          onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
        <Field label="Pod access token" placeholder={connection.url ? "Enter to replace saved token" : "Token from Helm"}
          value={token} onChangeText={setToken} secureTextEntry autoCapitalize="none" autoCorrect={false} />
        <View style={ui.actions}>
          <Button label="Save connection" tone="primary" disabled={busy || !address.trim()} onPress={() => void update(connect)} />
          {connection.url && <Button label="Unpair" disabled={busy} onPress={() => void update(forget, "Pod unpaired")} />}
        </View>
        <Feedback text={connection.error} error />
        {connection.health && (
          <View style={ui.divider}>
            <Text style={ui.label}>Pod health</Text>
            <Text style={ui.muted}>Helm {connection.health.version} · {Math.floor(connection.health.uptimeSec / 60)} min uptime</Text>
            <Text style={ui.muted}>{connection.streaming ? "Live stream connected" : "Checking for updates over RPC"}</Text>
          </View>
        )}
      </Panel>
      <Feedback {...feedback} />
      <Panel title="Android Control Bridge">
        {capabilities?.isSupported ? (
          <>
            <Text style={ui.muted}>Owner-only · {capabilities.flavor === "sideload" ? "Sideload build" : "Play build"}</Text>
            {features.map((feature) => (
              <View key={feature.key} style={[ui.stack, ui.divider]}>
                <View style={ui.spread}>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={ui.label}>{feature.title}</Text>
                    <Text style={ui.muted}>{!feature.available ? "Unavailable on this build or device" : feature.granted ? "Android permission granted" : "Android permission required"}</Text>
                  </View>
                  <Switch
                    accessibilityLabel={feature.title}
                    value={feature.available && preferences[feature.key]}
                    disabled={busy || !feature.available}
                    thumbColor={preferences[feature.key] ? colors.green : colors.muted}
                    trackColor={{ false: colors.line, true: colors.greenDark }}
                    onValueChange={(enabled) => void update(() => bridge.savePreferences({ ...preferences, [feature.key]: enabled }))}
                  />
                </View>
                {feature.available && !feature.granted && (
                  <View style={ui.actions}>
                    <Button label="Open Android permissions" disabled={busy}
                      onPress={() => void update(() => bridge.requestPermission(feature.permission))} />
                  </View>
                )}
              </View>
            ))}
            <Field label="Package allowlist" value={packages} placeholder="com.whatsapp, com.Slack"
              onChangeText={setPackages} autoCapitalize="none" autoCorrect={false} multiline />
            <View style={ui.actions}>
              <Button label="Save allowlist" disabled={busy}
                onPress={() => void update(() => bridge.savePreferences({ ...preferences, allowedPackages: packages.split(/[\s,]+/) }), "Allowlist saved")} />
            </View>
          </>
        ) : <Text style={ui.muted}>The bridge is available in native Android builds.</Text>}
        <Feedback text={android.error} error />
      </Panel>
      {capabilities?.isSupported && (
        <Panel title="Live event preview">
          {android.preview.length === 0 && <Text style={ui.muted}>New events from enabled sources will appear here.</Text>}
          {android.preview.map((event) => (
            <View key={event.id} style={ui.divider}>
              <Text style={ui.label}>{event.source}</Text>
              <Text style={ui.body} numberOfLines={2}>{event.description}</Text>
              <Text style={ui.muted}>{new Date(event.at).toLocaleTimeString()}</Text>
            </View>
          ))}
        </Panel>
      )}
    </Screen>
  );
}
