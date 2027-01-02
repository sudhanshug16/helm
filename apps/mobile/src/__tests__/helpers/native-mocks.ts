/**
 * Shared Bun module mocks for React Native / Expo / Helm native modules so mobile `src/lib` code
 * runs under `bun test`. Import this first, then `await import(...)` the module under test.
 */
import { mock } from "bun:test";
import { createElement, forwardRef, Fragment, useEffect, useImperativeHandle, type ReactNode } from "react";
import { openSql } from "./sql";

export const storage = new Map<string, string>();
export const secure = new Map<string, string>();
export const platform = {
  OS: "ios" as string,
  select<T>(options: Record<string, T>): T | undefined { return options[platform.OS] ?? options.default; },
};

type Listener = (event: unknown) => void;
export const androidListeners = new Map<string, Set<Listener>>();
export const androidCalls: { method: string; args: unknown[] }[] = [];
const record = (method: string, result: unknown) => (...args: unknown[]) => {
  androidCalls.push({ method, args });
  return Promise.resolve(typeof result === "function" ? (result as (...a: unknown[]) => unknown)(...args) : result);
};
export const android = {
  isSupported: false,
  getCapabilities: record("getCapabilities", { isSupported: false, microphone: true }),
  requestPermissions: record("requestPermissions", { isSupported: false, microphone: true }),
  configureEventForwarding: record("configureEventForwarding", undefined),
  configureVoice: record("configureVoice", undefined),
  openImePicker: record("openImePicker", { ok: true }),
  startVoiceOverlay: record("startVoiceOverlay", { ok: true }),
  stopVoiceOverlay: record("stopVoiceOverlay", { ok: true }),
  startNativeRecording: record("startNativeRecording", { ok: true }),
  stopNativeRecording: record("stopNativeRecording", { ok: true, audioBase64: "UklGRg==", durationMs: 1200, mimeType: "audio/wav" }),
  cancelNativeRecording: record("cancelNativeRecording", { ok: true }),
  consumeOpenReason: record("consumeOpenReason", null),
  copyToClipboard: record("copyToClipboard", { ok: true }),
  setScreenSecure: record("setScreenSecure", { ok: true }),
  addListener(name: string, callback: Listener) {
    const set = androidListeners.get(name) ?? new Set<Listener>();
    set.add(callback);
    androidListeners.set(name, set);
    return { remove: () => { set.delete(callback); } };
  },
};
export function emitAndroid(name: string, event: unknown) {
  androidListeners.get(name)?.forEach((listener) => listener(event));
}

mock.module("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { storage.set(key, value); },
    removeItem: async (key: string) => { storage.delete(key); },
    getAllKeys: async () => [...storage.keys()],
    multiGet: async (keys: readonly string[]) => keys.map((k): [string, string | null] => [k, storage.get(k) ?? null]),
    multiRemove: async (keys: readonly string[]) => { for (const k of keys) storage.delete(k); },
  },
}));

const validKey = (key: string) => {
  if (!/^[A-Za-z0-9._-]+$/.test(key)) throw new Error(`Invalid SecureStore key: ${key}`);
};
mock.module("expo-secure-store", () => ({
  getItemAsync: async (key: string) => { validKey(key); return secure.get(key) ?? null; },
  setItemAsync: async (key: string, value: string) => { validKey(key); secure.set(key, value); },
  deleteItemAsync: async (key: string) => { validKey(key); secure.delete(key); },
}));

/** Renders only its children, including a Pressable's `({ pressed }) => …`. */
const host = (name: string) => Object.assign(
  ({ children }: { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode) }) =>
    createElement("div", null, typeof children === "function" ? children({ pressed: false }) : children),
  { displayName: name },
);
mock.module("react-native", () => ({
  Platform: platform,
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    addEventListener: () => ({ remove: () => undefined }),
  },
  Alert: { alert: () => undefined },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Share: { share: async () => ({ action: "sharedAction" }), sharedAction: "sharedAction" },
  Linking: { openURL: async () => undefined },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 1,
    absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
  },
  useColorScheme: () => "dark",
  Dimensions: { get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }) },
  PixelRatio: { get: () => 3, getFontScale: () => 1 },
  Keyboard: { dismiss: () => undefined, addListener: () => ({ remove: () => undefined }) },
  InteractionManager: {},
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  View: host("View"), Text: host("Text"), Image: host("Image"), Pressable: host("Pressable"), ScrollView: host("ScrollView"),
  TextInput: host("TextInput"), Modal: host("Modal"), ActivityIndicator: host("ActivityIndicator"),
  KeyboardAvoidingView: host("KeyboardAvoidingView"), RefreshControl: host("RefreshControl"), Switch: host("Switch"), FlatList: host("FlatList"),
  Animated: {
    Value: class { constructor(public value = 0) {} setValue(v: number) { this.value = v; } },
    View: host("Animated.View"),
    Text: host("Animated.Text"),
    timing: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    delay: () => ({ start: () => undefined, stop: () => undefined }),
    sequence: () => ({ start: () => undefined, stop: () => undefined }),
    loop: () => ({ start: () => undefined, stop: () => undefined }),
  },
}));
mock.module("react-native-svg", () => {
  const Svg = host("Svg");
  return {
    default: Svg,
    Svg,
    Path: host("Path"),
    Circle: host("Circle"),
    Rect: host("Rect"),
    Line: host("Line"),
    Polyline: host("Polyline"),
    Polygon: host("Polygon"),
  Defs: host("Defs"),
  LinearGradient: host("LinearGradient"),
  Stop: host("Stop"),
    G: host("G"),
  };
});
export const hapticCalls: { method: string; args: unknown[] }[] = [];
mock.module("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
  impactAsync: async (...args: unknown[]) => { hapticCalls.push({ method: "impact", args }); },
  selectionAsync: async (...args: unknown[]) => { hapticCalls.push({ method: "selection", args }); },
  notificationAsync: async (...args: unknown[]) => { hapticCalls.push({ method: "notification", args }); },
}));
mock.module("react-native-gesture-handler", () => {
  const chain = () => {
    const g: Record<string, (...a: unknown[]) => unknown> = {};
    for (const k of ["enabled", "activeOffsetY", "activeOffsetX", "failOffsetX", "failOffsetY", "onStart", "onUpdate", "onEnd", "onFinalize"]) {
      g[k] = () => g;
    }
    return g;
  };
  return {
    GestureHandlerRootView: host("GestureHandlerRootView"),
    GestureDetector: host("GestureDetector"),
    Gesture: { Pan: chain, Tap: chain, LongPress: chain, Simultaneous: () => chain(), Race: () => chain() },
  };
});
mock.module("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: host("ReanimatedSwipeable"),
}));
mock.module("react-native-reanimated", () => {
  const AnimatedView = host("AnimatedView");
  const AnimatedText = host("AnimatedText");
  const AnimatedScrollView = host("AnimatedScrollView");
  const sv = <T,>(initial: T) => ({ value: initial, get() { return this.value; }, set(next: T) { this.value = next; } });
  return {
    default: { View: AnimatedView, Text: AnimatedText, ScrollView: AnimatedScrollView, createAnimatedComponent: (c: unknown) => c },
    View: AnimatedView,
    Text: AnimatedText,
    ScrollView: AnimatedScrollView,
    Easing: { out: (fn: unknown) => fn, cubic: (x: number) => x, quad: (x: number) => x, bezier: () => (x: number) => x },
    Extrapolation: { CLAMP: "clamp", EXTEND: "extend", IDENTITY: "identity" },
    interpolate: (v: number, input: number[], output: number[]) => {
      if (v <= input[0]!) return output[0]!;
      if (v >= input[input.length - 1]!) return output[output.length - 1]!;
      return output[0]!;
    },
    ReduceMotion: { System: "system", Always: "always", Never: "never" },
    runOnJS: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    runOnUI: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    measure: () => null,
    useSharedValue: sv,
    useDerivedValue: (fn: () => unknown) => sv(fn()),
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedRef: () => ({ current: null }),
    useAnimatedReaction: () => undefined,
    useReducedMotion: () => false,
    withTiming: <T,>(value: T, _config?: unknown, cb?: () => void) => { cb?.(); return value; },
    withSpring: <T,>(value: T) => value,
  };
});
mock.module("react-native-keyboard-controller", () => {
  const sv = <T,>(initial: T) => ({ value: initial, get() { return this.value; }, set(next: T) { this.value = next; } });
  return {
    KeyboardProvider: ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children),
    KeyboardStickyView: host("KeyboardStickyView"),
    KeyboardAwareScrollView: host("KeyboardAwareScrollView"),
    KeyboardController: {
      dismiss: async () => undefined,
      isVisible: () => false,
      state: () => ({ height: 0, progress: 0 }),
    },
    useKeyboardState: (selector?: (s: { isVisible: boolean; height: number }) => unknown) => {
      const state = { isVisible: false, height: 0 };
      return selector ? selector(state) : state;
    },
    useReanimatedKeyboardAnimation: () => ({ height: sv(0), progress: sv(0) }),
    useKeyboardHandler: () => undefined,
  };
});
mock.module("react-native-safe-area-context", () => ({
  SafeAreaView: host("SafeAreaView"), useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
export const router = { push: (_href?: unknown) => undefined, back: () => undefined, replace: (_href?: unknown) => undefined, canGoBack: () => true };
export const routeParams: Record<string, string | undefined> = {};
mock.module("expo-router", () => ({
  router,
  useRouter: () => router,
  useLocalSearchParams: () => routeParams,
  useRootNavigationState: () => ({ key: "root" }),
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
}));

mock.module("@helm/android-control", () => ({ default: android, androidControl: android }));
mock.module("expo-audio", () => ({
  AudioModule: {},
  RecordingPresets: { HIGH_QUALITY: {} },
  requestRecordingPermissionsAsync: async () => ({ granted: true }),
  setAudioModeAsync: async () => undefined,
}));
/** What was asked of Expo's `fetch`; the answer comes from the global one a test may replace. */
export const expoFetchCalls: { url: string; init?: RequestInit }[] = [];
mock.module("expo/fetch", () => ({
  fetch: (url: string, init?: RequestInit) => {
    expoFetchCalls.push({ url, ...(init ? { init } : {}) });
    return globalThis.fetch(url, init);
  },
}));
mock.module("expo-file-system", () => ({ File: class {}, Directory: class {}, Paths: {} }));
mock.module("expo-file-system/legacy", () => ({ FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 }, uploadAsync: async () => ({ status: 500, body: "" }) }));
mock.module("expo-document-picker", () => ({ getDocumentAsync: async () => ({ canceled: true, assets: null }) }));
/** Where the phone's databases are. Without a folder each one is new and in memory. */
export const databases: { dir?: string; /** No room: no file can grow. */ full?: boolean } = {};
mock.module("expo-sqlite", () => ({
  defaultDatabaseDirectory: { toString: () => databases.dir },
  openDatabaseSync: (name: string) => {
    const db = openSql(databases.dir && `${databases.dir}/${name}`);
    if (databases.full) db.exec("PRAGMA max_page_count = 1"); // SQLite makes it the size the file has.
    return { execSync: db.exec, runSync: db.run, getAllSync: db.all, withTransactionSync: db.tx, closeSync: db.close };
  },
}));

export const device = {
  deviceName: "Pixel 9" as string | null,
  manufacturer: "Google" as string | null,
  brand: "google" as string | null,
  modelName: "Pixel 9" as string | null,
  modelId: null as string | null,
};
export const constants = {
  deviceName: "Pixel 9" as string | undefined,
};
mock.module("expo-device", () => ({
  get deviceName() { return device.deviceName; },
  get manufacturer() { return device.manufacturer; },
  get brand() { return device.brand; },
  get modelName() { return device.modelName; },
  get modelId() { return device.modelId; },
}));
mock.module("expo-constants", () => ({
  default: constants,
}));

const sharedValue = <T,>(initial: T) => ({
  value: initial,
  get() { return this.value; },
  set(next: T) { this.value = next; },
});

const createMockLegendList = () =>
  forwardRef(function MockLegendList(
    props: {
      data?: unknown[];
      renderItem?: (info: { item: unknown; index: number }) => ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
      ListHeaderComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
      ListEmptyComponent?: ReactNode;
      onReady?: () => void;
    },
    ref: unknown,
  ) {
    const data = props.data ?? [];
    useImperativeHandle(ref as never, () => ({
      getState: () => ({
        data,
        dataKey: undefined,
        scroll: 0,
        scrollLength: 800,
        contentLength: data.length * 100,
        distanceFromEnd: 0,
        isAtEnd: true,
        isFollowingEnd: true,
        isAtStart: true,
        start: 0,
        end: Math.max(0, data.length - 1),
        positionAtIndex: (i: number) => i * 100,
        positionByKey: () => 0,
        sizeAtIndex: () => 100,
        sizes: new Map(),
        indexByKey: () => 0,
        listen: () => () => undefined,
      }),
      scrollToEnd: async () => undefined,
      scrollToIndex: async () => undefined,
      scrollToKey: async () => undefined,
      scrollToOffset: async () => undefined,
      cancelScroll: () => undefined,
      anchorVisibleContent: () => undefined,
      reportContentInset: () => undefined,
      clearCaches: () => undefined,
    }));
    useEffect(() => { props.onReady?.(); }, []);
    return createElement(
      Fragment,
      null,
      props.ListHeaderComponent,
      data.length && props.renderItem
        ? data.map((item, index) =>
            createElement(
              Fragment,
              { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
              props.renderItem!({ item, index }),
            ))
        : props.ListEmptyComponent,
      props.ListFooterComponent,
    );
  });

const MockLegendList = createMockLegendList();
mock.module("@legendapp/list/keyboard", () => ({
  KeyboardAwareLegendList: MockLegendList,
  useKeyboardScrollToEnd: () => ({
    freeze: sharedValue(false),
    scrollMessageToEnd: async () => undefined,
  }),
  useKeyboardChatComposerInset: () => ({
    contentInsetEndAdjustment: sharedValue(0),
    onComposerLayout: () => undefined,
  }),
}));
mock.module("@legendapp/list/react-native", () => ({
  LegendList: MockLegendList,
}));

export function resetNative() {
  storage.clear();
  secure.clear();
  androidCalls.length = 0;
  androidListeners.clear();
  hapticCalls.length = 0;
  platform.OS = "ios";
  android.isSupported = false;
  device.deviceName = "Pixel 9";
  device.manufacturer = "Google";
  device.brand = "google";
  device.modelName = "Pixel 9";
  device.modelId = null;
  constants.deviceName = "Pixel 9";
  for (const key of Object.keys(routeParams)) delete routeParams[key];
}
