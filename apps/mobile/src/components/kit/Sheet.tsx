import { createContext, useContext, useEffect, type PropsWithChildren, type ReactNode } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { motion, radius, space, useReducedMotion, useThemeColors } from "../../lib/theme";
import { IconButton } from "./IconButton";
import { Text } from "./Text";

const SheetContext = createContext(false);

/** True when rendered inside a bottom Sheet (so fields/pills contrast cleanly with `c.sheet`). */
export const useInsideSheet = () => useContext(SheetContext);

export interface SheetProps extends PropsWithChildren {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  headerRight?: ReactNode;
  footer?: ReactNode;
  scrollable?: boolean;
  dismissDisabled?: boolean;
}

const DISMISS_DISTANCE = 88;
const DISMISS_VELOCITY = 650;

function SheetBody({
  onClose,
  title,
  subtitle,
  headerRight,
  footer,
  scrollable,
  dismissDisabled,
  bottomInset,
  handleGesture,
  children,
}: Omit<SheetProps, "open"> & {
  bottomInset: number;
  handleGesture?: ReturnType<typeof Gesture.Pan>;
}) {
  const c = useThemeColors();

  const handle = (
    <View>
      <View style={styles.grabberRow}>
        <View style={[styles.grabber, { backgroundColor: c.lineStrong }]} />
      </View>
      {title || headerRight ? (
        <View style={styles.header}>
          <View style={styles.headerText}>
            {title ? (
              <Text accessibilityRole="header" variant="title" weight="semibold" numberOfLines={1}>
                {title}
              </Text>
            ) : null}
            {subtitle ? (
              <Text variant="meta" tone="muted" numberOfLines={1}>
                {subtitle}
              </Text>
            ) : null}
          </View>
          {headerRight}
          {!dismissDisabled ? (
            <IconButton icon="close" size="sm" accessibilityLabel="Close" onPress={onClose} />
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const body = scrollable ? (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.scrollContent}
    >
      {children}
    </ScrollView>
  ) : (
    <View style={styles.plainContent}>{children}</View>
  );

  return (
    <SheetContext.Provider value={true}>
      <View style={[styles.bodyWrap, { paddingBottom: bottomInset }]}>
        {handleGesture ? <GestureDetector gesture={handleGesture}>{handle}</GestureDetector> : handle}
        {body}
        {footer ? <View style={[styles.footer, { borderTopColor: c.line }]}>{footer}</View> : null}
      </View>
    </SheetContext.Provider>
  );
}

function WebSheet(props: SheetProps) {
  const c = useThemeColors();
  const insets = useSafeAreaInsets();
  if (!props.open) return null;
  return (
    <Modal visible transparent animationType="none" onRequestClose={props.dismissDisabled ? undefined : props.onClose}>
      <View style={styles.root}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close"
          disabled={props.dismissDisabled}
          onPress={props.onClose}
          style={[StyleSheet.absoluteFill, { backgroundColor: c.scrim }]}
        />
        <View
          style={[
            styles.sheet,
            styles.webSheet,
            { backgroundColor: c.sheet, borderColor: c.line },
          ]}
        >
          <SheetBody {...props} bottomInset={Math.max(insets.bottom, space.md)} />
        </View>
      </View>
    </Modal>
  );
}

function NativeSheet(props: SheetProps) {
  const c = useThemeColors();
  const reducedMotion = useReducedMotion();
  // Read safe area inset BEFORE entering <Modal>, because Android Modals report bottom=0 inside.
  const outerInsets = useSafeAreaInsets();
  const bottomInset = Math.max(outerInsets.bottom, Platform.OS === "android" ? 28 : space.md);
  const translateY = useSharedValue(0);
  const backdrop = useSharedValue(0);

  useEffect(() => {
    if (!props.open) return;
    if (reducedMotion) {
      translateY.value = 0;
      backdrop.value = 1;
      return;
    }
    translateY.value = 36;
    backdrop.value = 0;
    translateY.value = withTiming(0, { duration: motion.fast, easing: Easing.out(Easing.cubic) });
    backdrop.value = withTiming(1, { duration: motion.fast, easing: Easing.out(Easing.quad) });
  }, [backdrop, props.open, reducedMotion, translateY]);

  const pan = Gesture.Pan()
    .enabled(!props.dismissDisabled)
    .activeOffsetY(8)
    .onUpdate((event) => {
      translateY.value = Math.max(0, event.translationY);
    })
    .onEnd((event) => {
      if (event.translationY > DISMISS_DISTANCE || event.velocityY > DISMISS_VELOCITY) {
        translateY.value = withTiming(420, { duration: motion.fast }, () => {
          runOnJS(props.onClose)();
        });
        backdrop.value = withTiming(0, { duration: motion.fast });
      } else {
        translateY.value = withSpring(0, { damping: 24, stiffness: 280 });
      }
    });

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdrop.value,
  }));

  if (!props.open) return null;

  // For scrollable sheets, attach pan to the grabber+header handle so inner scrolling never fights drag-to-close.
  // For non-scrollable sheets (menus), dragging anywhere on the sheet closes it.
  const sheetContent = (
    <Animated.View
      style={[
        styles.sheet,
        { backgroundColor: c.sheet, borderTopColor: c.line },
        sheetStyle,
      ]}
    >
      <SheetBody
        {...props}
        bottomInset={bottomInset}
        handleGesture={props.scrollable ? pan : undefined}
      />
    </Animated.View>
  );

  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={props.dismissDisabled ? undefined : props.onClose}
    >
      <GestureHandlerRootView style={styles.root}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.scrim }, backdropStyle]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            disabled={props.dismissDisabled}
            onPress={props.onClose}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
        <KeyboardAvoidingView
          behavior="padding"
          style={styles.keyboardWrap}
          pointerEvents="box-none"
        >
          {props.scrollable ? sheetContent : <GestureDetector gesture={pan}>{sheetContent}</GestureDetector>}
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

/**
 * Bottom sheet that follows the finger on drag-to-dismiss and rides above the keyboard.
 * Uses gesture + reanimated motion on iOS/Android and degrades cleanly on Expo Web.
 */
export function Sheet({ scrollable = true, ...props }: SheetProps) {
  if (Platform.OS === "web") return <WebSheet {...props} scrollable={scrollable} />;
  return <NativeSheet {...props} scrollable={scrollable} />;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: "flex-end",
  },
  keyboardWrap: {
    flex: 1,
    justifyContent: "flex-end",
  },
  sheet: {
    width: "100%",
    maxHeight: "88%",
    borderTopLeftRadius: radius.md,
    borderTopRightRadius: radius.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  bodyWrap: {
    flexShrink: 1,
    maxHeight: "100%",
  },
  webSheet: {
    maxWidth: 480,
    alignSelf: "center",
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  grabberRow: {
    alignItems: "center",
    paddingTop: space.sm,
    paddingBottom: space.xxs,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: radius.full,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.gutter,
    paddingTop: space.xs,
    paddingBottom: space.sm,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  scrollContent: {
    paddingHorizontal: space.gutter,
    paddingTop: space.xs,
    paddingBottom: space.md,
    gap: space.md,
  },
  plainContent: {
    paddingBottom: space.xs,
  },
  footer: {
    paddingHorizontal: space.gutter,
    paddingTop: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
