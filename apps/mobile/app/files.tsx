import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Share, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { HubFleetSyncStatus, WorkspaceFileEntry } from "@helm/protocol";
import {
  BackHeader, Banner, Button, Chip, Feedback, Field, ModalSheet, OfflineBanner, Panel, monoFont, useUi,
} from "../src/components/ui";
import { canUseFiles, pickFiles, saveToPhone, uploadToCloud } from "../src/lib/device-files";
import { freeName, mimeTypeOf } from "../src/lib/file-names";
import { errorText, usePods } from "../src/lib/helm";
import type { PodClient } from "../src/lib/pod-client";
import { useThemeColors } from "../src/lib/theme";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function listFolder(pod: PodClient, dir: string): Promise<WorkspaceFileEntry[]> {
  const settings = pod.getSettings();
  if (!settings) return [];
  const res = await fetch(`${settings.url}/api/files/list${dir ? `?path=${encodeURIComponent(dir)}` : ""}`, {
    headers: { authorization: `Bearer ${settings.token}` },
  });
  const json = (await res.json()) as { entries?: WorkspaceFileEntry[]; error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return Array.isArray(json.entries) ? json.entries : [];
}

export default function CloudFilesScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod, pods } = usePods();
  const online = connection.state === "online";

  const [dir, setDir] = useState("");
  /** The folder on screen. A list of another one, which arrives late, is dropped. */
  const shownDir = useRef(dir);
  shownDir.current = dir;
  const [listing, setListing] = useState<{ dir: string; entries: WorkspaceFileEntry[] }>({ dir, entries: [] });
  const entries = listing.dir === dir ? listing.entries : [];
  const [fleetStatus, setFleetStatus] = useState<HubFleetSyncStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [creating, setCreating] = useState<"file" | "folder" | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [bodyInput, setBodyInput] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string>();

  const loadDir = useCallback(async (targetDir: string) => {
    // An upload or a delete that ends after the owner went to another folder.
    if (shownDir.current !== targetDir) return;
    setLoading(true);
    try {
      const listed = await listFolder(pod, targetDir);
      if (shownDir.current !== targetDir) return;
      setListing({ dir: targetDir, entries: listed });
      setFeedback(undefined);
      void pod.callSystem("hub.sync.fleetStatus", {}).then((st) => setFleetStatus(st)).catch(() => undefined);
    } catch (err) {
      if (shownDir.current === targetDir) setFeedback({ text: errorText(err), error: true });
    } finally {
      if (shownDir.current === targetDir) setLoading(false);
    }
  }, [pod]);

  useEffect(() => {
    if (online) void loadDir(dir);
  }, [dir, loadDir, online]);

  async function refresh() {
    setRefreshing(true);
    try {
      await loadDir(dir);
    } finally {
      setRefreshing(false);
    }
  }

  async function syncNow() {
    if (busy) return;
    setBusy("sync");
    try {
      const res = await pod.callSystem("hub.files.syncNow", {});
      await loadDir(dir);
      setFeedback({ text: `Synced · ↑${res.files.uploaded} ↓${res.files.downloaded} files` });
    } catch (err) {
      setFeedback({ text: errorText(err), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function downloadEntry(entry: WorkspaceFileEntry) {
    if (busy) return;
    setBusy(`save-${entry.path}`);
    try {
      const place = await saveToPhone(pod, `/api/files/content?path=${encodeURIComponent(entry.path)}`, entry.name, mimeTypeOf(entry.name));
      setFeedback(place ? { text: `Saved ${entry.name} to ${place}` } : undefined);
    } catch (err) {
      setFeedback({ text: errorText(err), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function uploadPicked(kind: "photos" | "files") {
    if (busy) return;
    setBusy(kind);
    try {
      const files = await pickFiles(kind);
      if (!files.length) return;
      // Not the list on screen, which can be as old as the picker was open.
      const taken = new Set((await listFolder(pod, dir)).map((entry) => entry.name));
      for (const [index, file] of files.entries()) {
        setFeedback({ text: `Uploading ${index + 1} of ${files.length}: ${file.name}` });
        await uploadToCloud(pod, dir, file, taken);
      }
      await loadDir(dir);
      setFeedback({ text: `Uploaded ${files.length} file${files.length === 1 ? "" : "s"}` });
    } catch (err) {
      setFeedback({ text: errorText(err), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function shareEntry(entry: WorkspaceFileEntry) {
    const settings = pod.getSettings();
    if (!settings) return;
    setBusy(`share-${entry.path}`);
    try {
      const res = await fetch(`${settings.url}/api/files/content?path=${encodeURIComponent(entry.path)}`, {
        headers: { authorization: `Bearer ${settings.token}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const mime = res.headers.get("content-type") ?? "";
      if (mime.startsWith("text/") || mime.includes("json")) {
        const text = await res.text();
        await Share.share({ title: entry.name, message: text });
      } else {
        throw new Error("Only text can be shared. Save the file to the phone instead.");
      }
    } catch (err) {
      setFeedback({ text: errorText(err), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function submitCreate() {
    const settings = pod.getSettings();
    const cleanName = nameInput.split(/[\\/]+/).filter((part) => part.trim()).join("/").trim();
    if (!settings || !cleanName || !creating) return;
    const relPath = dir ? `${dir}/${cleanName}` : cleanName;
    setBusy("create");
    try {
      if (creating === "folder") {
        const res = await fetch(`${settings.url}/api/files/mkdir`, {
          method: "POST",
          headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/json" },
          body: JSON.stringify({ path: relPath }),
        });
        if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? `HTTP ${res.status}`);
        setFeedback({ text: `Created folder ${cleanName}` });
      } else {
        // Asked here too, of the folder the name leads to: an older pod does not refuse, it replaces the file that is there.
        const slash = relPath.lastIndexOf("/");
        const name = relPath.slice(slash + 1);
        const taken = (await listFolder(pod, relPath.slice(0, Math.max(slash, 0)))).map((entry) => entry.name);
        if (freeName(name, taken) !== name) throw new Error(`${relPath} already exists`);
        const res = await fetch(`${settings.url}/api/files/content?path=${encodeURIComponent(relPath)}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/octet-stream" },
          body: bodyInput,
        });
        if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? `HTTP ${res.status}`);
        setFeedback({ text: `Uploaded ${cleanName} (syncing to ~/Helm/Cloud)` });
      }
      setCreating(null);
      setNameInput("");
      setBodyInput("");
      await loadDir(dir);
    } catch (err) {
      setFeedback({ text: errorText(err), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function deleteEntry(entry: WorkspaceFileEntry) {
    const settings = pod.getSettings();
    if (!settings) return;
    if (confirmDelete !== entry.path) {
      setConfirmDelete(entry.path);
      return;
    }
    setConfirmDelete(undefined);
    setBusy(`del-${entry.path}`);
    try {
      const res = await fetch(`${settings.url}/api/files/entry?path=${encodeURIComponent(entry.path)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${settings.token}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setFeedback({ text: `Removed ${entry.name}` });
      await loadDir(dir);
    } catch (err) {
      setFeedback({ text: errorText(err), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  const parts = dir ? dir.split("/") : [];

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Cloud Files" subtitle={dir ? `~/Helm/Cloud/${dir}` : "~/Helm/Cloud (synced across your computers)"} />
      <ScrollView
        contentContainerStyle={s.page}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} />}
      >
        <Feedback {...feedback} />

        {!online ? (
          <OfflineBanner
            computerName={pods.find((saved) => saved.url === connection.url)?.name}
            whatWorks="Cloud files load when your computer reconnects. Your saved chats remain readable on this phone."
            onRetry={() => {
              setRefreshing(true);
              void pod.refreshHealth().then(() => loadDir(dir)).finally(() => setRefreshing(false));
            }}
            retrying={refreshing}
            showSavedChats
          />
        ) : (
          <>
            {fleetStatus && fleetStatus.activeTransfers.length > 0 ? (
              <Banner
                tone="accent"
                title="Fleet sync in progress"
                body={fleetStatus.activeTransfers.map((t) => `${t.podName} ${t.direction === "upload" ? "uploading" : "downloading"} ${t.path}`).join(" · ")}
              />
            ) : null}

            <Panel>
              <View style={s.actions}>
                {canUseFiles ? <Button size="sm" tone="primary" label="Upload photos" loading={busy === "photos"} onPress={() => void uploadPicked("photos")} /> : null}
                {canUseFiles ? <Button size="sm" tone="primary" label="Upload files" loading={busy === "files"} onPress={() => void uploadPicked("files")} /> : null}
                <Button size="sm" label="+ New note" onPress={() => { setNameInput(""); setBodyInput(""); setFeedback(undefined); setCreating("file"); }} />
                <Button size="sm" label="+ Folder" onPress={() => { setNameInput(""); setFeedback(undefined); setCreating("folder"); }} />
                <Button size="sm" label="Sync now" loading={busy === "sync"} onPress={() => void syncNow()} />
              </View>
              {fleetStatus ? (
                <Text style={[s.muted, { fontFamily: monoFont, fontSize: 11 }]}>
                  Storage ({fleetStatus.storageBackend.toUpperCase()}): {formatBytes(fleetStatus.usedBytes)} / {(fleetStatus.quotaBytes / 1024 ** 3).toFixed(0)} GB
                </Text>
              ) : null}
              {dir ? (
                <View style={[s.row, s.divider, { flexWrap: "wrap", gap: 6 }]}>
                  <Chip label="Cloud" onPress={() => setDir("")} />
                  {parts.map((part, idx) => {
                    const target = parts.slice(0, idx + 1).join("/");
                    return <Chip key={target} label={part} selected={idx === parts.length - 1} onPress={() => setDir(target)} />;
                  })}
                </View>
              ) : null}
            </Panel>

            <Panel>
              <View style={s.spread}>
                <Text style={s.subheading}>{dir ? parts.at(-1) : "Cloud root"}</Text>
                <Text style={s.muted}>{loading ? "Loading…" : `${entries.length} item${entries.length === 1 ? "" : "s"}`}</Text>
              </View>
              {entries.length === 0 && !loading ? (
                <Text style={s.muted}>No files in this folder yet. Drop files in ~/Helm/Cloud on your computer or upload them above.</Text>
              ) : entries.map((entry) => (
                <View key={entry.path} style={[s.stack, s.divider]}>
                  <Pressable onPress={() => entry.kind === "dir" ? setDir(entry.path) : void downloadEntry(entry)} disabled={entry.kind === "file" && !canUseFiles}>
                    <View style={s.spread}>
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={s.label} numberOfLines={1}>{entry.kind === "dir" ? `📁 ${entry.name}` : `📄 ${entry.name}`}</Text>
                        <Text style={[s.muted, { fontFamily: monoFont, fontSize: 11 }]}>
                          {entry.kind === "dir" ? "Folder" : `${formatBytes(entry.sizeBytes)} · ${new Date(entry.mtimeMs).toLocaleDateString()}`}
                        </Text>
                      </View>
                      {entry.kind === "dir" ? <Text style={{ color: c.muted, fontSize: 20 }}>›</Text> : null}
                    </View>
                  </Pressable>
                  {entry.kind === "file" ? (
                    <View style={s.actions}>
                      <Button size="sm" tone="primary" label="Save to phone" loading={busy === `save-${entry.path}`} disabled={!canUseFiles} onPress={() => void downloadEntry(entry)} />
                      <Button size="sm" label="Share" loading={busy === `share-${entry.path}`} onPress={() => void shareEntry(entry)} />
                      <Button
                        size="sm"
                        tone={confirmDelete === entry.path ? "danger" : "ghost"}
                        label={confirmDelete === entry.path ? "Confirm delete" : "Delete"}
                        loading={busy === `del-${entry.path}`}
                        onPress={() => void deleteEntry(entry)}
                      />
                    </View>
                  ) : null}
                </View>
              ))}
            </Panel>
          </>
        )}
      </ScrollView>

      <ModalSheet
        visible={creating !== null}
        onClose={() => setCreating(null)}
        title={creating === "folder" ? "New folder" : "New note"}
        footer={(
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Cancel" onPress={() => setCreating(null)} />
            <Button tone="primary" label={creating === "folder" ? "Create folder" : "Upload"} loading={busy === "create"}
              disabled={!nameInput.trim()} onPress={() => void submitCreate()} />
          </View>
        )}
      >
        {feedback?.error ? <Feedback {...feedback} /> : null}
        <Field label={creating === "folder" ? "Folder name" : "File name"} placeholder={creating === "folder" ? "reports" : "note.md"}
          value={nameInput} onChangeText={setNameInput} autoCapitalize="none" autoCorrect={false} />
        {creating === "file" ? (
          <Field label="Content" placeholder="Write or paste content…" value={bodyInput} onChangeText={setBodyInput} multiline />
        ) : null}
      </ModalSheet>
    </SafeAreaView>
  );
}
