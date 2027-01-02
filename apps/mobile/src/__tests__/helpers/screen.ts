/**
 * Renders the phone's real components into happy-dom, with each native view as a plain element, so a test can read
 * text, type and call press handlers. Layout, gestures and native behaviour are not covered.
 */
import { mock } from "bun:test";
import "./native-mocks";
import { createElement, Fragment, type ReactNode } from "react";

type Props = Record<string, unknown> & { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode) };
// These fakes stay in place for test files that run later in the same process, so they must do all that `native-mocks` does.
/** Keeps the handlers readable on the element (see `press`) but away from React DOM, which rejects native styles. */
const view = (name: string) => ({ children, accessibilityLabel, onPress, onLongPress, onChangeText, onSubmitEditing, value, accessibilityState }: Props) => createElement("div", {
  "data-view": name, "aria-label": accessibilityLabel as string, "aria-expanded": (accessibilityState as { expanded?: boolean })?.expanded, "data-busy": (accessibilityState as { busy?: boolean })?.busy,
  "data-value": value as string | undefined,
  ref: (node: Pressable | null) => { if (node) Object.assign(node, { press: onPress, longPress: onLongPress, type: onChangeText, submit: (text?: string) => (onSubmitEditing as ((e: { nativeEvent: { text: string } }) => void) | undefined)?.({ nativeEvent: { text: text ?? String(value ?? "") } }) }); },
}, typeof children === "function" ? children({ pressed: false }) : children);
interface Pressable extends HTMLElement { press?: () => void; longPress?: () => void; type?: (text: string) => void; submit?: (text?: string) => void }

interface ListProps {
  data: unknown[];
  renderItem: (row: { item: unknown }) => ReactNode;
  keyExtractor: (item: unknown) => string;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
  ListEmptyComponent?: ReactNode;
}
const FlatList = ({ data, renderItem, keyExtractor, ListHeaderComponent, ListFooterComponent, ListEmptyComponent }: ListProps) =>
  createElement(
    Fragment,
    null,
    ListHeaderComponent,
    data.length
      ? data.map((item) => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))
      : ListEmptyComponent,
    ListFooterComponent,
  );

const Modal = ({ visible, children }: Props) => (visible === false ? null : createElement("div", { "data-view": "Modal" }, typeof children === "function" ? children({ pressed: false }) : children));
const native = await import("react-native") as unknown as Record<string, unknown>;
const views = ["View", "Text", "Pressable", "ScrollView", "TextInput", "ActivityIndicator", "KeyboardAvoidingView", "RefreshControl", "Image", "Switch"];
mock.module("react-native", () => ({ ...native, ...Object.fromEntries(views.map((name) => [name, view(name)])), Modal, FlatList }));

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "HTMLIFrameElement", "Element", "Node", "Event"] as const;
const resolve = (name: string, from: string) => import(Bun.resolveSync(name, `${import.meta.dir}/../../../../${from}`));

/** Mounts `node`; `close` unmounts it and removes the DOM globals again. */
export async function openScreen(node: ReactNode) {
  const { Window } = await resolve("happy-dom", "desktop") as { Window: new (options: object) => Record<string, unknown> & { happyDOM: { close(): Promise<void> } } };
  const window = new Window({ url: "http://localhost/" });
  const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const name of GLOBALS) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? window : window[name] });
  const { createRoot } = await resolve("react-dom/client", "mobile") as { createRoot(element: Element): { render(node: ReactNode): void; unmount(): void } };
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  root.render(node);
  return {
    text: () => element.textContent ?? "",
    /** With `end`: whose label starts with `label` and ends with that. */
    labelled: (label: string, end?: string) => [...element.querySelectorAll<Pressable>(end === undefined ? `[aria-label="${label}"]` : `[aria-label^="${label}"][aria-label$="${end}"]`)],
    async close() {
      root.unmount();
      await new Promise((done) => setTimeout(done, 5));
      for (const [name, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, name, descriptor) : Reflect.deleteProperty(globalThis, name);
      await window.happyDOM.close();
    },
  };
}
