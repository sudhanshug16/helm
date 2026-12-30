import { Linking, Pressable, Text, View } from "react-native";
import { safeWebUrl, type WebApp } from "@helm/protocol";
import { EmptyState, SectionHeader, useUi } from "./ui";
import { useThemeColors } from "../lib/theme";

function hostLabel(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}

/** Opens a URL in the phone's browser (or the site's own app). Never imports cookies, sessions or logins. */
export async function openOnPhone(raw: string): Promise<void> {
  const url = safeWebUrl(raw);
  if (!url) throw new Error("Only http(s) links can be opened");
  await Linking.openURL(url);
}

function OpenRow({ title, subtitle, onPress, accessibilityLabel }: {
  title: string; subtitle: string; onPress: () => void; accessibilityLabel: string;
}) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={accessibilityLabel} accessibilityHint="Opens on this phone" onPress={onPress}>
      {({ pressed }) => (
        <View style={[s.spread, { paddingVertical: 9, paddingHorizontal: 4, borderRadius: 10, backgroundColor: pressed ? c.panelAlt : "transparent" }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, fontWeight: "700" }}>{title}</Text>
            <Text numberOfLines={1} style={s.muted}>{subtitle}</Text>
          </View>
          <Text style={{ color: c.accent, fontWeight: "800", fontSize: 13 }}>Open ↗</Text>
        </View>
      )}
    </Pressable>
  );
}

export function SitesList({ apps, onOpen }: { apps?: WebApp[]; onOpen: (url: string) => void }) {
  const s = useUi();
  const sites = (apps ?? []).filter((app) => safeWebUrl(app.url)).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  return (
    <View style={{ gap: 12 }}>
      <SectionHeader title="Sites" detail={apps ? `${sites.length}` : undefined} />
      {apps === undefined ? <Text style={s.muted}>Loading Sites…</Text> : sites.length === 0 ? (
        <View style={s.panel}>
          <EmptyState icon="◎" title="No Sites yet" body="Sites saved in Helm, like Slack or Linear, appear here for 1-tap opening." />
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
