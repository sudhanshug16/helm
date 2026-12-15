import { Tabs } from "expo-router";
import { View } from "react-native";
import { useBadges } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

type TabKind = "inbox" | "board" | "chat" | "apps" | "device";

const tabs: { name: TabKind; title: string }[] = [
  { name: "inbox", title: "Inbox" },
  { name: "board", title: "Board" },
  { name: "chat", title: "Chat" },
  { name: "apps", title: "Apps" },
  { name: "device", title: "Helm" },
];

/** Crisp geometric tab glyphs drawn with plain Views (no icon font, no blurry unicode). */
function TabIcon({ kind, color, focused }: { kind: TabKind; color: string; focused: boolean }) {
  const stroke = focused ? 2.2 : 1.8;
  const box = 22;
  switch (kind) {
    case "inbox":
      // Tray: rounded box with a shelf and a center notch.
      return (
        <View style={{ width: box, height: box, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 20, height: 16, borderWidth: stroke, borderColor: color, borderRadius: 4, justifyContent: "flex-end", overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "flex-end", height: 7 }}>
              <View style={{ flex: 1, height: stroke, backgroundColor: color, marginBottom: 5 }} />
              <View style={{ width: 7, height: 5 + stroke, borderLeftWidth: stroke, borderRightWidth: stroke, borderBottomWidth: stroke, borderColor: color, borderBottomLeftRadius: 2, borderBottomRightRadius: 2, marginBottom: 2 }} />
              <View style={{ flex: 1, height: stroke, backgroundColor: color, marginBottom: 5 }} />
            </View>
          </View>
        </View>
      );
    case "board":
      // Kanban: three columns of different heights.
      return (
        <View style={{ width: box, height: box, flexDirection: "row", alignItems: "flex-start", justifyContent: "center", gap: 3, paddingTop: 3 }}>
          {[15, 10, 13].map((height, index) => (
            <View key={index} style={{ width: 5, height, borderRadius: 1.5, borderWidth: stroke, borderColor: color, backgroundColor: focused && index === 0 ? color : "transparent" }} />
          ))}
        </View>
      );
    case "chat":
      // Speech bubble with a tail.
      return (
        <View style={{ width: box, height: box, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 20, height: 14, borderWidth: stroke, borderColor: color, borderRadius: 6, marginTop: -3, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 2.5 }}>
            {[0, 1, 2].map((dot) => <View key={dot} style={{ width: 2.5, height: 2.5, borderRadius: 1.25, backgroundColor: color }} />)}
          </View>
          <View style={{ position: "absolute", left: 5, bottom: 2, width: 6, height: 6, borderLeftWidth: stroke, borderBottomWidth: stroke, borderColor: color, transform: [{ skewY: "-30deg" }] }} />
        </View>
      );
    case "apps":
      // 2×2 grid.
      return (
        <View style={{ width: box, height: box, flexDirection: "row", flexWrap: "wrap", alignContent: "center", justifyContent: "center", gap: 3 }}>
          {[0, 1, 2, 3].map((cell) => (
            <View key={cell} style={{ width: 8, height: 8, borderRadius: 2.5, borderWidth: stroke, borderColor: color, backgroundColor: focused && cell === 0 ? color : "transparent" }} />
          ))}
        </View>
      );
    case "device":
      // Compass: ring, needle and hub.
      return (
        <View style={{ width: box, height: box, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 20, height: 20, borderRadius: 10, borderWidth: stroke, borderColor: color, alignItems: "center", justifyContent: "center" }}>
            <View style={{ position: "absolute", width: stroke + 0.6, height: 12, borderRadius: 1, backgroundColor: color, transform: [{ rotate: "45deg" }] }} />
            <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: color }} />
          </View>
        </View>
      );
  }
}

export default function TabsLayout() {
  const c = useThemeColors();
  const badges = useBadges();
  const badgeFor = (name: TabKind) => {
    if (name === "inbox") return badges.inboxTotal > 0 ? badges.inboxTotal : undefined;
    if (name === "chat") return badges.unreadThreads > 0 ? badges.unreadThreads : undefined;
    return undefined;
  };
  return (
    <Tabs screenOptions={{
      headerShown: false,
      tabBarActiveTintColor: c.accent,
      tabBarInactiveTintColor: c.muted,
      tabBarStyle: { backgroundColor: c.panel, borderTopColor: c.line, paddingTop: 4 },
      tabBarLabelStyle: { fontSize: 11, fontWeight: "700" },
      tabBarBadgeStyle: { backgroundColor: c.red, color: "#ffffff", fontSize: 10, fontWeight: "800" },
      sceneStyle: { backgroundColor: c.bg },
    }}>
      {tabs.map(({ name, title }) => (
        <Tabs.Screen key={name} name={name} options={{
          title,
          tabBarAccessibilityLabel: title,
          tabBarBadge: badgeFor(name),
          tabBarIcon: ({ color, focused }) => <TabIcon kind={name} color={color} focused={focused} />,
        }} />
      ))}
    </Tabs>
  );
}
