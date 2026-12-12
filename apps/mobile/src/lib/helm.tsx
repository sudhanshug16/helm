import { useEffect, useState, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";
import { AppState } from "react-native";
import { AndroidBridge } from "./android-bridge";
import { PodClient } from "./pod-client";

const pod = new PodClient();
const bridge = new AndroidBridge(pod);
let initialized: Promise<void> | undefined;

export const errorText = (error: unknown) => error instanceof Error ? error.message : "Something went wrong";

export function HelmSession({ children }: PropsWithChildren) {
  useEffect(() => {
    pod.start();
    bridge.start();
    initialized ??= pod.restore().then(() => bridge.restore());
    void initialized.catch((error) => console.warn("Helm settings:", errorText(error)));
    const updateActivity = (active: boolean) => {
      if (active) {
        pod.start();
        bridge.setForeground(true);
        void bridge.refreshCapabilities().catch(() => undefined);
        void pod.refreshHealth();
      } else {
        bridge.setForeground(false);
        pod.stop();
      }
    };
    updateActivity(AppState.currentState !== "background");
    const subscription = AppState.addEventListener("change", (state) => updateActivity(state === "active"));
    return () => {
      subscription.remove();
      bridge.stop();
      pod.stop();
    };
  }, []);
  return children;
}

export function useHelm(topics = '') {
  const connection = useSyncExternalStore(pod.subscribe, pod.getSnapshot, pod.getSnapshot);
  const android = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
  const queued = useSyncExternalStore(pod.subscribeQueue, pod.getQueued, pod.getQueued);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!topics) return;
    const names = new Set(topics.split(" "));
    return pod.onEvent((event) => {
      if (event.type !== "message.delta" && event.type !== "message.tool_call" && names.has(event.type.split(".")[0]!)) {
        setRefresh((count) => count + 1);
      }
    });
  }, [topics]);
  useEffect(() => {
    if (!topics || connection.state !== "online" || connection.streaming) return;
    const timer = setInterval(() => setRefresh((count) => count + 1), 10_000);
    return () => clearInterval(timer);
  }, [connection.state, connection.streaming, topics]);
  return { pod, bridge, connection, android, queued, refresh };
}
