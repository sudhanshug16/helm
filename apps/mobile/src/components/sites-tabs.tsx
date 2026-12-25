import { useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import { sanitizeMeshTabUrl, type DeviceTabSnapshot, type PodTabsSnapshot, type WebApp } from "@helm/protocol";
import { Chip, EmptyState, SectionHeader, useUi } from "./ui";
import { usePolled } from "../lib/helm";
import { useThemeColors } from "../lib/theme";

/** Tabs shown per pod before "Show all". */
const COLLAPSED_TABS = 6;

const OS_LABELS: Record<NonNullable<PodTabsSnapshot["os"]>, string> = {
  macos: "macOS", linux: "Linux", windows: "Windows", android: "Android", ios: "iOS",
};

export function hostLabel(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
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

/** Validated `http(s)` URL to open on the phone (URL-only; credentials in the URL are refused), or `null`. */
export function openableUrl(raw: string): string | null {
  return sanitizeMeshTabUrl(raw);
}

/** Opens a URL in the phone's browser (or the site's own app). Never imports cookies, sessions or logins. */
export async function openOnPhone(raw: string): Promise<void> {
  const url = openableUrl(raw);
  if (!url) throw new Error("Only http(s) links can be opened");
  await Linking.openURL(url);
}

function OpenRow({ title, subtitle, badge, onPress, accessibilityLabel }: {
  title: string; subtitle: string; badge?: string; onPress: () => void; accessibilityLabel: string;
}) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={accessibilityLabel} accessibilityHint="Opens on this phone" onPress={onPress}>
      {({ pressed }) => (
        <View style={[s.spread, { paddingVertical: 9, paddingHorizontal: 4, borderRadius: 10, backgroundColor: pressed ? c.panelAlt : "transparent" }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, fontWeight: "700" }}>{title}</Text>
            <View style={[s.row, { gap: 6 }]}>
              {badge ? <Chip label={badge} tone="violet" selected /> : null}
              <Text numberOfLines={1} style={[s.muted, { flexShrink: 1 }]}>{subtitle}</Text>
            </View>
          </View>
          <Text style={{ color: c.accent, fontWeight: "800", fontSize: 13 }}>Open ↗</Text>
        </View>
      )}
    </Pressable>
  );
}

function tabSubtitle(tab: DeviceTabSnapshot) {
  try {
    const url = new URL(tab.url);
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${url.hostname.replace(/^www\./, "")}${path}`;
  } catch {
    return tab.url;
  }
}

export function SitesAndTabs({ selfPodId, pods, apps, onOpen }: {
  selfPodId?: string;
  pods?: PodTabsSnapshot[];
  apps?: WebApp[];
  onOpen: (url: string) => void;
}) {
  const s = useUi();
  const c = useThemeColors();
  usePolled(() => (pods ?? []).map((pod) => ago(pod.updatedAt)).join());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const appsById = new Map((apps ?? []).map((app) => [app.id, app]));
  const devices = (pods ?? [])
    .map((pod) => ({ ...pod, tabs: pod.tabs.filter((tab) => openableUrl(tab.url)) }))
    .filter((pod) => pod.tabs.length > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const sites = (apps ?? []).filter((app) => openableUrl(app.url)).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  return (
    <View style={{ gap: 12 }}>
      <SectionHeader title="Open on your devices" detail={pods ? `${devices.reduce((sum, pod) => sum + pod.tabs.length, 0)} tabs` : undefined} />
      {pods === undefined ? <Text style={s.muted}>Loading open tabs…</Text> : devices.length === 0 ? (
        <View style={s.panel}>
          <EmptyState icon="⧉" title="No open tabs yet"
            body="Open tabs in Helm Desktop on your Mac or Linux machine will appear here for 1-tap opening." />
        </View>
      ) : devices.map((device) => {
        const open = expanded[device.podId] ?? false;
        const tabs = [...device.tabs].sort((a, b) => Number(b.active ?? false) - Number(a.active ?? false) || Number(b.pinned ?? false) - Number(a.pinned ?? false));
        const shown = open ? tabs : tabs.slice(0, COLLAPSED_TABS);
        return (
          <View key={device.podId} style={[s.panel, { gap: 4, padding: 12 }]}>
            <View style={[s.spread, { paddingHorizontal: 4, paddingBottom: 4 }]}>
              <View style={[s.row, { flexShrink: 1 }]}>
                <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800", flexShrink: 1 }}>{device.podName}</Text>
                {device.os ? <Chip label={OS_LABELS[device.os]} /> : null}
                {selfPodId && device.podId === selfPodId ? <Chip label="Connected" tone="green" selected /> : null}
              </View>
              <Text style={s.muted}>{device.tabs.length} tab{device.tabs.length === 1 ? "" : "s"} · {ago(device.updatedAt)}</Text>
            </View>
            {shown.map((tab) => {
              const site = tab.appId ? appsById.get(tab.appId) : undefined;
              const title = tab.title.trim() || hostLabel(tab.url);
              return (
                <OpenRow key={tab.id} title={title} subtitle={tabSubtitle(tab)} badge={site?.name}
                  accessibilityLabel={`Open ${title} from ${device.podName}`} onPress={() => onOpen(tab.url)} />
              );
            })}
            {tabs.length > COLLAPSED_TABS ? (
              <Pressable accessibilityRole="button" hitSlop={6} onPress={() => setExpanded((now) => ({ ...now, [device.podId]: !open }))}>
                <Text style={{ color: c.accent, fontWeight: "700", fontSize: 13, paddingHorizontal: 4, paddingTop: 4 }}>
                  {open ? "Show fewer" : `Show all ${tabs.length}`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}

      <SectionHeader title="Sites" detail={apps ? `${sites.length}` : undefined} />
      {apps === undefined ? <Text style={s.muted}>Loading Sites…</Text> : sites.length === 0 ? (
        <View style={s.panel}>
          <EmptyState icon="◎" title="No Sites yet" body="Pin Sites like Slack or Linear to Helm Desktop's sidebar and they'll sync here for 1-tap opening." />
        </View>
      ) : (
        <View style={[s.panel, { gap: 2, padding: 12 }]}>
          {sites.map((app) => (
            <OpenRow key={app.id} title={app.icon && !/^https?:|\//.test(app.icon) && app.icon.length <= 4 ? `${app.icon}  ${app.name}` : app.name}
              subtitle={hostLabel(app.url)} accessibilityLabel={`Open ${app.name}`} onPress={() => onOpen(app.url)} />
          ))}
        </View>
      )}
      <Text style={[s.muted, { fontSize: 12, textAlign: "center" }]}>Links open in your phone's browser. Sign-ins and sessions are never copied between devices.</Text>
    </View>
  );
}
