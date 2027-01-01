import { useCallback, useEffect, useState } from "react";
import { AppState, KeyboardAvoidingView, Platform, RefreshControl, ScrollView, Switch, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { HubInviteAcceptedSchema, parseHubInviteLink, type DaemonSystemOutput } from "@helm/protocol";
import {
  BackHeader, Banner, Button, Chip, Feedback, Field, ModalSheet, Panel, SectionHeader, StatusDot, monoFont, useUi, type Tone,
} from "../src/components/ui";
import { bridge, errorText, usePods, usePolled } from "../src/lib/helm";
import type { SavedPod } from "../src/lib/pod-client";
import { useThemeColors } from "../src/lib/theme";

type MeshStatus = DaemonSystemOutput<"mesh.status">;
type HubStatus = DaemonSystemOutput<"hub.status">;
type Diagnostics = DaemonSystemOutput<"system.diagnostics">;
type HubTest = DaemonSystemOutput<"hub.test">;

function ago(iso?: string | null) {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return iso;
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

function latencyTone(ms?: number): Tone {
  if (ms === undefined) return "neutral";
  return ms < 150 ? "green" : ms < 600 ? "gold" : "red";
}

const host = (url: string) => url.replace(/^https?:\/\//, "");

/** Pause Android forwarding while the active pod changes, then re-point it at the new pod. */
async function changePod(task: () => Promise<unknown>) {
  await bridge.pauseForwarding();
  try {
    await task();
  } finally {
    await bridge.syncForwarding().catch(() => undefined);
    bridge.setForeground(AppState.currentState === "active");
  }
}

export default function PodsScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { pods, autoFailover, activeUrl, connection, pod } = usePods();
  const online = connection.state === "online";

  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ url: "", token: "", name: "" });
  const [formError, setFormError] = useState<string>();
  const [connectingCloud, setConnectingCloud] = useState(false);
  const [cloudForm, setCloudForm] = useState({ hubUrl: "https://helm.noscrubs.dev", apiKey: "" });
  const [cloudError, setCloudError] = useState<string>();
  const [confirmRemove, setConfirmRemove] = useState<string>();

  const [mesh, setMesh] = useState<MeshStatus>();
  const [meshError, setMeshError] = useState<string>();
  const [hub, setHub] = useState<HubStatus>();
  const [hubError, setHubError] = useState<string>();
  const [hubTest, setHubTest] = useState<HubTest>();
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();

  const uptimeMinutes = usePolled(pod.getUptimeMinutes);
  usePolled(() => [...pods.map((saved) => saved.lastOkAt), ...(mesh?.peers ?? []).map((peer) => peer.lastOkAt), hub?.lastSyncAt, hub?.lastEventPollAt].map(ago).join());

  const loadStatus = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    await Promise.all([
      pod.callSystem("mesh.status", {}).then((value) => { setMesh(value); setMeshError(undefined); }, (error: unknown) => setMeshError(errorText(error))),
      pod.callSystem("hub.status", {}).then((value) => { setHub(value); setHubError(undefined); }, (error: unknown) => setHubError(errorText(error))),
    ]);
  }, [pod]);

  useEffect(() => {
    setMesh(undefined);
    setHub(undefined);
    setHubTest(undefined);
    setDiagnostics(undefined);
  }, [connection.revision]);
  useEffect(() => { if (online) void loadStatus(); }, [connection.revision, loadStatus, online]);

  async function act(key: string, task: () => Promise<unknown>, message?: string) {
    if (busy) return;
    setBusy(key);
    setFeedback(undefined);
    try {
      await task();
      if (message) setFeedback({ text: message });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function refresh() {
    setRefreshing(true);
    try {
      await Promise.all([pod.probePods().catch(() => undefined), loadStatus(), pod.refreshHealth()]);
    } finally {
      setRefreshing(false);
    }
  }

  async function addPod() {
    setFormError(undefined);
    setBusy("add");
    try {
      await changePod(() => pod.addPod(form.url, form.token.trim(), form.name.trim() || undefined, true));
      setAdding(false);
      setForm({ url: "", token: "", name: "" });
      setFeedback({ text: "Pod saved and selected" });
      void pod.probePods().catch(() => undefined);
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setBusy(undefined);
    }
  }

  async function connectCloudPod() {
    setCloudError(undefined);
    setBusy("cloud-add");
    try {
      const invite = parseHubInviteLink(cloudForm.apiKey);
      const base = invite?.hubUrl ?? cloudForm.hubUrl.trim().replace(/\/+$/, "");
      let apiKey = cloudForm.apiKey.trim();
      if (!base || !apiKey) throw new Error("Enter an invite link, or your Helm Hub URL and this phone's key");
      if (invite) {
        const joined = await fetch(`${base}/api/invites/accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: invite.token, deviceName: Platform.OS === "ios" ? "iPhone" : "Android phone" }) });
        const made = (await joined.json()) as { error?: string };
        if (!joined.ok) throw new Error(made.error ?? `Hub returned HTTP ${joined.status}`);
        apiKey = HubInviteAcceptedSchema.parse(made).apiKey.key;
        // The link works once. Kept here, the key is still there when what follows fails.
        setCloudForm({ hubUrl: base, apiKey });
      }
      const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
      const res = await fetch(`${base}/api/cloud/pod/ensure`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(tz ? { timezone: tz } : {}),
      });
      const json = (await res.json()) as { pod?: { proxyUrl?: string; region?: string }; error?: string };
      if (!res.ok || !json.pod?.proxyUrl) throw new Error(json.error ?? `Hub returned HTTP ${res.status}`);
      const label = json.pod.region ? `Cloud Pod (${json.pod.region})` : "Cloud Pod";
      await changePod(() => pod.addPod(json.pod!.proxyUrl!, apiKey, label, true));
      setConnectingCloud(false);
      setCloudForm((now) => ({ ...now, apiKey: "" }));
      setFeedback({ text: `Connected to ${label}` });
      void pod.probePods().catch(() => undefined);
    } catch (error) {
      setCloudError(errorText(error));
    } finally {
      setBusy(undefined);
    }
  }

  const podRow = (saved: SavedPod) => {
    const active = saved.url === activeUrl;
    const status: { tone: Tone; label: string } = active
      ? online ? { tone: "green", label: "Online" } : connection.state === "checking" ? { tone: "gold", label: "Connecting" } : { tone: "red", label: "Offline" }
      : saved.lastError ? { tone: "red", label: "Unreachable" } : saved.lastOkAt ? { tone: "green", label: `OK ${ago(saved.lastOkAt)}` } : { tone: "neutral", label: "Not probed" };
    return (
      <View key={saved.url} style={[s.stack, s.divider]}>
        <View style={s.spread}>
          <View style={{ flex: 1, gap: 3 }}>
            <View style={s.row}>
              <StatusDot tone={status.tone} pulse={active && connection.state === "checking"} />
              <Text style={[s.label, { fontSize: 15, flexShrink: 1 }]} numberOfLines={1}>{saved.name || host(saved.url)}</Text>
              {active ? <Chip label="Active" tone="green" selected /> : null}
              {saved.discoveredViaMesh ? <Chip label="Mesh" tone="violet" /> : null}
            </View>
            <Text style={[s.muted, { fontFamily: monoFont, fontSize: 12 }]} numberOfLines={1}>{saved.url}</Text>
          </View>
          {saved.lastLatencyMs !== undefined && !saved.lastError ? <Chip label={`${saved.lastLatencyMs} ms`} tone={latencyTone(saved.lastLatencyMs)} selected /> : null}
        </View>
        <Text style={s.muted}>{status.label}{active && connection.health ? ` · Helm ${connection.health.version}` : ""}</Text>
        {saved.lastError && !active ? <Text style={s.error} numberOfLines={2}>{saved.lastError}</Text> : null}
        <View style={s.actions}>
          {!active ? <Button size="sm" tone="primary" label="Switch" loading={busy === `switch-${saved.url}`}
            onPress={() => void act(`switch-${saved.url}`, () => changePod(() => pod.selectPod(saved.url)), `Switched to ${saved.name || host(saved.url)}`)} /> : null}
          <Button size="sm" tone={confirmRemove === saved.url ? "danger" : "ghost"} label={confirmRemove === saved.url ? "Confirm remove" : "Remove"}
            loading={busy === `remove-${saved.url}`}
            onPress={() => {
              if (confirmRemove !== saved.url) { setConfirmRemove(saved.url); return; }
              setConfirmRemove(undefined);
              void act(`remove-${saved.url}`, () => active ? changePod(() => pod.removePod(saved.url)) : pod.removePod(saved.url), "Pod removed");
            }} />
        </View>
      </View>
    );
  };

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Pods & Hub" subtitle="Switch pods, probe latency & sync" />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} />}
        >
          <Feedback {...feedback} />

          <Panel>
            <View style={s.spread}>
              <Text style={s.subheading}>Saved pods</Text>
              <Text style={s.muted}>{pods.length}</Text>
            </View>
            {pods.length === 0 ? <Text style={s.muted}>No pods saved on this device yet. Add one with its Tailscale or LAN URL and access token.</Text> : pods.map(podRow)}
            <View style={[s.actions, s.divider]}>
              <Button tone="primary" label="Connect Cloud Pod" onPress={() => { setCloudError(undefined); setConnectingCloud(true); }} />
              <Button label="+ Add Pod" onPress={() => { setFormError(undefined); setAdding(true); }} />
              <Button label="Probe all" disabled={pods.length === 0} loading={busy === "probe"}
                onPress={() => void act("probe", () => pod.probePods(), "Probed every saved pod")} />
              <Button label="Sync peers" disabled={!online} loading={busy === "peers"}
                onPress={() => void act("peers", async () => {
                  const added = await pod.syncMeshPeers();
                  await pod.probePods();
                  setFeedback({ text: added ? `Found ${added} new mesh pod${added === 1 ? "" : "s"}` : "Mesh pods are up to date" });
                })} />
            </View>
            <View style={[s.spread, s.divider]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.label}>Auto-failover across mesh</Text>
                <Text style={s.muted}>While the pod you chose is offline, use the reachable one with the newest data. Helm goes back when yours returns.</Text>
              </View>
              <Switch
                accessibilityLabel="Auto-failover across mesh" value={autoFailover}
                onValueChange={(enabled) => void pod.setAutoFailover(enabled).catch((error: unknown) => setFeedback({ text: errorText(error), error: true }))}
                thumbColor={autoFailover ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
              />
            </View>
            {connection.error && connection.url ? <Feedback text={connection.error} error /> : null}
          </Panel>

          <SectionHeader title="Active pod" detail={online ? "Online" : connection.url ? connection.state : "None"} />
          {!online ? (
            <Panel><Text style={s.muted}>{connection.url ? "Mesh, Hub and diagnostics load when the active pod is online." : "Add a pod to see its mesh, Hub and diagnostics."}</Text></Panel>
          ) : (
            <>
              <Panel>
                <View style={s.spread}>
                  <Text style={s.subheading}>Mesh</Text>
                  {mesh ? <Chip label={mesh.mode === "mesh" ? "Mesh" : "Standalone"} tone={mesh.mode === "mesh" ? "violet" : "neutral"} selected /> : null}
                </View>
                {meshError ? <Feedback text={meshError} error /> : !mesh ? <Text style={s.muted}>Loading…</Text> : (
                  <>
                    <View style={s.row}>
                      <Text style={s.label}>{mesh.podName}</Text>
                      {mesh.isAnchor ? <Chip label="Anchor" tone="gold" selected /> : null}
                    </View>
                    <Text style={[s.muted, { fontFamily: monoFont, fontSize: 12 }]}>{mesh.advertiseUrl}</Text>
                    {mesh.peers.length === 0 ? <Text style={s.muted}>No peers. Pair another pod from Helm Desktop to sync across machines.</Text> : mesh.peers.map((peer) => (
                      <View key={peer.baseUrl} style={[s.spread, s.divider]}>
                        <View style={{ flex: 1, gap: 2 }}>
                          <View style={s.row}>
                            <StatusDot tone={peer.lastError ? "red" : peer.lastOkAt ? "green" : "neutral"} />
                            <Text style={s.label} numberOfLines={1}>{peer.podName ?? host(peer.baseUrl)}</Text>
                            {mesh.anchorPodId && peer.podId === mesh.anchorPodId ? <Chip label="Anchor" tone="gold" selected /> : null}
                          </View>
                          <Text style={s.muted} numberOfLines={2}>{peer.lastError ? peer.lastError : `Last sync ${ago(peer.lastOkAt)} · ${peer.source}`}</Text>
                        </View>
                      </View>
                    ))}
                    <View style={s.actions}>
                      <Button size="sm" label="Sync mesh" disabled={mesh.peers.length === 0} loading={busy === "mesh"}
                        onPress={() => void act("mesh", async () => {
                          const result = await pod.callSystem("mesh.sync", {});
                          const entries = Object.values(result.results);
                          const failed = entries.filter((entry) => "error" in entry).length;
                          const moved = entries.reduce((sum, entry) => "pulled" in entry ? sum + entry.pulled + entry.pushed : sum, 0);
                          await loadStatus();
                          if (failed) throw new Error(`${failed} peer${failed === 1 ? "" : "s"} failed to sync`);
                          setFeedback({ text: `Mesh synced · ${moved} op${moved === 1 ? "" : "s"} moved` });
                        })} />
                    </View>
                  </>
                )}
              </Panel>

              <Panel>
                <View style={s.spread}>
                  <Text style={s.subheading}>Helm Hub</Text>
                  {hub ? <Chip label={hub.connected ? "Connected" : hub.configured ? "Disconnected" : "Not set up"} tone={hub.connected ? "green" : hub.configured ? "red" : "neutral"} selected /> : null}
                </View>
                {hubError ? <Feedback text={hubError} error /> : !hub ? <Text style={s.muted}>Loading…</Text> : !hub.configured ? (
                  <Text style={s.muted}>Connect this pod to Helm Hub from Helm Desktop for shared automations, webhooks and Git sync.</Text>
                ) : (
                  <>
                    <Text style={[s.muted, { fontFamily: monoFont, fontSize: 12 }]}>{hub.url}</Text>
                    {hub.identity ? (
                      <View style={{ gap: 2 }}>
                        <Text style={s.label}>{hub.identity.name} · {hub.identity.role}</Text>
                        <Text style={s.muted}>{hub.identity.email}{hub.identity.hubVersion ? ` · Hub ${hub.identity.hubVersion}` : ""}</Text>
                      </View>
                    ) : null}
                    <Text style={s.muted}>Last sync {ago(hub.lastSyncAt)} · events polled {ago(hub.lastEventPollAt)} · {hub.queuedEventsProcessed} processed</Text>
                    {hub.error ? <Feedback text={hub.error} error /> : null}
                    {hubTest ? (
                      <Text style={hubTest.ok ? s.success : s.error}>
                        {hubTest.ok ? `Hub reachable${hubTest.latencyMs !== undefined ? ` · ${hubTest.latencyMs} ms` : ""}` : hubTest.error ?? "Hub test failed"}
                      </Text>
                    ) : null}
                    <View style={s.actions}>
                      <Button size="sm" label="Test Hub" loading={busy === "hub-test"} onPress={() => void act("hub-test", async () => setHubTest(await pod.callSystem("hub.test", {})))} />
                      <Button size="sm" label="Sync now" loading={busy === "hub-sync"}
                        onPress={() => void act("hub-sync", async () => {
                          const result = await pod.callSystem("hub.syncNow", {});
                          setHub(result.status);
                          setFeedback({ text: `Hub synced · ${result.eventsProcessed} event${result.eventsProcessed === 1 ? "" : "s"} processed` });
                        })} />
                    </View>
                  </>
                )}
              </Panel>

              <Panel>
                <View style={s.spread}>
                  <Text style={s.subheading}>Diagnostics</Text>
                  {diagnostics ? <Chip label={diagnostics.ok ? "Healthy" : `${diagnostics.issues.length} issue${diagnostics.issues.length === 1 ? "" : "s"}`} tone={diagnostics.ok ? "green" : "gold"} selected /> : null}
                </View>
                {connection.health ? (
                  <Text style={s.muted}>Helm {connection.health.version} · up {Math.floor(uptimeMinutes / 60)}h {uptimeMinutes % 60}m · {connection.streaming ? "live stream connected" : "polling over RPC"}</Text>
                ) : null}
                {diagnostics ? (
                  <>
                    <Text style={s.body}>{diagnostics.summary}</Text>
                    {diagnostics.issues.map((issue, index) => (
                      <View key={`${issue.kind}-${index}`} style={[s.stack, s.divider, { gap: 4 }]}>
                        <View style={s.row}>
                          <StatusDot tone={issue.kind === "failed_run" || issue.kind === "connector_unavailable" ? "red" : "gold"} />
                          <Text style={s.label}>{issue.kind.replace(/_/g, " ")}</Text>
                          <Text style={s.muted} numberOfLines={1}>{issue.target}</Text>
                        </View>
                        <Text style={s.body}>{issue.message}</Text>
                        {issue.cause ? <Text style={s.muted}>{issue.cause}</Text> : null}
                      </View>
                    ))}
                  </>
                ) : null}
                <View style={s.actions}>
                  <Button size="sm" tone="primary" label={diagnostics ? "Run again" : "Run diagnostics"} loading={busy === "diag"}
                    onPress={() => void act("diag", async () => setDiagnostics(await pod.callSystem("system.diagnostics", {})))} />
                </View>
              </Panel>
            </>
          )}
          {!connection.url && pods.length === 0 ? <Banner tone="accent" title="Pair your first pod" body="The URL is your computer's Tailscale address with port 4242, and `helm d --print-token` shows the owner token there." /> : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <ModalSheet visible={adding} onClose={() => setAdding(false)} title="Add a pod"
        footer={<View style={[s.actions, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" onPress={() => setAdding(false)} />
          <Button tone="primary" label="Save & connect" loading={busy === "add"} disabled={!form.url.trim() || !form.token.trim()} onPress={() => void addPod()} />
        </View>}>
        <Field label="Tailscale or LAN URL" placeholder="http://100.64.0.10:4242" value={form.url} onChangeText={(url) => setForm((now) => ({ ...now, url }))}
          autoCapitalize="none" autoCorrect={false} keyboardType="url" />
        <Field label="Pod access token" placeholder="Token from Helm" value={form.token} onChangeText={(token) => setForm((now) => ({ ...now, token }))}
          secureTextEntry autoCapitalize="none" autoCorrect={false} />
        <Field label="Name (optional)" placeholder="e.g. Home Mac" value={form.name} onChangeText={(name) => setForm((now) => ({ ...now, name }))} maxLength={80} />
        <Feedback text={formError} error />
      </ModalSheet>

      <ModalSheet visible={connectingCloud} onClose={() => setConnectingCloud(false)} title="Connect via Helm Hub (Cloud Pod)"
        footer={<View style={[s.actions, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" onPress={() => setConnectingCloud(false)} />
          <Button tone="primary" label="Connect" loading={busy === "cloud-add"} disabled={!cloudForm.hubUrl.trim() || !cloudForm.apiKey.trim()} onPress={() => void connectCloudPod()} />
        </View>}>
        <Text style={s.muted}>Auto-provisions your nearest AWS Cloud Pod and connects directly over HTTPS — no Tailscale required.</Text>
        <Field label="Helm Hub URL" placeholder="https://helm.noscrubs.dev" value={cloudForm.hubUrl}
          onChangeText={(hubUrl) => setCloudForm((now) => ({ ...now, hubUrl }))} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
        <Field label="Invite link or this phone's key" placeholder="https://…/invite#… or hk_…" value={cloudForm.apiKey}
          onChangeText={(apiKey) => setCloudForm((now) => ({ ...now, apiKey }))} secureTextEntry autoCapitalize="none" autoCorrect={false} />
        <Feedback text={cloudError} error />
      </ModalSheet>
    </SafeAreaView>
  );
}
