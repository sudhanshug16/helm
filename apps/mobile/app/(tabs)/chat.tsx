import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder,
} from "expo-audio";
import type { AgentId, Attachment, Thread, ThreadMessage } from "@helm/protocol";
import { Button, Feedback, Field, Panel, Screen, ui } from "../../src/components/ui";
import { demoRoles } from "../../src/lib/demo";
import { errorText, useHelm } from "../../src/lib/helm";
import { voiceAttachment } from "../../src/lib/voice";

const threadTitle = "Mobile chat";
const maxRecordingMs = 15_000;
type Role = (typeof demoRoles)[number];
type Bubble = { id: string; name: string; text: string; owner: boolean; voice?: boolean };

export default function Chat() {
  const { pod, connection, refresh } = useHelm("thread message run");
  const live = connection.state === "online";
  const [roles, setRoles] = useState<Role[]>([]);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const [findingThread, setFindingThread] = useState(false);
  const [roleId, setRoleId] = useState<AgentId>();
  const [thread, setThread] = useState<Thread>();
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [sampleChat, setSampleChat] = useState<Bubble[]>([]);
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
  const visibleRoles = live ? (loadedRevision === connection.revision ? roles : []) : demoRoles;
  const selection = visibleRoles.find((role) => role.id === roleId) ?? visibleRoles[0];
  const selectedId = selection?.id;
  const visibleBubbles: Bubble[] = live ? (loadedRevision === connection.revision ? messages : []).map((message) => ({
    id: message.id, name: message.authorName || "Helm", text: message.content, owner: message.authorType === "owner",
    voice: message.attachments.some((item) => item.name === "Voice burst"),
  })) : sampleChat;

  useEffect(() => {
    if (!live) return;
    let active = true;
    void pod.rpc("agents.list", {}).then(({ roles: items }) => {
      if (active) {
        setRoles(items.map(({ id, name, description }) => ({ id, name, description })));
        setLoadedRevision(connection.revision);
      }
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, live, pod]);

  useEffect(() => {
    let active = true;
    setThread(undefined);
    setMessages([]);
    setSampleChat([]);
    setDelta(undefined);
    if (live && selectedId) {
      setFindingThread(true);
      void pod.rpc("threads.list", { roleId: selectedId, status: "active", limit: 40 }).then(({ items }) => {
        if (active) setThread(items.find((item) => item.kind === "side_chat" && item.title === threadTitle));
      }).catch((failure) => { if (active) setError(errorText(failure)); })
        .finally(() => { if (active) setFindingThread(false); });
    } else {
      setFindingThread(false);
    }
    return () => { active = false; };
  }, [connection.revision, live, pod, selectedId]);

  const threadId = thread?.id;
  useEffect(() => {
    if (!threadId || !live) return;
    let active = true;
    void pod.rpc("threads.messages", { threadId, limit: 60 }).then(({ items }) => {
      if (active) setMessages([...items].reverse());
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [threadId, live, pod, refresh]);

  useEffect(() => {
    if (!threadId) return;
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
  }, [pod, threadId]);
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
    if (!selection || (!text && !attachment) || sending || audioBusy || recording || findingThread) return;
    setSending(true);
    setError("");
    try {
      if (live) {
        const active = thread?.roleId === selection.id && thread.status === "active" ? thread :
          (await pod.rpc("threads.create", { roleId: selection.id, title: threadTitle, kind: "side_chat" })).thread;
        if (active.id !== thread?.id) {
          setMessages([]);
          setDelta(undefined);
          setThread(active);
        }
        const { message } = await pod.rpc("threads.send", {
          threadId: active.id, content: text || "Voice burst", attachments: attachment ? [attachment] : [],
        });
        setMessages((items) => items.some((item) => item.id === message.id) ? items : [...items, message]);
      } else {
        const id = Date.now();
        setSampleChat((items) => [...items,
          { id: `${id}-owner`, name: "You", text: text || "Voice burst", owner: true, voice: Boolean(attachment) },
          { id: `${id}-demo`, name: selection.name, text: "Pair a pod from Device to start a live conversation.", owner: false },
        ]);
      }
      setDraft("");
      setAttachment(undefined);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  return (
    <Screen title="Agent Chat" badge={live ? "Live" : "Demo"}>
      <View style={ui.stack}>
        <Text style={ui.label}>Role Pack</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={ui.actions}>
          {visibleRoles.map((role) => <Button key={role.id} label={role.name} tone={role.id === selectedId ? "primary" : "normal"}
            disabled={sending} onPress={() => setRoleId(role.id)} />)}
        </ScrollView>
        {selection && <Text style={ui.muted}>{selection.description}</Text>}
      </View>
      <View style={ui.stack}>
        {visibleBubbles.length === 0 && !delta && <Panel><Text style={ui.muted}>Send a message to begin.</Text></Panel>}
        {visibleBubbles.map((item) => (
          <View key={item.id} style={[ui.panel, { maxWidth: "96%", alignSelf: item.owner ? "flex-end" : "flex-start" }]}>
            <Text style={ui.mono}>{item.owner ? "You" : item.name}</Text>
            <Text style={ui.body} selectable>{item.text}</Text>
            {item.voice && <Text style={ui.muted}>Voice burst attached</Text>}
          </View>
        ))}
        {delta && !messages.some((item) => item.id === delta.id) && (
          <Panel><Text style={ui.body}>{delta.text}</Text></Panel>
        )}
      </View>
      <Panel>
        <Field label="Message" placeholder={selection ? `Ask ${selection.name}…` : "Choose a role"} multiline
          value={draft} onChangeText={setDraft} maxLength={8_000} />
        {attachment && <View style={ui.spread}>
          <Text style={ui.muted}>Voice burst ready</Text>
          <Button label="Remove" onPress={() => setAttachment(undefined)} />
        </View>}
        <View style={ui.spread}>
          <Button label={recording ? "Stop recording" : "Record voice"} tone={recording ? "danger" : "normal"}
            disabled={sending || audioBusy} onPress={() => void record()} />
          <Button label={sending ? "Sending…" : "Send"} tone="primary"
            disabled={!selection || (!draft.trim() && !attachment) || sending || audioBusy || recording || findingThread} onPress={() => void send()} />
        </View>
      </Panel>
      <Feedback text={error} error />
    </Screen>
  );
}
