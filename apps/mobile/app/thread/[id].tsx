import { useLocalSearchParams } from "expo-router";
import type { ThreadId } from "@helm/protocol";
import { ThreadScreenView } from "../../src/components/chat/ThreadScreenView";

export default function ThreadScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const threadId = (params.id ? String(params.id) : undefined) as ThreadId | undefined;
  return <ThreadScreenView threadId={threadId} />;
}
