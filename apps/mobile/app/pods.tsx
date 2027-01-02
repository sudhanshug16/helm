import { useCallback, useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, RefreshControl, ScrollView, Switch, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { formatComputerFacts, resolveComputerFacts, toPlainError, type DaemonSystemOutput } from "@helm/protocol";
import {
  BackHeader, Banner, Button, Chip, Feedback, Field, ModalSheet, OfflineBanner, Panel, SectionHeader, StatusDot, monoFont, useUi, type Tone,
} from "../src/components/ui";
import { changePod, errorText, usePods, usePolled } from "../src/lib/helm";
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

export default function PodsScreen() {
  const s = useUi();
  const c = useThemeColors();
  const router = useRouter();
  const { pods, autoFailover, activeUrl, connection, pod } = usePods();
  const online = connection.state === "online";

  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ url: "", token: "", name: "" });
  const [formError, setFormError] = useState<string>();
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
      setFeedback({ text: "Computer saved and selected" });
      void pod.probePods().catch(() => undefined);
    } catch (error) {
      setFormError(errorText(error));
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
        <Text style={s.muted}>{status.label}{active && connection.health ? ` · Helm v${connection.health.version}` : ""}</Text>
        {saved.lastError && !active ? <Text style={s.error} numberOfLines={2}>{saved.lastError}</Text> : null}
        <View style={s.actions}>
          {!active ? <Button size="sm" tone="primary" label="Switch" loading={busy === `switch-${saved.url}`}
            onPress={() => void act(`switch-${saved.url}`, () => changePod(() => pod.selectPod(saved.url)), `Switched to ${saved.name || host(saved.url)}`)} /> : null}
          <Button size="sm" tone={confirmRemove === saved.url ? "danger" : "ghost"} label={confirmRemove === saved.url ? "Confirm remove" : "Remove"}
            loading={busy === `remove-${saved.url}`}
            onPress={() => {
              if (confirmRemove !== saved.url) { setConfirmRemove(saved.url); return; }
              setConfirmRemove(undefined);
              void act(`remove-${saved.url}`, () => active ? changePod(() => pod.removePod(saved.url)) : pod.removePod(saved.url), "Computer removed");
            }} />
        </View>
      </View>
    );
  };

  const activeName = pods.find((saved) => saved.url === activeUrl)?.name || (activeUrl ? host(activeUrl) : undefined);

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Computers & Company" subtitle="Switch computers and check connection" />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} />}
        >
          <Feedback {...feedback} />

          {!online && connection.url ? (
            <OfflineBanner
              computerName={activeName}
              whatWorks="You can switch to another computer below, or read your saved chats on this phone."
              onRetry={() => void refresh()}
              retrying={refreshing}
              showSavedChats
            />
          ) : null}

          <Panel>
            <View style={s.spread}>
              <Text style={s.subheading}>Your computers</Text>
              <Text style={s.muted}>{pods.length}</Text>
            </View>
            {pods.length === 0 ? <Text style={s.muted}>No computer connected yet. Open Settings › Computers › Add phone on your computer and scan the QR code or paste its link.</Text> : pods.map(podRow)}
            <View style={[s.actions, s.divider]}>
              <Button tone="primary" label="Add with QR or link" onPress={() => router.push("/join")} />
              <Button label="Connect by address" onPress={() => { setFormError(undefined); setAdding(true); }} />
              <Button label="Check all" disabled={pods.length === 0} loading={busy === "probe"}
                onPress={() => void act("probe", () => pod.probePods(), "Checked every saved computer")} />
              <Button label="Find other computers" disabled={!online} loading={busy === "peers"}
                onPress={() => void act("peers", async () => {
                  const added = await pod.syncMeshPeers();
                  await pod.probePods();
                  setFeedback({ text: added ? `Found ${added} more computer${added === 1 ? "" : "s"}` : "Computers are up to date" });
                })} />
            </View>
            <View style={[s.spread, s.divider]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.label}>Switch automatically when offline</Text>
                <Text style={s.muted}>While the computer you chose is offline, use another reachable computer with your latest data. Helm switches back when yours returns.</Text>
              </View>
              <Switch
                accessibilityLabel="Switch automatically when offline" value={autoFailover}
                onValueChange={(enabled) => void pod.setAutoFailover(enabled).catch((error: unknown) => setFeedback({ text: errorText(error), error: true }))}
                thumbColor={autoFailover ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
              />
            </View>
            {connection.error && connection.url ? <Feedback text={connection.error} error /> : null}
          </Panel>

          <SectionHeader title="Current computer" detail={online ? "Online" : connection.url ? connection.state : "None"} />
          {!online ? (
            <Panel><Text style={s.muted}>{connection.url ? "Sync and company details load when your computer is online." : "Connect a computer to see its sync and company details."}</Text></Panel>
          ) : (
            <>
              <Panel>
                <View style={s.spread}>
                  <Text style={s.subheading}>Other computers</Text>
                  {mesh ? <Chip label={mesh.mode === "mesh" ? "Synced" : "Just this one"} tone={mesh.mode === "mesh" ? "violet" : "neutral"} selected /> : null}
                </View>
                {meshError ? <Feedback text={meshError} error /> : !mesh ? <Text style={s.muted}>Loading…</Text> : (
                  <>
                    <View style={s.row}>
                      <Text style={s.label}>{mesh.podName}</Text>
                    </View>
                    <Text style={[s.muted, { fontFamily: monoFont, fontSize: 12 }]}>{mesh.advertiseUrl}</Text>
                    {(() => {
                      const selfFacts = formatComputerFacts(resolveComputerFacts({
                        podId: mesh.podId,
                        pod: mesh.pods.find((item) => item.id === mesh.podId),
                        facts: mesh.computerFacts?.[mesh.podId],
                      }));
                      return selfFacts.summary ? <Text style={s.muted}>{selfFacts.summary}</Text> : null;
                    })()}
                    {(() => {
                      const shownIds = new Set<string>([mesh.podId]);
                      const peerItems = mesh.peers.map((peer) => {
                        if (peer.podId) shownIds.add(peer.podId);
                        const podNode = peer.podId ? mesh.pods.find((item) => item.id === peer.podId) : undefined;
                        const facts = peer.podId
                          ? formatComputerFacts(resolveComputerFacts({ podId: peer.podId, pod: podNode, facts: mesh.computerFacts?.[peer.podId] }))
                          : undefined;
                        return {
                          key: peer.baseUrl,
                          name: peer.podName ?? host(peer.baseUrl),
                          tone: (peer.lastError ? "red" : peer.lastOkAt ? "green" : "neutral") as Tone,
                          status: peer.lastError ? peer.lastError : `Last synced ${ago(peer.lastOkAt)}`,
                          summary: facts?.summary,
                        };
                      });
                      for (const [podId, fact] of Object.entries(mesh.computerFacts ?? {})) {
                        if (shownIds.has(podId)) continue;
                        shownIds.add(podId);
                        const formatted = formatComputerFacts(resolveComputerFacts({ podId, facts: fact }));
                        peerItems.push({
                          key: podId,
                          name: fact.podName || podId,
                          tone: fact.alwaysOn ? "green" : "neutral",
                          status: fact.alwaysOn ? "Always on" : fact.lastSeenAt ? `Last seen ${ago(fact.lastSeenAt)}` : "Via company",
                          summary: formatted.summary,
                        });
                      }
                      if (peerItems.length === 0) {
                        return <Text style={s.muted}>No other computers yet. Add another computer from Settings › Computers on your desktop.</Text>;
                      }
                      return peerItems.map((item) => (
                        <View key={item.key} style={[s.spread, s.divider]}>
                          <View style={{ flex: 1, gap: 2 }}>
                            <View style={s.row}>
                              <StatusDot tone={item.tone} />
                              <Text style={s.label} numberOfLines={1}>{item.name}</Text>
                            </View>
                            <Text style={s.muted} numberOfLines={2}>{item.status}</Text>
                            {item.summary ? <Text style={s.muted} numberOfLines={2}>{item.summary}</Text> : null}
                          </View>
                        </View>
                      ));
                    })()}
                    <View style={s.actions}>
                      <Button size="sm" label="Sync now" disabled={mesh.peers.length === 0} loading={busy === "mesh"}
                        onPress={() => void act("mesh", async () => {
                          const result = await pod.callSystem("mesh.sync", {});
                          const entries = Object.values(result.results);
                          const failed = entries.filter((entry) => "error" in entry).length;
                          const moved = entries.reduce((sum, entry) => "pulled" in entry ? sum + entry.pulled + entry.pushed : sum, 0);
                          await loadStatus();
                          if (failed) throw new Error(`${failed} computer${failed === 1 ? "" : "s"} didn't answer`);
                          setFeedback({ text: `Synced · ${moved} update${moved === 1 ? "" : "s"}` });
                        })} />
                    </View>
                  </>
                )}
              </Panel>

              <Panel>
                <View style={s.spread}>
                  <Text style={s.subheading}>Company</Text>
                  {hub ? (
                    <Chip
                      label={hub.connected ? "Connected" : hub.configured && hub.config.enabled ? "Not answering" : hub.configured ? "Off" : "Not set up"}
                      tone={hub.connected ? "green" : hub.configured && hub.config.enabled ? "gold" : "neutral"}
                      selected
                    />
                  ) : null}
                </View>
                {hubError ? <Feedback text={toPlainError(hubError, { isHub: true }).message} error /> : !hub ? <Text style={s.muted}>Loading…</Text> : !hub.configured ? (
                  <Text style={s.muted}>Connect your company in Settings › Company on your computer for shared apps, connections, and updates.</Text>
                ) : (
                  <>
                    {hub.identity ? (
                      <View style={{ gap: 2 }}>
                        <Text style={s.label}>{hub.identity.name} · {hub.identity.role}</Text>
                        <Text style={s.muted}>{hub.identity.email}</Text>
                      </View>
                    ) : null}
                    {hub.error && !hub.connected ? (
                      <Banner
                        tone="gold"
                        title="Company server isn't answering"
                        body={toPlainError(hub.error, { isHub: true, lastContactAt: hub.lastSyncAt }).message}
                      />
                    ) : (
                      <Text style={s.muted}>Last synced {ago(hub.lastSyncAt)}</Text>
                    )}
                    {hubTest ? (
                      <Text style={hubTest.ok ? s.success : s.error}>
                        {hubTest.ok ? `Company server answered${hubTest.latencyMs !== undefined ? ` · ${hubTest.latencyMs} ms` : ""}` : toPlainError(hubTest.error ?? "Connection failed", { isHub: true, lastContactAt: hub.lastSyncAt }).message}
                      </Text>
                    ) : null}
                    <View style={s.actions}>
                      <Button size="sm" label="Try again" loading={busy === "hub-test"} onPress={() => void act("hub-test", async () => setHubTest(await pod.callSystem("hub.test", {})))} />
                      <Button size="sm" label="Sync now" loading={busy === "hub-sync"}
                        onPress={() => void act("hub-sync", async () => {
                          const result = await pod.callSystem("hub.syncNow", {});
                          setHub(result.status);
                          setFeedback({ text: `Synced with company` });
                        })} />
                    </View>
                  </>
                )}
              </Panel>

              <Panel>
                <View style={s.spread}>
                  <Text style={s.subheading}>Health</Text>
                  {diagnostics ? <Chip label={diagnostics.ok ? "Healthy" : `${diagnostics.issues.length} issue${diagnostics.issues.length === 1 ? "" : "s"}`} tone={diagnostics.ok ? "green" : "gold"} selected /> : null}
                </View>
                {connection.health ? (
                  <Text style={s.muted}>Helm v{connection.health.version} · up {Math.floor(uptimeMinutes / 60)}h {uptimeMinutes % 60}m</Text>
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
                  <Button size="sm" tone="primary" label={diagnostics ? "Check again" : "Check health"} loading={busy === "diag"}
                    onPress={() => void act("diag", async () => setDiagnostics(await pod.callSystem("system.diagnostics", {})))} />
                </View>
              </Panel>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      <ModalSheet visible={adding} onClose={() => setAdding(false)} title="Connect by address"
        footer={<View style={[s.actions, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" onPress={() => setAdding(false)} />
          <Button tone="primary" label="Save & connect" loading={busy === "add"} disabled={!form.url.trim() || !form.token.trim()} onPress={() => void addPod()} />
        </View>}>
        <Field label="Computer address" placeholder="http://100.64.0.10:4242" value={form.url} onChangeText={(url) => setForm((now) => ({ ...now, url }))}
          autoCapitalize="none" autoCorrect={false} keyboardType="url" />
        <Field label="Access token" placeholder="Token from Helm" value={form.token} onChangeText={(token) => setForm((now) => ({ ...now, token }))}
          secureTextEntry autoCapitalize="none" autoCorrect={false} />
        <Field label="Name (optional)" placeholder="e.g. Home Mac" value={form.name} onChangeText={(name) => setForm((now) => ({ ...now, name }))} maxLength={80} />
        <Feedback text={formError} error />
      </ModalSheet>
    </SafeAreaView>
  );
}
