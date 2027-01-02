import { Tabs } from "expo-router";
import { Platform, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon, type IconName } from "../../src/components/kit";
import { useUnreadCount } from "../../src/lib/helm";
import { emitTabScrollToTop, type RootTabName } from "../../src/lib/tab-scroll";
import { fontWeight, useThemeColors } from "../../src/lib/theme";

const TABS: { name: RootTabName; title: string; icon: IconName }[] = [
  { name: "chat", title: "Chats", icon: "chats" },
  { name: "board", title: "Board", icon: "board" },
  { name: "apps", title: "Apps", icon: "apps" },
];

export default function TabsLayout() {
  const c = useThemeColors();
  const unreadThreads = useUnreadCount();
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
          backgroundColor: c.canvas,
          borderTopColor: c.line,
          borderTopWidth: StyleSheet.hairlineWidth,
          paddingTop: 6,
          paddingBottom: bottomPad,
          height: 50 + bottomPad,
          elevation: 0,
        },
        tabBarItemStyle: { paddingVertical: 1 },
        tabBarLabelStyle: { fontSize: 11, lineHeight: 14, fontWeight: fontWeight.medium, marginTop: 1 },
        tabBarBadgeStyle: {
          backgroundColor: c.accent,
          color: c.accentInk,
          fontSize: 10,
          fontWeight: fontWeight.semibold,
          minWidth: 16,
          height: 16,
          lineHeight: 15,
        },
        sceneStyle: { backgroundColor: c.canvas },
      }}
    >
      {TABS.map(({ name, title, icon }) => (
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
            tabBarBadge: name === "chat" && unreadThreads > 0 ? unreadThreads : undefined,
            tabBarIcon: ({ color, focused }) => (
              <Icon name={icon} size={21} color={color} strokeWidth={focused ? 2 : 1.75} />
            ),
          }}
        />
      ))}
    </Tabs>
  );
}
