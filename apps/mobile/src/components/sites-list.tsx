import { Linking, StyleSheet, View } from "react-native";
import { safeWebUrl, type WebApp } from "@helm/protocol";
import { DelayedSpinner, EmptyState, Icon, Row, Section, Text } from "./kit";
import { space, useThemeColors } from "../lib/theme";

function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Opens a URL in the phone's browser (or the site's own app). Never imports cookies, sessions or logins. */
export async function openOnPhone(raw: string): Promise<void> {
  const url = safeWebUrl(raw);
  if (!url) throw new Error("Only http(s) links can be opened");
  await Linking.openURL(url);
}

export function SitesList({ apps, onOpen }: { apps?: WebApp[]; onOpen: (url: string) => void }) {
  const c = useThemeColors();
  const sites = (apps ?? [])
    .filter((app) => safeWebUrl(app.url))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  if (apps === undefined) {
    return <DelayedSpinner label="Loading sites…" />;
  }

  if (sites.length === 0) {
    return (
      <EmptyState
        icon="globe"
        title="No sites yet"
        body="Sites saved in Helm, like Slack or Linear, appear here for one-tap opening."
      />
    );
  }

  return (
    <View style={styles.wrap}>
      <Section title="Sites" detail={String(sites.length)}>
        {sites.map((app) => {
          const title =
            app.icon && !/^https?:|\//.test(app.icon) && app.icon.length <= 4
              ? `${app.icon}  ${app.name}`
              : app.name;
          return (
            <Row
              key={app.id}
              title={title}
              subtitle={hostLabel(app.url)}
              subtitleLines={1}
              accessibilityLabel={`Open ${app.name}`}
              accessibilityHint="Opens on this phone"
              trailing={<Icon name="external-link" size={16} color={c.subtle} />}
              onPress={() => onOpen(app.url)}
            />
          );
        })}
      </Section>
      <Text variant="caption" tone="subtle" align="center" style={styles.note}>
        Links open in your phone&apos;s browser. Sign-ins and sessions are never copied between devices.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: space.md,
  },
  note: {
    paddingHorizontal: space.lg,
  },
});
