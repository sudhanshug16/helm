import { useEffect, useState } from "react";
import { Text } from "react-native";
import type { PodId, RunComputer } from "@helm/protocol";
import type { LocalFile } from "../lib/outbox";
import { MAX_ATTACHMENT_BYTES, pickFiles } from "../lib/device-files";
import { errorText, useHelm, usePodNames } from "../lib/helm";
import { resolveMobilePodLabel } from "../lib/stream-store";
import { useThemeColors } from "../lib/theme";
import { Feedback, ListRow, ModalSheet, StatusDot } from "./ui";

/** Picks the computer this chat runs on from its next message on: Auto (`null`) leaves it to the owner's order. */
export function RunOnSheet({ visible, value, onPick, onClose }: {
  visible: boolean; value?: PodId; onPick: (podId: PodId | null) => void; onClose: () => void;
}) {
  const c = useThemeColors();
  const { pod, connection, pods } = useHelm();
  const names = usePodNames();
  const live = connection.state === "online";
  const [computers, setComputers] = useState<RunComputer[]>(() => pod.cached("mesh.pods.list", {})?.computers ?? []);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible || !live) return;
    let active = true;
    void pod.rpc("mesh.pods.list", {}).then((result) => { if (active) { setComputers(result.computers); setError(undefined); } })
      .catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, live, pod, visible]);
  const pick = (podId: PodId | null) => { onPick(podId); onClose(); };
  const mark = (chosen: boolean) => <Text style={{ color: c.accent, fontSize: 16, fontWeight: "800" }}>{chosen ? "✓" : ""}</Text>;
  return (
    <ModalSheet visible={visible} onClose={onClose} title="Run on">
      <ListRow title="Auto" subtitle="Helm picks the computer, and another one goes on when it sleeps" right={mark(!value)} onPress={() => pick(null)} />
      {computers.filter(({ podId, off }) => !off || podId === value).map(({ podId, online, off }) => (
        <ListRow
          key={podId} title={resolveMobilePodLabel(podId, names, pods)!} left={<StatusDot tone={online ? "green" : "neutral"} />}
          subtitle={off ? "Runs no agents now. Choose another computer." : online ? undefined : "Offline. The chat waits for this computer."}
          right={mark(value === podId)} onPress={() => pick(podId)}
        />
      ))}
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
