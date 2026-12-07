import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Link } from "expo-router";
import type { Task, TaskStatus } from "@helm/protocol";
import { Button, Feedback, Field, Panel, Screen, colors, ui } from "../../src/components/ui";
import { demoTasks } from "../../src/lib/demo";
import { errorText, useHelm } from "../../src/lib/helm";

const taskQuery = { status: ["working", "needs_decision", "ready", "backlog"] satisfies TaskStatus[], limit: 60 };
const statuses: Partial<Record<TaskStatus, string>> = {
  working: "Working", needs_decision: "Needs decision", ready: "Ready", backlog: "Backlog",
};

export default function Board() {
  const { pod, connection, queued, refresh } = useHelm("task");
  const live = connection.state === "online";
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [demo, setDemo] = useState(demoTasks);
  const cached = live ? undefined : pod.cached("tasks.list", taskQuery)?.items;
  const visible = live ? (loadedRevision === connection.revision ? tasks : []) : cached ?? demo;
  const attention = visible.filter((task) => task.status === "needs_decision");

  useEffect(() => {
    if (!live) return;
    let active = true;
    void pod.rpc("tasks.list", taskQuery).then((result) => {
      if (active) {
        setTasks(result.items);
        setLoadedRevision(connection.revision);
      }
    }).catch((error) => {
      if (active) setFeedback({ text: errorText(error), error: true });
    });
    return () => { active = false; };
  }, [connection.revision, live, pod, refresh]);

  async function add() {
    const title = draft.trim();
    if (!title || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      if (!pod.getSettings()) {
        const id = String(Date.now()).padStart(26, "0");
        const now = new Date().toISOString();
        setDemo((items) => [{
          id: `task_${id}`, key: `T-${items.length + 20}`, title, status: "backlog", domain: "engineering", priority: "normal",
          description: "", assigneeRoleIds: [], labels: [], createdAt: now, updatedAt: now, createdBy: "demo",
        }, ...items]);
        setFeedback({ text: "Added to the demo board" });
      } else {
        const result = await pod.quickAdd({ title });
        if (result) setTasks((items) => [result.task, ...items.filter((item) => item.id !== result.task.id)]);
        setFeedback({ text: result ? "Task added" : "Task queued until the pod reconnects" });
      }
      setDraft("");
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen title="Board" subtitle="Active tasks" badge={live ? "Live" : cached ? "Cached" : "Demo"}>
      <Panel>
        <View style={ui.spread}>
          <Text style={[ui.label, { color: colors.gold }]}>Needs Your Attention</Text>
          <Link href="/inbox" style={ui.mono}>Open inbox ↗</Link>
        </View>
        <Text style={ui.body}>{attention.length ? attention[0]?.title : "No tasks awaiting a decision"}</Text>
        {attention.length > 1 && <Text style={ui.muted}>{attention.length - 1} more awaiting review</Text>}
      </Panel>
      <View style={ui.actions}>
        <View style={{ flex: 1, minWidth: 180 }}>
          <Field label="Quick-add task" placeholder="What needs doing?" value={draft} onChangeText={setDraft} maxLength={300}
            returnKeyType="done" onSubmitEditing={() => void add()} />
        </View>
        <View style={{ alignSelf: "flex-end" }}>
          <Button label="Add task" tone="primary" disabled={!draft.trim() || busy} onPress={() => void add()} />
        </View>
      </View>
      <Feedback {...feedback} />
      {queued.length > 0 && (
        <Panel title="Offline queue">
          {queued.map((entry) => (
            <View key={entry.id} style={ui.spread}>
              <Text style={[ui.body, { flex: 1 }]}>{entry.title}</Text>
              <Text style={entry.state === "failed" ? ui.error : ui.muted}>
                {entry.state === "failed" ? "Sync unconfirmed" : entry.state === "sending" ? "Syncing…" : "Queued"}
              </Text>
            </View>
          ))}
          <Text style={ui.muted}>Queued tasks stay in this app session.</Text>
        </Panel>
      )}
      {visible.map((task) => (
        <View key={task.id} style={ui.panelClear}>
          <View style={ui.spread}>
            <Text style={ui.mono}>{task.key}</Text>
            <Text style={[ui.muted, task.status === "needs_decision" && { color: colors.gold }]}>{statuses[task.status]}</Text>
          </View>
          <Text style={ui.body}>{task.title}</Text>
          <Text style={ui.muted}>{task.domain} · {task.priority} priority</Text>
        </View>
      ))}
      {visible.length === 0 && <Text style={ui.muted}>No active tasks.</Text>}
    </Screen>
  );
}
