import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { formatComputerFacts, resolveComputerFacts, type DaemonSystemOutput } from "@helm/protocol";
import {
  Button,
  EmptyState,
  ErrorLine,
  Field,
  IconButton,
  Menu,
  Row,
  ScreenHeader,
  Section,
  Sheet,
  StatusDot,
  Text,
  type MenuItem,
  type StatusTone,
} from "../src/components/kit";
import { changePod, usePods, usePolled } from "../src/lib/helm";
import type { SavedPod } from "../src/lib/pod-client";
import { space, useThemeColors } from "../src/lib/theme";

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

const host = (url: string) => url.replace(/^https?:\/\//, "");

export default function PodsScreen() {
  const c = useThemeColors();
  const router = useRouter();
  const { pods, autoFailover, activeUrl, connection, pod } = usePods();
  const online = connection.state === "online";

  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [refreshing, setRefreshing] = useState(false);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ url: "", token: "", name: "" });
  const [formError, setFormError] = useState<unknown>();
  const [podActionTarget, setPodActionTarget] = useState<SavedPod>();

  const [mesh, setMesh] = useState<MeshStatus>();
  const [meshError, setMeshError] = useState<unknown>();
  const [hub, setHub] = useState<HubStatus>();
  const [hubError, setHubError] = useState<unknown>();
  const [hubTest, setHubTest] = useState<HubTest>();
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();

  const uptimeMinutes = usePolled(pod.getUptimeMinutes);
  usePolled(() =>
    [
      ...pods.map((saved) => saved.lastOkAt),
      ...(mesh?.peers ?? []).map((peer) => peer.lastOkAt),
      hub?.lastSyncAt,
      hub?.lastEventPollAt,
    ]
      .map(ago)
      .join(),
  );

  const loadStatus = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    await Promise.all([
      pod.callSystem("mesh.status", {}).then(
        (value) => {
          setMesh(value);
          setMeshError(undefined);
        },
        (failure: unknown) => setMeshError(failure),
      ),
      pod.callSystem("hub.status", {}).then(
        (value) => {
          setHub(value);
          setHubError(undefined);
        },
        (failure: unknown) => setHubError(failure),
      ),
    ]);
  }, [pod]);

  useEffect(() => {
    setMesh(undefined);
    setHub(undefined);
    setHubTest(undefined);
    setDiagnostics(undefined);
  }, [connection.revision]);

  useEffect(() => {
    if (online) void loadStatus();
  }, [connection.revision, loadStatus, online]);

  async function act(key: string, task: () => Promise<unknown>, okNotice?: string) {
    if (busy) return;
    setBusy(key);
    setError(undefined);
    setNotice(undefined);
    try {
      await task();
      if (okNotice) setNotice(okNotice);
    } catch (failure) {
      setError(failure);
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
      setNotice("Computer saved and selected");
      void pod.probePods().catch(() => undefined);
    } catch (failure) {
      setFormError(failure);
    } finally {
      setBusy(undefined);
    }
  }

  const addMenuItems: MenuItem[] = [
    {
      key: "qr",
      label: "Add with QR or link",
      icon: "qr",
      onPress: () => router.push("/join"),
    },
    {
      key: "manual",
      label: "Connect by address",
      icon: "link",
      onPress: () => {
        setFormError(undefined);
        setAdding(true);
      },
    },
  ];

  const podMenuItems: MenuItem[] = podActionTarget
    ? [
        ...(podActionTarget.url !== activeUrl
          ? [
              {
                key: "switch",
                label: "Switch to this computer",
                icon: "computer" as const,
                onPress: () => {
                  const target = podActionTarget;
                  void act(
                    `switch-${target.url}`,
                    () => changePod(() => pod.selectPod(target.url)),
                    `Switched to ${target.name || host(target.url)}`,
                  );
                },
              },
            ]
          : []),
        {
          key: "remove",
          label: "Remove computer",
          icon: "trash" as const,
          destructive: true,
          onPress: () => {
            const target = podActionTarget;
            const isActive = target.url === activeUrl;
            void act(
              `remove-${target.url}`,
              () => (isActive ? changePod(() => pod.removePod(target.url)) : pod.removePod(target.url)),
              "Computer removed",
            );
          },
        },
      ]
    : [];

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
      <ScreenHeader
        title="Computers"
        back
        right={
          <IconButton
            icon="plus"
            accessibilityLabel="Add computer"
            onPress={() => setAddMenuOpen(true)}
          />
        }
      />

      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} />
        }
      >
        {error ? (
          <View style={styles.gutter}>
            <ErrorLine error={error} onDismiss={() => setError(undefined)} />
          </View>
        ) : null}

        {!online && connection.url ? (
          <View style={styles.gutter}>
            <ErrorLine
              error={connection.error || "Computer is offline"}
              onRetry={() => void refresh()}
              retrying={refreshing}
            />
            <Row
              title="Saved chats"
              value="Read offline"
              chevron
              inset={false}
              onPress={() => router.push("/chat")}
            />
          </View>
        ) : null}

        {notice ? (
          <View style={styles.gutter}>
            <Text variant="meta" tone="ok">{notice}</Text>
          </View>
        ) : null}

        <Section
          title="Your computers"
          detail={pods.length ? `${pods.length}` : undefined}
          action={
            pods.length > 0
              ? {
                  label: busy === "probe" ? "Checking…" : "Check all",
                  onPress: () => void act("probe", () => pod.probePods(), "Checked every saved computer"),
                }
              : undefined
          }
        >
          {pods.length === 0 ? (
            <EmptyState
              icon="computer"
              title="No computers yet"
              body="Open Settings › Computers › Add phone on your computer."
              actionLabel="Add with QR or link"
              onAction={() => router.push("/join")}
            />
          ) : (
            pods.map((saved) => {
              const active = saved.url === activeUrl;
              const status: { tone: StatusTone; label: string } = active
                ? online
                  ? { tone: "ok", label: "Online" }
                  : connection.state === "checking"
                    ? { tone: "warn", label: "Connecting" }
                    : { tone: "danger", label: "Offline" }
                : saved.lastError
                  ? { tone: "danger", label: "Unreachable" }
                  : saved.lastOkAt
                    ? { tone: "ok", label: `OK ${ago(saved.lastOkAt)}` }
                    : { tone: "neutral", label: "Not checked" };

              const subtitle = [
                status.label,
                active && connection.health ? `Helm v${connection.health.version}` : undefined,
                host(saved.url),
              ]
                .filter(Boolean)
                .join(" · ");

              const value = active
                ? "Active"
                : saved.lastLatencyMs !== undefined && !saved.lastError
                  ? `${saved.lastLatencyMs} ms`
                  : undefined;

              return (
                <Row
                  key={saved.url}
                  title={saved.name || host(saved.url)}
                  subtitle={subtitle}
                  value={value}
                  leading={<StatusDot tone={status.tone} size={8} />}
                  selected={active}
                  onPress={() => {
                    if (!active) {
                      void act(
                        `switch-${saved.url}`,
                        () => changePod(() => pod.selectPod(saved.url)),
                        `Switched to ${saved.name || host(saved.url)}`,
                      );
                    } else {
                      setPodActionTarget(saved);
                    }
                  }}
                  onLongPress={() => setPodActionTarget(saved)}
                />
              );
            })
          )}

          {pods.length > 0 ? (
            <>
              <Row
                title="Switch automatically when offline"
                trailing={
                  <Switch
                    accessibilityLabel="Switch automatically when offline"
                    value={autoFailover}
                    onValueChange={(enabled) =>
                      void pod.setAutoFailover(enabled).catch((failure: unknown) => setError(failure))
                    }
                    thumbColor={autoFailover ? c.accent : c.muted}
                    trackColor={{ false: c.lineStrong, true: c.accentSoft }}
                  />
                }
              />
              {online ? (
                <Row
                  title="Find other computers"
                  value={busy === "peers" ? "Finding…" : undefined}
                  chevron
                  disabled={busy === "peers"}
                  onPress={() =>
                    void act("peers", async () => {
                      const added = await pod.syncMeshPeers();
                      await pod.probePods();
                      setNotice(
                        added
                          ? `Found ${added} more computer${added === 1 ? "" : "s"}`
                          : "Computers are up to date",
                      );
                    })
                  }
                />
              ) : null}
            </>
          ) : null}
        </Section>

        {online ? (
          <>
            <Section
              title="Other computers"
              detail={mesh ? (mesh.mode === "mesh" ? "Synced" : "Single") : undefined}
              action={
                mesh && mesh.peers.length > 0
                  ? {
                      label: busy === "mesh" ? "Syncing…" : "Sync now",
                      onPress: () =>
                        void act("mesh", async () => {
                          const result = await pod.callSystem("mesh.sync", {});
                          const entries = Object.values(result.results);
                          const failed = entries.filter((entry) => "error" in entry).length;
                          const moved = entries.reduce(
                            (sum, entry) => ("pulled" in entry ? sum + entry.pulled + entry.pushed : sum),
                            0,
                          );
                          await loadStatus();
                          if (failed) throw new Error(`${failed} computer${failed === 1 ? "" : "s"} didn't answer`);
                          setNotice(`Synced · ${moved} update${moved === 1 ? "" : "s"}`);
                        }),
                    }
                  : undefined
              }
            >
              {meshError ? (
                <View style={styles.gutter}>
                  <ErrorLine error={meshError} onRetry={() => void loadStatus()} />
                </View>
              ) : !mesh ? (
                <Row title="Loading…" />
              ) : (
                <>
                  {(() => {
                    const selfFacts = formatComputerFacts(resolveComputerFacts({
                      podId: mesh.podId,
                      pod: mesh.pods.find((item) => item.id === mesh.podId),
                      facts: mesh.computerFacts?.[mesh.podId],
                    }));
                    return (
                      <Row
                        title={mesh.podName}
                        subtitle={selfFacts.summary || host(mesh.advertiseUrl)}
                        value="This one"
                        leading={<StatusDot tone="ok" size={7} />}
                      />
                    );
                  })()}
                  {(() => {
                    const shownIds = new Set<string>([mesh.podId]);
                    const peerItems = mesh.peers.map((peer) => {
                      if (peer.podId) shownIds.add(peer.podId);
                      const podNode = peer.podId ? mesh.pods.find((item) => item.id === peer.podId) : undefined;
                      const facts = peer.podId
                        ? formatComputerFacts(resolveComputerFacts({
                            podId: peer.podId,
                            pod: podNode,
                            facts: mesh.computerFacts?.[peer.podId],
                          }))
                        : undefined;
                      return {
                        key: peer.baseUrl,
                        name: peer.podName ?? host(peer.baseUrl),
                        tone: (peer.lastError ? "danger" : peer.lastOkAt ? "ok" : "neutral") as StatusTone,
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
                        tone: fact.alwaysOn ? "ok" : "neutral",
                        status: fact.alwaysOn
                          ? "Always on"
                          : fact.lastSeenAt
                            ? `Last seen ${ago(fact.lastSeenAt)}`
                            : "Via company",
                        summary: formatted.summary,
                      });
                    }
                    return peerItems.map((item) => (
                      <Row
                        key={item.key}
                        title={item.name}
                        subtitle={[item.status, item.summary].filter(Boolean).join(" · ")}
                        leading={<StatusDot tone={item.tone} size={7} />}
                      />
                    ));
                  })()}
                </>
              )}
            </Section>

            <Section
              title="Company"
              action={
                hub?.configured
                  ? {
                      label: busy === "hub-sync" ? "Syncing…" : "Sync now",
                      onPress: () =>
                        void act("hub-sync", async () => {
                          const result = await pod.callSystem("hub.syncNow", {});
                          setHub(result.status);
                          setNotice("Synced with company");
                        }),
                    }
                  : undefined
              }
            >
              {hubError ? (
                <View style={styles.gutter}>
                  <ErrorLine error={hubError} isHub onRetry={() => void loadStatus()} />
                </View>
              ) : !hub ? (
                <Row title="Loading…" />
              ) : !hub.configured ? (
                <Row title="Not set up" value="Desktop Settings" />
              ) : (
                <>
                  <Row
                    title={hub.identity ? `${hub.identity.name} · ${hub.identity.role}` : "Company server"}
                    subtitle={
                      hub.connected
                        ? `Last synced ${ago(hub.lastSyncAt)}`
                        : hub.identity?.email || "Not answering"
                    }
                    value={hub.connected ? "Connected" : hub.config.enabled ? "Offline" : "Off"}
                    leading={<StatusDot tone={hub.connected ? "ok" : "warn"} size={7} />}
                    onPress={() =>
                      void act("hub-test", async () => setHubTest(await pod.callSystem("hub.test", {})))
                    }
                  />
                  {hub.error && !hub.connected ? (
                    <View style={styles.gutter}>
                      <ErrorLine
                        error={hub.error}
                        isHub
                        onRetry={() =>
                          void act("hub-test", async () => setHubTest(await pod.callSystem("hub.test", {})))
                        }
                      />
                    </View>
                  ) : null}
                  {hubTest ? (
                    <View style={styles.gutter}>
                      {hubTest.ok ? (
                        <Text variant="meta" tone="ok">
                          Company server answered{hubTest.latencyMs !== undefined ? ` · ${hubTest.latencyMs} ms` : ""}
                        </Text>
                      ) : (
                        <ErrorLine error={hubTest.error ?? "Connection failed"} isHub />
                      )}
                    </View>
                  ) : null}
                </>
              )}
            </Section>

            <Section
              title="Health"
              action={{
                label: busy === "diag" ? "Checking…" : diagnostics ? "Check again" : "Check health",
                onPress: () =>
                  void act("diag", async () => setDiagnostics(await pod.callSystem("system.diagnostics", {}))),
              }}
            >
              {connection.health ? (
                <Row
                  title={`Helm v${connection.health.version}`}
                  subtitle={`up ${Math.floor(uptimeMinutes / 60)}h ${uptimeMinutes % 60}m`}
                  value={diagnostics ? (diagnostics.ok ? "Healthy" : `${diagnostics.issues.length} issue${diagnostics.issues.length === 1 ? "" : "s"}`) : undefined}
                  leading={
                    <StatusDot
                      tone={diagnostics ? (diagnostics.ok ? "ok" : "warn") : "ok"}
                      size={7}
                    />
                  }
                />
              ) : null}
              {diagnostics?.issues.map((issue, index) => (
                <Row
                  key={`${issue.kind}-${index}`}
                  title={issue.message}
                  subtitle={[issue.target, issue.cause].filter(Boolean).join(" · ") || undefined}
                  leading={
                    <StatusDot
                      tone={issue.kind === "failed_run" || issue.kind === "connector_unavailable" ? "danger" : "warn"}
                      size={7}
                    />
                  }
                />
              ))}
            </Section>
          </>
        ) : null}
      </ScrollView>

      <Menu
        open={addMenuOpen}
        onClose={() => setAddMenuOpen(false)}
        title="Add computer"
        items={addMenuItems}
      />

      <Menu
        open={Boolean(podActionTarget)}
        onClose={() => setPodActionTarget(undefined)}
        title={podActionTarget ? podActionTarget.name || host(podActionTarget.url) : undefined}
        items={podMenuItems}
      />

      <Sheet
        open={adding}
        onClose={() => setAdding(false)}
        title="Connect by address"
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" onPress={() => setAdding(false)} />
            <Button
              tone="primary"
              label="Connect"
              loading={busy === "add"}
              disabled={!form.url.trim() || !form.token.trim()}
              onPress={() => void addPod()}
            />
          </View>
        }
      >
        <Field
          label="Computer address"
          placeholder="http://100.64.0.10:4242"
          value={form.url}
          onChangeText={(url) => setForm((now) => ({ ...now, url }))}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Field
          label="Access token"
          placeholder="Token from Helm"
          value={form.token}
          onChangeText={(token) => setForm((now) => ({ ...now, token }))}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Field
          label="Name (optional)"
          placeholder="e.g. Home Mac"
          value={form.name}
          onChangeText={(name) => setForm((now) => ({ ...now, name }))}
          maxLength={80}
        />
        {formError ? <ErrorLine error={formError} onDismiss={() => setFormError(undefined)} /> : null}
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    paddingTop: space.xs,
    paddingBottom: space.xxl,
    gap: space.lg,
  },
  gutter: {
    paddingHorizontal: space.gutter,
  },
  sheetActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
