import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import {
  cleanDeviceName,
  formatComputerFacts,
  mergePhoneDevices,
  resolveComputerFacts,
  type ComputerFacts,
  type DaemonSystemOutput,
  type HubDevice,
  type MeshPeerState,
  type OtherSignIn,
  type PairedDevice,
  type PodNode,
  type UnifiedPhone,
} from "@helm/protocol";
import {
  Button,
  EmptyState,
  ErrorLine,
  Field,
  Icon,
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
import { unsentDeleteWarning } from "../src/lib/company-data";
import { changePod, outbox, usePods, usePolled } from "../src/lib/helm";
import type { SavedPod } from "../src/lib/pod-client";
import { usePreventScreenCapture } from "../src/lib/screen-security";
import { space, useThemeColors } from "../src/lib/theme";

type MeshStatus = DaemonSystemOutput<"mesh.status">;
type HubDevicesResult = DaemonSystemOutput<"hub.devices.list">;
type Diagnostics = DaemonSystemOutput<"system.diagnostics">;

interface UnifiedComputerRow {
  key: string;
  podId?: string;
  name: string;
  active: boolean;
  alwaysOn: boolean;
  online: boolean;
  tone: StatusTone;
  statusLabel: string;
  address?: string;
  versionText?: string;
  aiText?: string;
  browserText?: string;
  summary?: string;
  saved?: SavedPod;
  peer?: MeshPeerState;
  podNode?: PodNode;
}

function ago(iso?: string | null) {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return iso;
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

function normalizeUrl(url?: string | null): string {
  if (!url) return "";
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

const host = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/+$/, "");

function formatUptime(minutes: number): string {
  if (minutes < 60) return `up ${minutes}m`;
  return `up ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Deduplicate every known computer across saved phone connections, mesh pods, synced peers,
 * and replicated cloud/company facts so each computer appears exactly once.
 */
function buildUnifiedComputers(input: {
  savedPods: readonly SavedPod[];
  activeUrl: string;
  online: boolean;
  connectionState: string;
  healthPodId?: string;
  healthVersion?: string;
  mesh?: MeshStatus;
}): UnifiedComputerRow[] {
  const { savedPods, activeUrl, online, connectionState, healthPodId, healthVersion, mesh } = input;
  const rows: UnifiedComputerRow[] = [];
  const usedPodIds = new Set<string>();
  const usedUrls = new Set<string>();

  const selfPodId = mesh?.podId ?? healthPodId;
  const meshPods = mesh?.pods ?? [];
  const meshPeers = mesh?.peers ?? [];
  const meshFacts = mesh?.computerFacts ?? {};

  const matchMeshPod = (saved: SavedPod, isActive: boolean): PodNode | undefined => {
    if (isActive && selfPodId) {
      const bySelf = meshPods.find((p) => p.id === selfPodId);
      if (bySelf) return bySelf;
    }
    const norm = normalizeUrl(saved.url);
    return meshPods.find(
      (p) =>
        normalizeUrl(p.baseUrl) === norm ||
        (p.tailscaleIp && host(saved.url).startsWith(p.tailscaleIp)),
    );
  };

  const matchPeer = (saved: SavedPod, podId?: string): MeshPeerState | undefined => {
    if (podId) {
      const byId = meshPeers.find((p) => p.podId === podId);
      if (byId) return byId;
    }
    const norm = normalizeUrl(saved.url);
    return meshPeers.find((p) => normalizeUrl(p.baseUrl) === norm);
  };

  // 1. Saved computers on this phone (active computer first).
  const orderedSaved = [...savedPods].sort((a, b) => Number(b.url === activeUrl) - Number(a.url === activeUrl));
  for (const saved of orderedSaved) {
    const active = saved.url === activeUrl;
    const podNode = matchMeshPod(saved, active);
    const podId = active ? (selfPodId ?? podNode?.id) : podNode?.id;
    const peer = active ? undefined : matchPeer(saved, podId);
    const fact: ComputerFacts | undefined = podId ? meshFacts[podId] : undefined;

    if (podId) usedPodIds.add(podId);
    usedUrls.add(normalizeUrl(saved.url));
    if (active && mesh?.advertiseUrl) usedUrls.add(normalizeUrl(mesh.advertiseUrl));
    if (podNode?.baseUrl) usedUrls.add(normalizeUrl(podNode.baseUrl));
    if (peer?.baseUrl) usedUrls.add(normalizeUrl(peer.baseUrl));

    const resolved = podId
      ? resolveComputerFacts({
          podId,
          pod: podNode,
          facts: fact,
          updateVersion: active ? healthVersion : undefined,
        })
      : undefined;
    const formatted = formatComputerFacts(resolved);

    const alwaysOn = Boolean(resolved?.alwaysOn);
    const isOnline = active ? online : Boolean(!saved.lastError && (podNode?.status === "online" || saved.lastOkAt));
    const tone: StatusTone = active
      ? online
        ? "ok"
        : connectionState === "checking"
          ? "warn"
          : "danger"
      : saved.lastError
        ? "danger"
        : saved.lastOkAt
          ? "ok"
          : "neutral";

    const statusLabel = active
      ? online
        ? "Online"
        : connectionState === "checking"
          ? "Connecting"
          : "Offline"
      : saved.lastError
        ? "Offline"
        : saved.lastOkAt
          ? `OK ${ago(saved.lastOkAt)}`
          : "Not checked";

    const name =
      (active ? mesh?.podName : undefined) ||
      saved.name ||
      podNode?.name ||
      fact?.podName ||
      (alwaysOn ? "Cloud computer" : host(saved.url));

    rows.push({
      key: podId ?? `saved:${saved.url}`,
      podId,
      name,
      active,
      alwaysOn,
      online: isOnline,
      tone,
      statusLabel,
      address: host(saved.url),
      versionText: formatted.versionText ?? (active && healthVersion ? `v${healthVersion}` : undefined),
      aiText: formatted.aiText,
      browserText: formatted.browserText,
      summary: formatted.summary,
      saved,
      peer,
      podNode,
    });
  }

  // 2. Other computers known via mesh.pods (not already matched to a saved connection).
  for (const podNode of meshPods) {
    if (usedPodIds.has(podNode.id)) continue;
    if (podNode.baseUrl && usedUrls.has(normalizeUrl(podNode.baseUrl))) {
      usedPodIds.add(podNode.id);
      continue;
    }
    usedPodIds.add(podNode.id);
    if (podNode.baseUrl) usedUrls.add(normalizeUrl(podNode.baseUrl));
    const peer = meshPeers.find((p) => p.podId === podNode.id || (podNode.baseUrl && normalizeUrl(p.baseUrl) === normalizeUrl(podNode.baseUrl)));
    if (peer?.baseUrl) usedUrls.add(normalizeUrl(peer.baseUrl));
    const fact = meshFacts[podNode.id];
    const resolved = resolveComputerFacts({ podId: podNode.id, pod: podNode, facts: fact });
    const formatted = formatComputerFacts(resolved);
    const alwaysOn = Boolean(resolved.alwaysOn);
    const isOnline = podNode.status === "online";
    const lastSeen = peer?.lastOkAt ?? podNode.lastHeartbeatAt ?? fact?.lastSeenAt;
    rows.push({
      key: podNode.id,
      podId: podNode.id,
      name: podNode.name || fact?.podName || (alwaysOn ? "Cloud computer" : podNode.id),
      active: false,
      alwaysOn,
      online: isOnline,
      tone: isOnline ? "ok" : podNode.status === "degraded" ? "warn" : "neutral",
      statusLabel: isOnline ? "Online" : lastSeen ? `Last seen ${ago(lastSeen)}` : "Offline",
      address: podNode.tailscaleIp ? `Tailscale ${podNode.tailscaleIp}` : podNode.baseUrl ? host(podNode.baseUrl) : undefined,
      versionText: formatted.versionText,
      aiText: formatted.aiText,
      browserText: formatted.browserText,
      summary: formatted.summary,
      peer,
      podNode,
    });
  }

  // 3. Remaining synced peers not in mesh.pods.
  for (const peer of meshPeers) {
    if (peer.podId && usedPodIds.has(peer.podId)) continue;
    if (usedUrls.has(normalizeUrl(peer.baseUrl))) continue;
    if (peer.podId) usedPodIds.add(peer.podId);
    usedUrls.add(normalizeUrl(peer.baseUrl));
    const fact = peer.podId ? meshFacts[peer.podId] : undefined;
    const resolved = peer.podId ? resolveComputerFacts({ podId: peer.podId, facts: fact }) : undefined;
    const formatted = formatComputerFacts(resolved);
    const alwaysOn = Boolean(resolved?.alwaysOn);
    rows.push({
      key: peer.podId ?? peer.baseUrl,
      podId: peer.podId,
      name: peer.podName ?? fact?.podName ?? (alwaysOn ? "Cloud computer" : host(peer.baseUrl)),
      active: false,
      alwaysOn,
      online: false,
      tone: peer.lastError ? "danger" : peer.lastOkAt ? "ok" : "neutral",
      statusLabel: peer.lastError ? "Not answering" : peer.lastOkAt ? `Last seen ${ago(peer.lastOkAt)}` : "Connecting",
      address: host(peer.baseUrl),
      versionText: formatted.versionText,
      aiText: formatted.aiText,
      browserText: formatted.browserText,
      summary: formatted.summary,
      peer,
    });
  }

  // 4. Remaining cloud / company computers from replicated facts.
  for (const [podId, fact] of Object.entries(meshFacts)) {
    if (usedPodIds.has(podId)) continue;
    usedPodIds.add(podId);
    const resolved = resolveComputerFacts({ podId, facts: fact });
    const formatted = formatComputerFacts(resolved);
    const alwaysOn = Boolean(resolved.alwaysOn);
    rows.push({
      key: podId,
      podId,
      name: fact.podName || (alwaysOn ? "Cloud computer" : podId),
      active: false,
      alwaysOn,
      online: alwaysOn,
      tone: alwaysOn ? "ok" : "neutral",
      statusLabel: alwaysOn ? "Always on" : fact.lastSeenAt ? `Last seen ${ago(fact.lastSeenAt)}` : "Offline",
      versionText: formatted.versionText,
      aiText: formatted.aiText,
      browserText: formatted.browserText,
      summary: formatted.summary,
    });
  }

  return rows;
}

export default function PodsScreen() {
  const c = useThemeColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { pods, autoFailover, activeUrl, connection, pod } = usePods();
  const online = connection.state === "online";

  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [refreshing, setRefreshing] = useState(false);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  usePreventScreenCapture(adding);
  const [form, setForm] = useState({ url: "", token: "", name: "" });
  const [formError, setFormError] = useState<unknown>();

  const [selectedComputerKey, setSelectedComputerKey] = useState<string>();
  const [pendingRemove, setPendingRemove] = useState<{ saved: SavedPod; isActive: boolean; unsentCount: number }>();
  const [selectedPhone, setSelectedPhone] = useState<UnifiedPhone>();
  const [renamingPhone, setRenamingPhone] = useState<{ phone: UnifiedPhone; name: string }>();
  const [selectedOther, setSelectedOther] = useState<OtherSignIn>();

  const [mesh, setMesh] = useState<MeshStatus>();
  const [meshError, setMeshError] = useState<unknown>();
  const [directDevices, setDirectDevices] = useState<PairedDevice[]>([]);
  const [hubDevices, setHubDevices] = useState<HubDevicesResult>();
  const [hubDevicesError, setHubDevicesError] = useState<unknown>();
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();

  const uptimeMinutes = usePolled(pod.getUptimeMinutes);
  const agoTick = usePolled(() =>
    [
      ...pods.map((saved) => saved.lastOkAt),
      ...(mesh?.peers ?? []).map((peer) => peer.lastOkAt),
      ...directDevices.map((d) => d.lastUsedAt),
      ...(hubDevices?.devices ?? []).map((d) => d.lastUsedAt),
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
      pod.callSystem("mesh.devices.list", {}).then(
        (value) => {
          if (Array.isArray(value?.devices)) setDirectDevices(value.devices);
        },
        () => undefined,
      ),
      pod.callSystem("hub.devices.list", {}).then(
        (value) => {
          setHubDevices(value);
          setHubDevicesError(value?.error ? new Error(value.error) : undefined);
        },
        () => {
          setHubDevices(undefined);
          setHubDevicesError(undefined);
        },
      ),
    ]);
  }, [pod]);

  useEffect(() => {
    setMesh(undefined);
    setDirectDevices([]);
    setHubDevices(undefined);
    setHubDevicesError(undefined);
    setDiagnostics(undefined);
  }, [connection.revision]);

  useEffect(() => {
    if (online) void loadStatus();
  }, [connection.revision, loadStatus, online]);

  const computers = useMemo(() => {
    void agoTick;
    return buildUnifiedComputers({
      savedPods: pods,
      activeUrl,
      online,
      connectionState: connection.state,
      healthPodId: connection.health?.podId,
      healthVersion: connection.health?.version,
      mesh,
    });
  }, [activeUrl, agoTick, connection.health?.podId, connection.health?.version, connection.state, mesh, online, pods]);

  const selectedComputer = useMemo(
    () => computers.find((item) => item.key === selectedComputerKey),
    [computers, selectedComputerKey],
  );

  const { phones, otherSignIns } = useMemo(() => {
    const podNames: Record<string, string> = {};
    const computerPodIds: string[] = [];
    let hasCloudPod = false;
    for (const row of computers) {
      if (row.podId) {
        computerPodIds.push(row.podId);
        podNames[row.podId] = row.name;
      }
      if (row.alwaysOn) hasCloudPod = true;
    }
    const selfRow = computers.find((r) => r.active);
    return mergePhoneDevices({
      directDevices,
      hubDevices: (hubDevices?.devices ?? []) as HubDevice[],
      hubHost: hubDevices?.hubHost,
      podNames,
      selfPodId: mesh?.podId ?? connection.health?.podId,
      selfPodName: mesh?.podName ?? selfRow?.name,
      computerPodIds,
      hasCloudPod,
    });
  }, [computers, connection.health?.podId, directDevices, hubDevices, mesh?.podId, mesh?.podName]);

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

  async function signOutPhone(phone: UnifiedPhone) {
    setSelectedPhone(undefined);
    await act(`phone-signout-${phone.key}`, async () => {
      const pendingComputers: string[] = [];
      const rotatedLegacyPods = new Set<string>();
      for (const way of phone.ways) {
        if (way.pendingRemoval) continue;
        if (way.kind === "hub") {
          await pod.callSystem("hub.devices.signOut", { id: way.id });
        } else {
          if (way.legacyFullAccess && way.podId) {
            if (rotatedLegacyPods.has(way.podId)) continue;
            rotatedLegacyPods.add(way.podId);
          }
          const res = await pod.callSystem("mesh.devices.remove", { id: way.id });
          if (Array.isArray(res.devices)) setDirectDevices(res.devices);
          if (res.pending) pendingComputers.push(way.through);
        }
      }
      await loadStatus();
      setNotice(
        pendingComputers.length > 0
          ? `${phone.name} will sign out when ${[...new Set(pendingComputers)].join(", ")} is back`
          : `Signed out ${phone.name}`,
      );
    });
  }

  async function savePhoneRename() {
    if (!renamingPhone) return;
    const { phone, name } = renamingPhone;
    const nextName = cleanDeviceName(name);
    setRenamingPhone(undefined);
    if (!nextName || nextName === phone.name) return;
    await act(`phone-rename-${phone.key}`, async () => {
      for (const way of phone.ways) {
        if (way.kind === "hub") {
          await pod.callSystem("hub.devices.rename", { id: way.id, label: nextName });
        } else if (!way.legacyFullAccess) {
          await pod.callSystem("mesh.devices.rename", { id: way.id, name: nextName });
        }
      }
      await loadStatus();
      setNotice(`Renamed to ${nextName}`);
    });
  }

  async function signOutOther(item: OtherSignIn) {
    setSelectedOther(undefined);
    await act(`other-signout-${item.id}`, async () => {
      await pod.callSystem("hub.devices.signOut", { id: item.id });
      await loadStatus();
      setNotice(`Signed out ${item.label}`);
    });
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

  const phoneMenuItems: MenuItem[] = selectedPhone
    ? [
        ...(selectedPhone.ways.some((w) => !w.legacyFullAccess)
          ? [
              {
                key: "rename",
                label: "Rename phone",
                icon: "edit" as const,
                onPress: () => {
                  const target = selectedPhone;
                  setSelectedPhone(undefined);
                  setRenamingPhone({ phone: target, name: target.name });
                },
              },
            ]
          : []),
        {
          key: "signout",
          label: "Sign out",
          icon: "trash" as const,
          destructive: true,
          onPress: () => void signOutPhone(selectedPhone),
        },
      ]
    : [];

  const otherMenuItems: MenuItem[] = selectedOther
    ? [
        {
          key: "signout",
          label: "Sign out",
          icon: "trash" as const,
          destructive: true,
          onPress: () => void signOutOther(selectedOther),
        },
      ]
    : [];

  const hasPeers = Boolean(mesh && mesh.peers.length > 0);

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
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: space.xxl + insets.bottom },
        ]}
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
          title="Computers"
          detail={computers.length ? `${computers.length}` : undefined}
          action={
            hasPeers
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
              : pods.length > 0
                ? {
                    label: busy === "probe" ? "Checking…" : "Check all",
                    onPress: () => void act("probe", () => pod.probePods(), "Checked every saved computer"),
                  }
                : undefined
          }
        >
          {computers.length === 0 ? (
            <EmptyState
              icon="computer"
              title="No computers yet"
              body="Open Settings › Computers › Add phone on your computer."
              actionLabel="Add with QR or link"
              onAction={() => router.push("/join")}
            />
          ) : (
            computers.map((item) => {
              const subtitleParts = [
                item.alwaysOn && item.statusLabel !== "Always on" ? "Always on" : undefined,
                item.statusLabel,
                item.aiText,
                item.browserText,
              ].filter(Boolean);

              const value = item.active
                ? "In use"
                : item.saved?.lastLatencyMs !== undefined && !item.saved.lastError
                  ? `${item.saved.lastLatencyMs} ms`
                  : undefined;

              return (
                <Row
                  key={item.key}
                  title={item.name}
                  subtitle={subtitleParts.join(" · ") || item.address}
                  value={value}
                  leading={<StatusDot tone={item.tone} size={8} />}
                  selected={item.active}
                  chevron
                  onPress={() => setSelectedComputerKey(item.key)}
                />
              );
            })
          )}

          {meshError && online ? (
            <View style={styles.gutter}>
              <ErrorLine error={meshError} onRetry={() => void loadStatus()} />
            </View>
          ) : null}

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
                      await loadStatus();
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

        {online && (phones.length > 0 || hubDevicesError) ? (
          <Section title="Phones" detail={phones.length ? `${phones.length}` : undefined}>
            {hubDevicesError ? (
              <View style={styles.gutter}>
                <ErrorLine error={hubDevicesError} isHub onRetry={() => void loadStatus()} />
              </View>
            ) : null}
            {phones.map((phone) => {
              const waysText = phone.ways.map((way) => `through ${way.through}`).join(" · ");
              const lastSeen = phone.lastUsedAt ? `Last used ${ago(phone.lastUsedAt)}` : "Paired";
              const subtitle = [
                waysText,
                lastSeen,
                phone.pendingComputers.length > 0
                  ? `Will sign out when ${phone.pendingComputers.join(", ")} is back`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <Row
                  key={phone.key}
                  title={phone.name}
                  subtitle={subtitle}
                  value={phone.legacyFullAccess ? "Pair again" : undefined}
                  leading={<Icon name="phone" size={18} color={c.muted} />}
                  chevron
                  onPress={() => setSelectedPhone(phone)}
                />
              );
            })}
          </Section>
        ) : null}

        {online && otherSignIns.length > 0 ? (
          <Section title="Other sign-ins" detail={`${otherSignIns.length}`}>
            {otherSignIns.map((item) => {
              const lastSeen = item.lastUsedAt ? `Last used ${ago(item.lastUsedAt)}` : "Never used";
              return (
                <Row
                  key={item.id}
                  title={item.label}
                  subtitle={`through ${item.through} · ${lastSeen}`}
                  chevron
                  onPress={() => setSelectedOther(item)}
                />
              );
            })}
          </Section>
        ) : null}
      </ScrollView>

      <Sheet
        open={Boolean(selectedComputer)}
        onClose={() => setSelectedComputerKey(undefined)}
        title={selectedComputer?.name}
        footer={
          selectedComputer ? (
            <View style={styles.sheetActions}>
              {selectedComputer.saved && !selectedComputer.active ? (
                <Button
                  label="Use this computer"
                  tone="primary"
                  loading={busy === `switch-${selectedComputer.saved.url}`}
                  onPress={() => {
                    const saved = selectedComputer.saved!;
                    setSelectedComputerKey(undefined);
                    void act(
                      `switch-${saved.url}`,
                      () => changePod(() => pod.selectPod(saved.url)),
                      `Switched to ${selectedComputer.name}`,
                    );
                  }}
                />
              ) : null}
              {selectedComputer.active && online ? (
                <Button
                  label={busy === "diag" ? "Checking…" : diagnostics ? "Check health again" : "Check health"}
                  tone="ghost"
                  disabled={busy === "diag"}
                  onPress={() =>
                    void act("diag", async () => setDiagnostics(await pod.callSystem("system.diagnostics", {})))
                  }
                />
              ) : null}
              {selectedComputer.saved ? (
                <Button
                  label="Remove"
                  tone="danger"
                  disabled={Boolean(busy)}
                  onPress={() => {
                    const saved = selectedComputer.saved!;
                    const isActive = selectedComputer.active;
                    const meshKey = pod.meshKey(saved.url);
                    const hasOtherInMesh = pods.some((entry) => entry.url !== saved.url && pod.meshKey(entry.url) === meshKey);
                    const unsentCount = hasOtherInMesh ? 0 : outbox.getEntriesForMesh(meshKey).length;
                    setSelectedComputerKey(undefined);
                    if (unsentCount > 0) {
                      setPendingRemove({ saved, isActive, unsentCount });
                      return;
                    }
                    void act(
                      `remove-${saved.url}`,
                      () => (isActive ? changePod(() => pod.removePod(saved.url)) : pod.removePod(saved.url)),
                      "Computer removed",
                    );
                  }}
                />
              ) : null}
            </View>
          ) : undefined
        }
      >
        {selectedComputer ? (
          <View style={styles.detailRows}>
            <Row
              title="Status"
              value={selectedComputer.alwaysOn ? `${selectedComputer.statusLabel} · Always on` : selectedComputer.statusLabel}
              leading={<StatusDot tone={selectedComputer.tone} size={8} />}
              inset={false}
            />
            {selectedComputer.versionText ? (
              <Row title="Version" value={selectedComputer.versionText} inset={false} />
            ) : null}
            {selectedComputer.aiText !== undefined ? (
              <Row title="AI" value={selectedComputer.aiText} inset={false} />
            ) : null}
            {selectedComputer.browserText !== undefined ? (
              <Row title="Browser" value={selectedComputer.browserText} inset={false} />
            ) : null}
            {selectedComputer.address ? (
              <Row title="Address" value={selectedComputer.address} inset={false} />
            ) : null}
            {selectedComputer.active && online && connection.health ? (
              <Row
                title="Health"
                subtitle={formatUptime(uptimeMinutes)}
                value={
                  diagnostics
                    ? diagnostics.ok
                      ? "Healthy"
                      : `${diagnostics.issues.length} issue${diagnostics.issues.length === 1 ? "" : "s"}`
                    : "Online"
                }
                leading={
                  <StatusDot
                    tone={diagnostics ? (diagnostics.ok ? "ok" : "warn") : "ok"}
                    size={7}
                  />
                }
                inset={false}
              />
            ) : null}
            {selectedComputer.active && diagnostics?.issues.length ? (
              diagnostics.issues.map((issue, index) => (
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
                  inset={false}
                />
              ))
            ) : null}
          </View>
        ) : null}
      </Sheet>

      <Menu
        open={addMenuOpen}
        onClose={() => setAddMenuOpen(false)}
        title="Add computer"
        items={addMenuItems}
      />

      <Menu
        open={Boolean(selectedPhone)}
        onClose={() => setSelectedPhone(undefined)}
        title={selectedPhone?.name}
        items={phoneMenuItems}
      />

      <Menu
        open={Boolean(selectedOther)}
        onClose={() => setSelectedOther(undefined)}
        title={selectedOther?.label}
        items={otherMenuItems}
      />

      <Sheet
        open={Boolean(renamingPhone)}
        onClose={() => setRenamingPhone(undefined)}
        title="Rename phone"
        scrollable={false}
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" onPress={() => setRenamingPhone(undefined)} />
            <Button
              label="Save"
              tone="primary"
              disabled={!renamingPhone?.name.trim()}
              onPress={() => void savePhoneRename()}
            />
          </View>
        }
      >
        <Field
          label="Name"
          value={renamingPhone?.name ?? ""}
          onChangeText={(name) => setRenamingPhone((cur) => (cur ? { ...cur, name } : cur))}
          maxLength={80}
          autoFocus
        />
      </Sheet>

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

      <Sheet
        open={Boolean(pendingRemove)}
        onClose={() => setPendingRemove(undefined)}
        title="Remove computer?"
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" disabled={Boolean(busy)} onPress={() => setPendingRemove(undefined)} />
            <Button
              label="Remove"
              tone="danger"
              loading={Boolean(pendingRemove && busy === `remove-${pendingRemove.saved.url}`)}
              onPress={() => {
                if (!pendingRemove) return;
                const { saved, isActive } = pendingRemove;
                setPendingRemove(undefined);
                void act(
                  `remove-${saved.url}`,
                  () => (isActive ? changePod(() => pod.removePod(saved.url)) : pod.removePod(saved.url)),
                  "Computer removed",
                );
              }}
            />
          </View>
        }
      >
        <Text variant="body" tone="muted">
          {pendingRemove ? unsentDeleteWarning(pendingRemove.unsentCount) : ""}
        </Text>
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
  detailRows: {
    gap: space.xxs,
  },
  sheetActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
