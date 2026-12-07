import { Tabs } from "expo-router";
import { Text } from "react-native";
import { colors } from "../../src/components/ui";

const tabs = [
  { name: "inbox", title: "Inbox", icon: "◇" },
  { name: "board", title: "Board", icon: "▤" },
  { name: "chat", title: "Chat", icon: "◫" },
  { name: "device", title: "Device", icon: "◎" },
];

export default function TabsLayout() {
  return (
    <Tabs screenOptions={{
      headerShown: false, tabBarActiveTintColor: colors.primary, tabBarInactiveTintColor: colors.muted,
      tabBarStyle: { backgroundColor: colors.panel, borderTopColor: colors.line, paddingTop: 4 },
      tabBarLabelStyle: { fontSize: 11, fontWeight: "700" },
    }}>
      {tabs.map(({ name, title, icon }) => (
        <Tabs.Screen key={name} name={name} options={{
          title, tabBarIcon: ({ color, size }) => <Text accessibilityElementsHidden style={{ color, fontSize: size }}>{icon}</Text>,
        }} />
      ))}
    </Tabs>
  );
}
