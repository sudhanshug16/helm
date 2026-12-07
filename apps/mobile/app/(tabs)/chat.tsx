import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder,
} from "expo-audio";
import type { AgentId, AgentRole, Attachment, Thread, ThreadMessage } from "@helm/protocol";
import { Button, ConnectPodCard, Feedback, Field, Panel, Screen, ui } from "../../src/components/ui";
import { errorText, useHelm } from "../../src/lib/helm";
import { voiceAttachment } from "../../src/lib/voice";

const threadTitle = "Mobile chat";
const maxRecordingMs = 15_000;
const threadQuery = (roleId: AgentId) => ({ roleId, status: "active" as const, limit: 40 });
const messagesQuery = (threadId: Thread["id"]) => ({ threadId, limit: 60 });
const isMobileChat = (thread: Thread) => thread.kind === "side_chat" && thread.title === threadTitle;

export default function Chat() {
  const { pod, connection, refresh } = useHelm("thread message run");
  const live = connection.state === "online";
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const [findingThread, setFindingThread] = useState(false);
  const [roleId, setRoleId] = useState<AgentId>();
  const [thread, setThread] = useState<Thread>();
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [delta, setDelta] = useState<{ id: string; text: string }>();
  const [draft, setDraft] = useState("");
  const [attachment, setAttachment] = useState<Attachment>();
  const [recording, setRecording] = useState(false);
  const [audioBusy, setAudioBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const audioTransition = useRef(false);
  const ready = loadedRevision === connection.revision;
  const cachedRoles = pod.cached("agents.list", {})?.roles;
  const visibleRoles = ready ? roles : cachedRoles ?? [];
  const selection = visibleRoles.find((role) => role.id === roleId) ?? visibleRoles[0];
  const selectedId = selection?.id;
  const currentThread = ready && thread?.roleId === selectedId ? thread : undefined;
  const threadId = currentThread?.id;
  const cachedThread = !live && !threadId && selectedId
    ? pod.cached("threads.list", threadQuery(selectedId))?.items.find(isMobileChat)
    : undefined;
  const visibleMessages = threadId ? messages : cachedThread
    ? [...(pod.cached("threads.messages", messagesQuery(cachedThread.id))?.items ?? [])].reverse()
    : [];
  const visibleDelta = live && threadId ? delta : undefined;

  useEffect(() => {
    if (!live) return;
    let active = true;
    let generation = 0;
    const load = () => {
      const request = ++generation;
      void pod.rpc("agents.list", {}).then(({ roles: items }) => {
        if (active && request === generation) {
          setRoles(items);
          setLoadedRevision(connection.revision);
        }
      }).catch((failure) => { if (active && request === generation) setError(errorText(failure)); });
    };
    const off = pod.onEvent((event) => {
      if (event.type !== "agent.deleted") return;
      setRoles((items) => items.filter((item) => item.id !== event.agentId));
      load();
    });
    load();
    return () => { active = false; off(); };
  }, [connection.revision, connection.streaming, live, pod]);

  useEffect(() => {
    if (!live) return;
    let active = true;
    setThread(undefined);
    setMessages([]);
    setDelta(undefined);
    if (selectedId) {
      setFindingThread(true);
      void pod.rpc("threads.list", threadQuery(selectedId)).then(({ items }) => {
        if (active) setThread(items.find(isMobileChat));
      }).catch((failure) => { if (active) setError(errorText(failure)); })
        .finally(() => { if (active) setFindingThread(false); });
    } else {
      setFindingThread(false);
    }
    return () => { active = false; };
  }, [connection.revision, live, pod, selectedId]);

  useEffect(() => {
    if (!threadId || !live) return;
    let active = true;
    void pod.rpc("threads.messages", messagesQuery(threadId)).then(({ items }) => {
      if (active) setMessages([...items].reverse());
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [threadId, live, pod, refresh]);

  useEffect(() => {
    if (!live || !threadId) return;
    return pod.onEvent((event) => {
      if (event.type === "thread.updated" && event.thread.id === threadId) setThread(event.thread);
      if (event.type === "message.delta" && event.threadId === threadId) {
        setDelta((previous) => ({
          id: event.messageId, text: (previous?.id === event.messageId ? previous.text : "") + event.delta,
        }));
      }
      if (event.type === "message.created" && event.message.threadId === threadId) {
        const message = event.message;
        setDelta((previous) => previous?.id === message.id ? undefined : previous);
        setMessages((items) => items.some((item) => item.id === message.id) ? items : [...items, message]);
      }
    });
  }, [live, pod, threadId]);
  useEffect(() => () => { clearTimeout(timer.current); }, []);

  async function getVoice() {
    if (audioTransition.current) return;
    audioTransition.current = true;
    clearTimeout(timer.current);
    setAudioBusy(true);
    try {
      await recorder.stop();
      if (!recorder.uri) throw new Error("No audio was recorded");
      setAttachment(await voiceAttachment(recorder.uri));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      await setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
      setRecording(false);
      setAudioBusy(false);
      audioTransition.current = false;
    }
  }

  async function record() {
    if (audioTransition.current) return;
    if (recording) {
      await getVoice();
      return;
    }
    if (!live || !selection) return;
    audioTransition.current = true;
    setAudioBusy(true);
    setError("");
    try {
      if (!(await requestRecordingPermissionsAsync()).granted) throw new Error("Allow microphone access to record a voice burst");
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      setRecording(true);
      timer.current = setTimeout(() => void getVoice(), maxRecordingMs);
    } catch (failure) {
      setError(errorText(failure));
      await setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
    } finally {
      setAudioBusy(false);
      audioTransition.current = false;
    }
  }

  async function send() {
    const text = draft.trim();
    if (!live || !selection || (!text && !attachment) || sending || audioBusy || recording || findingThread) return;
    setSending(true);
    setError("");
    try {
      const active = currentThread?.status === "active" ? currentThread :
        (await pod.rpc("threads.create", { roleId: selection.id, title: threadTitle, kind: "side_chat" })).thread;
      if (pod.getSnapshot().revision !== connection.revision) throw new Error("Pod connection changed");
      if (active.id !== threadId) {
        setMessages([]);
        setDelta(undefined);
        setThread(active);
      }
      const { message } = await pod.rpc("threads.send", {
        threadId: active.id, content: text || "Voice burst", attachments: attachment ? [attachment] : [],
      });
      setMessages((items) => items.some((item) => item.id === message.id) ? items : [...items, message]);
      setDraft("");
      setAttachment(undefined);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  if (!live && cachedRoles === undefined) {
    return <Screen title="Agent Chat" badge="Offline"><ConnectPodCard /></Screen>;
  }

  const badge = live ? "Live" : "Cached";
  if (!selection) {
    return (
      <Screen title="Agent Chat" badge={badge}>
        {ready || cachedRoles !== undefined
          ? <Panel title="No roles yet" />
          : !error && <Panel title="Loading roles…" />}
        <Feedback text={error} error />
      </Screen>
    );
  }

  return (
    <Screen title="Agent Chat" badge={badge}>
      <View style={ui.stack}>
        <Text style={ui.label}>Agent</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={ui.actions}>
          {visibleRoles.map((role) => <Button key={role.id} label={role.name} tone={role.id === selectedId ? "primary" : "normal"}
            disabled={sending} onPress={() => setRoleId(role.id)} />)}
        </ScrollView>
        <Text style={ui.muted}>{selection.description}</Text>
      </View>
      <View style={ui.stack}>
        {visibleMessages.length === 0 && !visibleDelta && (
          <Panel><Text style={ui.muted}>{live ? "Send a message to begin." : "No cached messages"}</Text></Panel>
        )}
        {visibleMessages.map((message) => {
          const owner = message.authorType === "owner";
          return (
            <View key={message.id} style={[ui.panel, { maxWidth: "96%", alignSelf: owner ? "flex-end" : "flex-start" }]}>
              <Text style={ui.mono}>{owner ? "You" : message.authorName || "Helm"}</Text>
              <Text style={ui.body} selectable>{message.content}</Text>
              {message.attachments.some((item) => item.name === "Voice burst") && <Text style={ui.muted}>Voice burst attached</Text>}
            </View>
          );
        })}
        {visibleDelta && !visibleMessages.some((item) => item.id === visibleDelta.id) && (
          <Panel><Text style={ui.body}>{visibleDelta.text}</Text></Panel>
        )}
      </View>
      {live && (
        <Panel>
          <Field label="Message" placeholder={`Ask ${selection.name}…`} multiline
            value={draft} onChangeText={setDraft} maxLength={8_000} />
          {attachment && <View style={ui.spread}>
            <Text style={ui.muted}>Voice burst ready</Text>
            <Button label="Remove" onPress={() => setAttachment(undefined)} />
          </View>}
          <View style={ui.spread}>
            <Button label={recording ? "Stop recording" : "Record voice"} tone={recording ? "danger" : "normal"}
              disabled={sending || audioBusy} onPress={() => void record()} />
            <Button label={sending ? "Sending…" : "Send"} tone="primary"
              disabled={(!draft.trim() && !attachment) || sending || audioBusy || recording || findingThread} onPress={() => void send()} />
          </View>
        </Panel>
      )}
      <Feedback text={error} error />
    </Screen>
  );
}
