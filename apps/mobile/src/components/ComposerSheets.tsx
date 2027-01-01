import { useEffect, useState } from "react";
import { Text } from "react-native";
import type { PodId, PodNode } from "@helm/protocol";
import type { LocalFile } from "../lib/outbox";
import { MAX_ATTACHMENT_BYTES, pickFiles } from "../lib/device-files";
import { errorText, useHelm } from "../lib/helm";
import { useThemeColors } from "../lib/theme";
import { Feedback, ListRow, ModalSheet, StatusDot } from "./ui";

export interface Machine {
  id: PodId;
  name: string;
}

/** Picks the machine that runs the next message: Auto leaves it to Helm. */
export function RunOnSheet({ visible, value, onPick, onClose }: {
  visible: boolean; value?: Machine; onPick: (machine: Machine | undefined) => void; onClose: () => void;
}) {
  const c = useThemeColors();
  const { pod, connection } = useHelm();
  const live = connection.state === "online";
  const [pods, setPods] = useState<PodNode[]>(() => pod.cached("mesh.pods.list", {})?.pods ?? []);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible || !live) return;
    let active = true;
    void pod.rpc("mesh.pods.list", {}).then((result) => { if (active) { setPods(result.pods); setError(undefined); } })
      .catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, live, pod, visible]);
  const pick = (machine: Machine | undefined) => { onPick(machine); onClose(); };
  const mark = (chosen: boolean) => <Text style={{ color: c.accent, fontSize: 16, fontWeight: "800" }}>{chosen ? "✓" : ""}</Text>;
  return (
    <ModalSheet visible={visible} onClose={onClose} title="Run on">
      <ListRow title="Auto" subtitle="Helm picks the machine" right={mark(!value)} onPress={() => pick(undefined)} />
      {pods.map((node) => (
        <ListRow
          key={node.id} title={node.name} left={<StatusDot tone={node.status === "online" ? "green" : "neutral"} />}
          subtitle={node.status === "online" ? undefined : `${node.status === "offline" ? "Offline" : "Partly working"}. The run waits until this machine takes it.`}
          right={mark(value?.id === node.id)} onPress={() => pick({ id: node.id, name: node.name })}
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
