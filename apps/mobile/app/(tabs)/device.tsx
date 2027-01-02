import { useEffect, useState, type ReactNode } from "react";
import { AppState, Pressable, Switch, Text, View } from "react-native";
import { useRouter, type Href } from "expo-router";
import type { PermissionKind } from "@helm/android-control";
import { formatComputerFacts, parsePhonePairInput, resolveComputerFacts } from "@helm/protocol";
import {
  Banner, Button, Chip, Feedback, Field, Panel, Screen, SectionHeader, SegmentedControl, StatusDot, useUi, type Tone,
} from "../../src/components/ui";
import {
  BrainIcon, BuildingIcon, ChevronRightIcon, FolderIcon, PencilIcon, SwitchIcon, VoiceWaveIcon,
} from "../../src/components/Icons";
import type { BridgePreferences } from "../../src/lib/android-bridge";
import { errorText, useHelm, usePolled } from "../../src/lib/helm";
import { podSettings } from "../../src/lib/pod-address";
import { useTheme, useThemeColors, type ThemeMode } from "../../src/lib/theme";

type ToggleKey = keyof Pick<BridgePreferences, "notifications" | "sms" | "accessibility">;

const THEMES = [{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "System" }] as const;

/** A tappable hub card that opens a stack screen. */
function HubCard({ icon, title, subtitle, onPress, accent, children }: {
  icon: ReactNode; title: string; subtitle: string; onPress: () => void; accent?: string; children?: ReactNode;
}) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress}>
      {({ pressed }) => (
        <View style={[s.panel, { gap: 10, backgroundColor: pressed ? c.panelAlt : c.panel, borderColor: accent ? accent + "55" : c.line }]}>
          <View style={s.row}>
            <View style={{ width: 38, height: 38, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: c.panelAlt }}>
              {icon}
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{title}</Text>
              <Text style={s.muted} numberOfLines={2}>{subtitle}</Text>
            </View>
            <ChevronRightIcon size={16} color={c.muted} />
          </View>
          {children}
        </View>
      )}
    </Pressable>
  );
}

export default function Device() {
  const router = useRouter();
  const s = useUi();
  const c = useThemeColors();
  const theme = useTheme();
  const { android, bridge, connection, pod, pods } = useHelm();
  const uptimeMinutes = usePolled(pod.getUptimeMinutes);
  const [address, setAddress] = useState(connection.url);
  const [token, setToken] = useState("");
  const [pairLink, setPairLink] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [packages, setPackages] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [editConnection, setEditConnection] = useState(false);
  const capabilities = android.capabilities;
  const preferences = android.preferences;
  const connected = connection.state === "online";
  const native = Boolean(capabilities?.isSupported);

  useEffect(() => setAddress(connection.url), [connection.url]);
  useEffect(() => setPackages(preferences.allowedPackages.join(", ")), [preferences.allowedPackages]);

  async function update(task: () => Promise<unknown>, message?: string) {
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
    setEditConnection(false);
    await pod.refreshHealth();
  }

  async function connectWithLink() {
    const raw = pairLink.trim();
    if (!raw) return;
    const direct = parsePhonePairInput(raw);
    setPairLink("");
    if (direct) {
      router.push({ pathname: "/join", params: { code: raw } } as Href);
      return;
    }
    router.push({ pathname: "/join", params: { link: raw } } as Href);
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
    { key: "accessibility", title: "Accessibility Service", permission: "accessibility", available: true,
      granted: capabilities?.accessibilityService ?? false },
  ];
  const voicePermissions: { title: string; permission: PermissionKind; granted: boolean; detail: string }[] = [
    { title: "Microphone", permission: "microphone", granted: capabilities?.microphone ?? false, detail: "In-app dictation, keyboard & bubble" },
    { title: "Overlay", permission: "overlay", granted: capabilities?.overlayPermission ?? false, detail: "Floating voice bubble over other apps" },
    { title: "Keyboard", permission: "ime", granted: capabilities?.voiceImeEnabled ?? false, detail: "Helm Voice in Android's keyboard list" },
  ];

  const statusBadge = connected
    ? `Online${connection.health ? ` · v${connection.health.version}` : ""}`
    : connection.url ? connection.state === "checking" ? "Connecting" : "Offline" : "Not connected";
  const statusTone: Tone = connected ? "green" : connection.url ? connection.state === "checking" ? "gold" : "red" : "neutral";
  const keyboardReady = Boolean(capabilities?.voiceImeEnabled);
  const bubbleRunning = Boolean(capabilities?.voiceOverlayRunning);
  const activeComputerName = pods.find((item) => item.url === connection.url)?.name || connection.url.replace(/^https?:\/\//, "");
  const cachedPods = pod.cached("mesh.pods.list", {});
  const activePodId = connection.health?.podId;
  const activeFacts = activePodId
    ? formatComputerFacts(resolveComputerFacts({
        podId: activePodId,
        pod: cachedPods?.pods.find((item) => item.id === activePodId),
        facts: cachedPods?.computerFacts?.[activePodId],
        updateVersion: connection.health?.version,
      }))
    : undefined;

  const pairForm = (
    <View style={{ gap: 12 }}>
      <Field label="Computer address" placeholder="http://100.64.0.10:4242" value={address}
        onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
      <Field label="Access token" placeholder={connection.url ? "Enter to replace saved token" : "Token from Helm"}
        value={token} onChangeText={setToken} secureTextEntry autoCapitalize="none" autoCorrect={false} />
      <View style={s.actions}>
        <Button label={connection.url ? "Save connection" : "Connect computer"} tone="primary" disabled={busy || !address.trim()} onPress={() => void update(connect)} />
        {connection.url ? <Button label="Disconnect" disabled={busy} onPress={() => void update(forget, "Computer disconnected")} /> : null}
        {connection.url ? <Button label="Cancel" tone="ghost" disabled={busy} onPress={() => { setEditConnection(false); setAddress(connection.url); setToken(""); }} /> : null}
      </View>
    </View>
  );

  return (
    <Screen
      title="Helm"
      subtitle="Voice, memory, computers & this phone"
      rightAction={(
        <View style={[s.row, { backgroundColor: c.panelAlt, borderColor: c.line, borderWidth: 1, borderRadius: 20, paddingVertical: 5, paddingHorizontal: 10, gap: 6 }]}>
          <StatusDot tone={statusTone} pulse={connection.state === "checking"} />
          <Text style={{ color: c.text, fontSize: 12, fontWeight: "700" }}>{statusBadge}</Text>
        </View>
      )}
    >
      <Feedback {...feedback} />

      {!connection.url ? (
        <Panel title="Connect your computer">
          <Text style={s.muted}>
            On your computer, open Settings › Computers › Add phone. Scan the QR code with your phone&apos;s camera, or paste the pairing link below.
          </Text>
          <View style={s.actions}>
            <Button label="Open QR / link setup" tone="primary" onPress={() => router.push("/join")} />
          </View>
          <Field
            label="Or paste pairing link"
            placeholder="Paste link from your computer"
            value={pairLink}
            onChangeText={setPairLink}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
          <View style={s.actions}>
            <Button label="Connect" tone="primary" disabled={busy || !pairLink.trim()} onPress={() => void update(connectWithLink)} />
            <Button
              label={showManual ? "Hide manual setup" : "Connect manually (Details)"}
              tone="ghost"
              size="sm"
              onPress={() => setShowManual((v) => !v)}
            />
          </View>
          {showManual ? <View style={s.divider}>{pairForm}</View> : null}
          <Feedback text={connection.error} error />
        </Panel>
      ) : null}

      {/* Voice & Dictation — flagship */}
      <HubCard icon={<VoiceWaveIcon size={18} color={c.violet} />} title="Voice & Dictation" accent={c.violet}
        subtitle="Voice keyboard, floating bubble & Talk to Agent from any app"
        onPress={() => router.push("/voice" as Href)}>
        <View style={s.actions}>
          <Chip label={native ? `Keyboard · ${capabilities?.voiceImeSelected ? "Active" : keyboardReady ? "Enabled" : "Setup"}` : "Keyboard · Android app"}
            tone={keyboardReady ? "green" : "gold"} selected />
          <Chip label={`Bubble · ${bubbleRunning ? "Running" : "Off"}`} tone={bubbleRunning ? "green" : "neutral"} selected={bubbleRunning} />
          {native ? (
            <Button size="sm" tone={bubbleRunning ? "danger" : "violet"} label={bubbleRunning ? "Stop bubble" : "Start bubble"} disabled={busy}
              onPress={() => void update(async () => {
                if (bubbleRunning) {
                  const result = await bridge.stopVoiceOverlay();
                  if (!result.ok) throw new Error(result.error ?? "The bubble could not stop");
                  return;
                }
                if (!capabilities?.overlayPermission) {
                  await bridge.requestPermission("overlay");
                  return;
                }
                const result = await bridge.startVoiceOverlay();
                if (!result.ok) throw new Error(result.error ?? "The bubble could not start");
              })} />
          ) : null}
        </View>
      </HubCard>

      <HubCard icon={<BrainIcon size={18} color={c.text} />} title="Memory" subtitle="What Helm remembers" onPress={() => router.push("/memory" as Href)} />

      <HubCard icon={<FolderIcon size={18} color={c.text} />} title="Cloud Files" subtitle="Browse, download & send files synced with ~/Helm/Cloud" onPress={() => router.push("/files" as Href)} />

      <HubCard icon={<BuildingIcon size={18} color={c.text} />} title="Company" subtitle="Shared apps, what you changed, updates & go back" onPress={() => router.push("/company" as Href)} />

      <HubCard icon={<SwitchIcon size={18} color={c.text} />} title="Computers & Company" subtitle={connection.url ? `${activeComputerName} · ${pods.length} saved` : "Switch computers and check company status"}
        onPress={() => router.push("/pods" as Href)}>
        {connection.url ? (
          <>
            {connection.health ? (
              <Text style={s.muted}>
                {[
                  activeFacts?.versionText ? `Helm ${activeFacts.versionText}` : `Helm v${connection.health.version}`,
                  activeFacts?.aiText,
                  activeFacts?.browserText,
                  `${uptimeMinutes} min uptime`,
                  connection.streaming ? "live connection" : "checking for updates",
                ].filter(Boolean).join(" · ")}
              </Text>
            ) : null}
            <Feedback text={connection.error} error />
            {editConnection ? null : (
              <View style={s.actions}>
                <Button size="sm" label="Edit connection" onPress={() => setEditConnection(true)} />
              </View>
            )}
          </>
        ) : null}
      </HubCard>
      {connection.url && editConnection ? <Panel title="Computer connection">{pairForm}</Panel> : null}

      <HubCard icon={<PencilIcon size={18} color={c.text} />} title="Skills" subtitle="On-demand runbooks for your agents" onPress={() => router.push("/skills" as Href)} />

      <Panel title="Appearance">
        <SegmentedControl options={THEMES} value={theme.mode} onChange={(mode: ThemeMode) => theme.setMode(mode)} />
        <Text style={s.muted}>{theme.mode === "system" ? `Following your phone (${theme.scheme})` : `Always ${theme.mode}`}</Text>
      </Panel>

      <SectionHeader title="Android Control Bridge" />
      <Panel>
        {native ? (
          <>
            <Text style={s.muted}>Owner-only. Forward notifications and SMS to your computer, and let agents act on allowlisted apps with your approval.</Text>
            {features.map((feature) => (
              <View key={feature.key} style={[s.stack, s.divider]}>
                <View style={s.spread}>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={s.label}>{feature.title}</Text>
                    <Text style={s.muted}>{!feature.available ? "Unavailable on this device" : feature.granted ? "Android permission granted" : "Android permission required"}</Text>
                  </View>
                  <Switch
                    accessibilityLabel={feature.title}
                    value={feature.available && preferences[feature.key]}
                    disabled={busy || !feature.available}
                    thumbColor={preferences[feature.key] ? c.green : c.muted}
                    trackColor={{ false: c.line, true: c.greenDark }}
                    onValueChange={(enabled) => void update(() => bridge.savePreferences({ ...preferences, [feature.key]: enabled }))}
                  />
                </View>
                {feature.available && !feature.granted ? (
                  <View style={s.actions}>
                    <Button label="Open Android permissions" disabled={busy}
                      onPress={() => void update(() => bridge.requestPermission(feature.permission))} />
                  </View>
                ) : null}
              </View>
            ))}
            {voicePermissions.map((item) => (
              <View key={item.permission} style={[s.spread, s.divider]}>
                <View style={{ flex: 1, gap: 3 }}>
                  <View style={s.row}>
                    <StatusDot tone={item.granted ? "green" : "gold"} />
                    <Text style={s.label}>{item.title}</Text>
                  </View>
                  <Text style={s.muted}>{item.detail}</Text>
                </View>
                {item.granted ? <Chip label="Granted" tone="green" selected /> : (
                  <Button size="sm" label="Grant" disabled={busy} onPress={() => void update(() => bridge.requestPermission(item.permission))} />
                )}
              </View>
            ))}
            <View style={[s.stack, s.divider]}>
              <Field label="Package allowlist" value={packages} placeholder="com.whatsapp, com.Slack"
                onChangeText={setPackages} autoCapitalize="none" autoCorrect={false} multiline />
              <View style={s.actions}>
                <Button label="Save allowlist" disabled={busy}
                  onPress={() => void update(() => bridge.savePreferences({ ...preferences, allowedPackages: packages.split(/[\s,]+/) }), "Allowlist saved")} />
              </View>
            </View>
          </>
        ) : <Text style={s.muted}>The bridge is available in native Android builds.</Text>}
        {android.error ? <Banner tone="red" title="Bridge error" body={android.error} /> : null}
      </Panel>

      {native ? (
        <Panel title="Live event preview">
          {android.preview.length === 0 ? <Text style={s.muted}>New events from enabled sources will appear here.</Text> : null}
          {android.preview.map((event) => (
            <View key={event.id} style={s.divider}>
              <Text style={s.label}>{event.source}</Text>
              <Text style={s.body} numberOfLines={2}>{event.description}</Text>
              <Text style={s.muted}>{new Date(event.at).toLocaleTimeString()}</Text>
            </View>
          ))}
        </Panel>
      ) : null}
    </Screen>
  );
}
