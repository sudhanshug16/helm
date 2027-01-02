import { useEffect, useState } from "react";
import { StyleSheet, Switch, View } from "react-native";
import { formatComputerFacts, resolveComputerFacts, type ComputerFacts, type PodNode, type RunComputer, type RunOn } from "@helm/protocol";
import type { LocalFile } from "../lib/outbox";
import { MAX_ATTACHMENT_BYTES, pickFiles } from "../lib/device-files";
import { errorText, pod, useConnection, usePodNames, useSavedPods } from "../lib/helm";
import { resolveMobilePodLabel } from "../lib/stream-store";
import { space, useThemeColors } from "../lib/theme";
import { ErrorLine, Icon, Row, Sheet, StatusDot } from "./kit";

/** Picks the computer this chat, task or schedule runs on, with "Only this computer" on or off. */
export function RunOnSheet({ visible, value, onPick, onClose, noun = "chat" }: {
  visible: boolean;
  value?: RunOn;
  onPick: (runOn: RunOn | null) => void;
  onClose: () => void;
  noun?: "chat" | "task" | "schedule";
}) {
  const c = useThemeColors();
  const connection = useConnection();
  const pods = useSavedPods();
  const names = usePodNames();
  const live = connection.state === "online";
  const [computers, setComputers] = useState<RunComputer[]>(() => pod.cached("mesh.pods.list", {})?.computers ?? []);
  const [podNodes, setPodNodes] = useState<PodNode[]>(() => pod.cached("mesh.pods.list", {})?.pods ?? []);
  const [computerFacts, setComputerFacts] = useState<Record<string, ComputerFacts>>(() => pod.cached("mesh.pods.list", {})?.computerFacts ?? {});
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    if (!visible || !live) return;
    let active = true;
    void pod
      .rpc("mesh.pods.list", {})
      .then((result) => {
        if (active) {
          setComputers(result.computers);
          setPodNodes(result.pods);
          setComputerFacts(result.computerFacts ?? {});
          setError(undefined);
        }
      })
      .catch((failure) => {
        if (active) setError(failure);
      });
    return () => { active = false; };
  }, [connection.revision, live, pod, visible]);

  const pick = (next: RunOn | null, close = true) => {
    onPick(next);
    if (close) onClose();
  };
  const strict = value?.only ?? true;

  return (
    <Sheet open={visible} onClose={onClose} title="Run on" scrollable={false}>
      <View>
        <Row
          title="Auto"
          subtitle="Helm picks the computer, and another one goes on when it sleeps"
          selected={!value}
          trailing={!value ? <Icon name="check" size={18} color={c.accent} /> : undefined}
          onPress={() => pick(null)}
        />
        {computers
          .filter(({ podId, off }) => !off || podId === value?.podId)
          .map(({ podId, online, off }) => {
            const facts = formatComputerFacts(
              resolveComputerFacts({
                podId,
                pod: podNodes.find((item) => item.id === podId),
                facts: computerFacts[podId],
              }),
            );
            const onlineInfo = facts.aiText && facts.aiText !== "No AI signed in" ? facts.aiText : undefined;
            const chosen = value?.podId === podId;
            return (
              <Row
                key={podId}
                title={resolveMobilePodLabel(podId, names, pods)!}
                leading={<StatusDot tone={online ? "ok" : "neutral"} size={8} />}
                subtitle={
                  off
                    ? "Runs no agents now. Choose another computer."
                    : online
                      ? onlineInfo
                      : strict
                        ? `Offline. The ${noun} waits for this computer.`
                        : "Offline. Another computer starts if this one is offline."
                }
                selected={chosen}
                trailing={chosen ? <Icon name="check" size={18} color={c.accent} /> : undefined}
                onPress={() => pick({ podId, only: strict })}
              />
            );
          })}
        {value ? (
          <View style={[styles.strictWrap, { borderTopColor: c.line }]}>
            <Row
              title="Only this computer"
              subtitle={
                value.only
                  ? "Waits for it when it is offline."
                  : "Starts here when online; another computer takes over if offline."
              }
              trailing={
                <Switch
                  accessibilityLabel="Only this computer"
                  value={value.only}
                  onValueChange={(only) => pick({ podId: value.podId, only }, false)}
                  thumbColor={value.only ? c.ok : c.subtle}
                  trackColor={{ false: c.surface, true: c.okSoft }}
                />
              }
            />
          </View>
        ) : null}
        {error ? (
          <View style={styles.errorPad}>
            <ErrorLine error={error} />
          </View>
        ) : null}
      </View>
    </Sheet>
  );
}

/** Adds photos or files from the phone to a message. */
export function AttachSheet({ visible, onFiles, onError, onClose }: {
  visible: boolean;
  onFiles: (files: LocalFile[]) => void;
  onError: (text: string) => void;
  onClose: () => void;
}) {
  const c = useThemeColors();
  const pick = async (kind: "photos" | "files") => {
    onClose();
    try {
      const files = await pickFiles(kind);
      const large = files.filter((file) => (file.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES);
      if (large.length) {
        onError(`${large.map((file) => file.name).join(", ")}: attachments can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      }
      onFiles(files.filter((file) => !large.includes(file)));
    } catch (error) {
      onError(errorText(error));
    }
  };
  return (
    <Sheet open={visible} onClose={onClose} title="Attach" scrollable={false}>
      <View>
        <Row title="Photos" leading={<Icon name="image" size={19} color={c.muted} />} onPress={() => void pick("photos")} />
        <Row title="Files" leading={<Icon name="files" size={19} color={c.muted} />} onPress={() => void pick("files")} />
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  strictWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    marginTop: space.xs,
    paddingTop: space.xs,
  },
  errorPad: {
    paddingHorizontal: space.gutter,
    paddingTop: space.sm,
  },
});
