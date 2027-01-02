import { useEffect, useState } from "react";
import { Switch, Text, View } from "react-native";
import { formatComputerFacts, resolveComputerFacts, type ComputerFacts, type PodNode, type RunComputer, type RunOn } from "@helm/protocol";
import type { LocalFile } from "../lib/outbox";
import { MAX_ATTACHMENT_BYTES, pickFiles } from "../lib/device-files";
import { errorText, useHelm, usePodNames } from "../lib/helm";
import { resolveMobilePodLabel } from "../lib/stream-store";
import { useThemeColors } from "../lib/theme";
import { Feedback, ListRow, ModalSheet, StatusDot, useUi } from "./ui";

/** Picks the computer this chat, task or schedule runs on, with "Only this computer" on or off. */
export function RunOnSheet({ visible, value, onPick, onClose, noun = "chat" }: {
  visible: boolean; value?: RunOn; onPick: (runOn: RunOn | null) => void; onClose: () => void; noun?: "chat" | "task" | "schedule";
}) {
  const c = useThemeColors();
  const s = useUi();
  const { pod, connection, pods } = useHelm();
  const names = usePodNames();
  const live = connection.state === "online";
  const [computers, setComputers] = useState<RunComputer[]>(() => pod.cached("mesh.pods.list", {})?.computers ?? []);
  const [podNodes, setPodNodes] = useState<PodNode[]>(() => pod.cached("mesh.pods.list", {})?.pods ?? []);
  const [computerFacts, setComputerFacts] = useState<Record<string, ComputerFacts>>(() => pod.cached("mesh.pods.list", {})?.computerFacts ?? {});
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible || !live) return;
    let active = true;
    void pod.rpc("mesh.pods.list", {}).then((result) => {
      if (active) {
        setComputers(result.computers);
        setPodNodes(result.pods);
        setComputerFacts(result.computerFacts ?? {});
        setError(undefined);
      }
    })
      .catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, live, pod, visible]);
  const pick = (next: RunOn | null, close = true) => { onPick(next); if (close) onClose(); };
  const mark = (chosen: boolean) => <Text style={{ color: c.accent, fontSize: 16, fontWeight: "800" }}>{chosen ? "✓" : ""}</Text>;
  const strict = value?.only ?? true;
  return (
    <ModalSheet visible={visible} onClose={onClose} title="Run on">
      <ListRow title="Auto" subtitle="Helm picks the computer, and another one goes on when it sleeps" right={mark(!value)} onPress={() => pick(null)} />
      {computers.filter(({ podId, off }) => !off || podId === value?.podId).map(({ podId, online, off }) => {
        const facts = formatComputerFacts(resolveComputerFacts({
          podId,
          pod: podNodes.find((item) => item.id === podId),
          facts: computerFacts[podId],
        }));
        const onlineInfo = facts.aiText && facts.aiText !== "No AI signed in" ? facts.aiText : undefined;
        return (
          <ListRow
            key={podId} title={resolveMobilePodLabel(podId, names, pods)!} left={<StatusDot tone={online ? "green" : "neutral"} />}
            subtitle={
              off ? "Runs no agents now. Choose another computer."
              : online ? onlineInfo
              : strict ? `Offline. The ${noun} waits for this computer.`
              : "Offline. Another computer starts if this one is offline."
            }
            right={mark(value?.podId === podId)} onPress={() => pick({ podId, only: strict })}
          />
        );
      })}
      {value ? (
        <View style={[s.spread, s.divider, { paddingTop: 10 }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={s.label}>Only this computer</Text>
            <Text style={s.muted}>{value.only ? "Waits for it when it is offline." : "Starts here when online; another computer takes over if offline."}</Text>
          </View>
          <Switch
            accessibilityLabel="Only this computer" value={value.only}
            onValueChange={(only) => pick({ podId: value.podId, only }, false)}
            thumbColor={value.only ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
          />
        </View>
      ) : null}
      <Feedback text={error} error />
    </ModalSheet>
  );
}

/** Adds photos or files from the phone to a message. */
export function AttachSheet({ visible, onFiles, onError, onClose }: {
  visible: boolean; onFiles: (files: LocalFile[]) => void; onError: (text: string) => void; onClose: () => void;
}) {
  const pick = async (kind: "photos" | "files") => {
    onClose();
    try {
      const files = await pickFiles(kind);
      const large = files.filter((file) => (file.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES);
      if (large.length) onError(`${large.map((file) => file.name).join(", ")}: attachments can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      onFiles(files.filter((file) => !large.includes(file)));
    } catch (error) {
      onError(errorText(error));
    }
  };
  return (
    <ModalSheet visible={visible} onClose={onClose} title="Attach">
      <ListRow title="Photos" onPress={() => void pick("photos")} />
      <ListRow title="Files" onPress={() => void pick("files")} />
    </ModalSheet>
  );
}
