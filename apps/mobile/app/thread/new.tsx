import { useCallback, useState } from "react";
import { newId, type RunOn, type ThreadId } from "@helm/protocol";
import { ThreadScreenView } from "../../src/components/chat/ThreadScreenView";
import { chats, pod } from "../../src/lib/helm";

export default function NewChatScreen() {
  const [threadId, setThreadId] = useState<ThreadId>();

  const createThread = useCallback(async (runOn?: RunOn | null): Promise<ThreadId> => {
    const id = newId("thread");
    const { thread } = await pod.rpc("threads.create", {
      id,
      title: "",
      kind: "side_chat",
      ...(runOn ? (runOn.only ? { pinnedPodId: runOn.podId } : { firstPodId: runOn.podId }) : {}),
    });
    chats.save({ threads: [thread] });
    setThreadId(thread.id);
    return thread.id;
  }, []);

  return <ThreadScreenView threadId={threadId} autoFocus onCreateThread={createThread} />;
}
