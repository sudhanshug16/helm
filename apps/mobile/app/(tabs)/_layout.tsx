import { Tabs } from "expo-router";
import { Platform, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path, Rect } from "react-native-svg";
import { useBadges } from "../../src/lib/helm";
import { emitTabScrollToTop, type RootTabName } from "../../src/lib/tab-scroll";
import { useThemeColors } from "../../src/lib/theme";

const TABS: { name: RootTabName; title: string }[] = [
  { name: "chat", title: "Chats" },
  { name: "board", title: "Board" },
  { name: "apps", title: "Apps" },
];

function TabIcon({ kind, color, focused }: { kind: RootTabName; color: string; focused: boolean }) {
  const strokeWidth = focused ? 2 : 1.7;
  switch (kind) {
    case "chat":
      return (
        <Svg width={21} height={21} viewBox="0 0 24 24" fill="none">
          <Path
            d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill={focused ? color + "22" : "none"}
          />
        </Svg>
      );
    case "board":
      return (
        <Svg width={21} height={21} viewBox="0 0 24 24" fill="none">
          <Rect x={3.5} y={4} width={4.5} height={15} rx={1.5} stroke={color} strokeWidth={strokeWidth} fill={focused ? color + "22" : "none"} />
          <Rect x={9.75} y={4} width={4.5} height={10} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
          <Rect x={16} y={4} width={4.5} height={13} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
        </Svg>
      );
    case "apps":
      return (
        <Svg width={21} height={21} viewBox="0 0 24 24" fill="none">
          <Rect x={3.5} y={3.5} width={7} height={7} rx={2} stroke={color} strokeWidth={strokeWidth} fill={focused ? color + "22" : "none"} />
          <Rect x={13.5} y={3.5} width={7} height={7} rx={2} stroke={color} strokeWidth={strokeWidth} />
          <Rect x={3.5} y={13.5} width={7} height={7} rx={2} stroke={color} strokeWidth={strokeWidth} />
          <Rect x={13.5} y={13.5} width={7} height={7} rx={2} stroke={color} strokeWidth={strokeWidth} />
        </Svg>
      );
  }
}

export default function TabsLayout() {
  const c = useThemeColors();
  const badges = useBadges();
  const insets = useSafeAreaInsets();
  const bottomPad = Math.max(insets.bottom, Platform.OS === "android" ? 8 : 6);

  return (
    <Tabs
      initialRouteName="chat"
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: c.accent,
        tabBarInactiveTintColor: c.muted,
        tabBarStyle: {
          backgroundColor: c.bg,
          borderTopColor: c.line,
          borderTopWidth: StyleSheet.hairlineWidth,
          paddingTop: 6,
          paddingBottom: bottomPad,
          height: 50 + bottomPad,
          elevation: 0,
        },
        tabBarItemStyle: { paddingVertical: 1 },
        tabBarLabelStyle: { fontSize: 11, lineHeight: 14, fontWeight: "500", marginTop: 1 },
        tabBarBadgeStyle: {
          backgroundColor: c.accent,
          color: c.bg,
          fontSize: 10,
          fontWeight: "600",
          minWidth: 16,
          height: 16,
          lineHeight: 15,
        },
        sceneStyle: { backgroundColor: c.bg },
      }}
    >
      {TABS.map(({ name, title }) => (
        <Tabs.Screen
          key={name}
          name={name}
          listeners={({ navigation }) => ({
            tabPress: () => {
              if (navigation.isFocused()) emitTabScrollToTop(name);
            },
          })}
          options={{
            title,
            tabBarAccessibilityLabel: title,
            tabBarBadge: name === "chat" && badges.unreadThreads > 0 ? badges.unreadThreads : undefined,
            tabBarIcon: ({ color, focused }) => <TabIcon kind={name} color={color} focused={focused} />,
          }}
        />
      ))}
    </Tabs>
  );
}
