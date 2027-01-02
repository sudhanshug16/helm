import { Tabs } from "expo-router";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon, type IconName } from "../../src/components/kit";
import { useNeedsYouCount, useUnreadCount } from "../../src/lib/helm";
import { emitTabScrollToTop, type RootTabName } from "../../src/lib/tab-scroll";
import { fontWeight, radius, useThemeColors } from "../../src/lib/theme";

const TABS: { name: RootTabName; title: string; icon: IconName }[] = [
  { name: "chat", title: "Chats", icon: "chats" },
  { name: "board", title: "Board", icon: "board" },
  { name: "apps", title: "Apps", icon: "apps" },
];

export default function TabsLayout() {
  const c = useThemeColors();
  const needsYou = useNeedsYouCount();
  const unreadThreads = useUnreadCount();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();

  const scale = Math.max(1, fontScale);
  const bottomPad = insets.bottom + 6;
  const labelLineHeight = Math.ceil(16 * scale);
  const barHeight = 36 + labelLineHeight + bottomPad;

  const showQuestionCount = needsYou > 0;
  const showUnreadDot = !showQuestionCount && unreadThreads > 0;
  const questionBadge = showQuestionCount ? (needsYou > 20 ? "20+" : needsYou) : undefined;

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
          height: barHeight,
          elevation: 0,
        },
        tabBarItemStyle: {
          paddingTop: 2,
          paddingBottom: 2,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          lineHeight: 16,
          fontWeight: fontWeight.medium,
          marginTop: 2,
        },
        tabBarBadgeStyle: {
          backgroundColor: c.warn,
          color: c.accentInk,
          fontSize: 10,
          fontWeight: fontWeight.semibold,
          minWidth: 17,
          height: 17,
          lineHeight: 16,
        },
        sceneStyle: { backgroundColor: c.canvas },
      }}
    >
      {TABS.map(({ name, title, icon }) => {
        const isChat = name === "chat";
        const a11yLabel = isChat
          ? showQuestionCount
            ? `${title}, ${needsYou} waiting for your answer`
            : showUnreadDot
              ? `${title}, unread`
              : title
          : title;

        return (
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
              tabBarAccessibilityLabel: a11yLabel,
              tabBarBadge: isChat ? questionBadge : undefined,
              tabBarIcon: ({ color, focused }) => (
                <View style={styles.iconWrap}>
                  <Icon name={icon} size={21} color={color} strokeWidth={focused ? 2 : 1.75} />
                  {isChat && showUnreadDot ? (
                    <View
                      style={[
                        styles.unreadDot,
                        { backgroundColor: c.accent, borderColor: c.canvas },
                      ]}
                    />
                  ) : null}
                </View>
              ),
            }}
          />
        );
      })}
    </Tabs>
  );
}

const styles = StyleSheet.create({
  iconWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  unreadDot: {
    position: "absolute",
    top: -2,
    right: -5,
    width: 9,
    height: 9,
    borderRadius: radius.full,
    borderWidth: 1.5,
  },
});
