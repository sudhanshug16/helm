import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Share, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import type { HubFleetSyncStatus, WorkspaceFileEntry } from "@helm/protocol";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, Icon, IconButton, Menu, Row, ScreenHeader, Section, Sheet, Text,
  type MenuItem,
} from "../src/components/kit";
import { OfflineStrip } from "../src/components/TaskPrimitives";
import { canUseFiles, pickFiles, saveToPhone, uploadToCloud } from "../src/lib/device-files";
import { freeName, mimeTypeOf } from "../src/lib/file-names";
import { pod, useConnection, useSavedPods } from "../src/lib/helm";
import type { PodClient } from "../src/lib/pod-client";
import { layout, radius, space, useThemeColors } from "../src/lib/theme";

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
  const router = useRouter();
  const c = useThemeColors();
  const connection = useConnection();
  const pods = useSavedPods();
  const online = connection.state === "online";

  const [dir, setDir] = useState("");
  const shownDir = useRef(dir);
  shownDir.current = dir;
  const [listing, setListing] = useState<{ dir: string; entries: WorkspaceFileEntry[] }>({ dir, entries: [] });
  const [loadedDir, setLoadedDir] = useState<string>();
  const entries = listing.dir === dir ? listing.entries : [];
  const [fleetStatus, setFleetStatus] = useState<HubFleetSyncStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [creating, setCreating] = useState<"file" | "folder" | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [bodyInput, setBodyInput] = useState("");
  const [createError, setCreateError] = useState<unknown>();
  const [addMenu, setAddMenu] = useState(false);
  const [fileMenu, setFileMenu] = useState<WorkspaceFileEntry>();

  const loadDir = useCallback(async (targetDir: string) => {
    if (shownDir.current !== targetDir) return;
    setLoading(true);
    try {
      const listed = await listFolder(pod, targetDir);
      if (shownDir.current !== targetDir) return;
      setListing({ dir: targetDir, entries: listed });
      setLoadedDir(targetDir);
      setError(undefined);
      void pod.callSystem("hub.sync.fleetStatus", {}).then((st) => setFleetStatus(st)).catch(() => undefined);
    } catch (err) {
      if (shownDir.current === targetDir) setError(err);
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
    setError(undefined);
    try {
      const res = await pod.callSystem("hub.files.syncNow", {});
      await loadDir(dir);
      setNotice(`Synced · ↑${res.files.uploaded} ↓${res.files.downloaded} files`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(undefined);
    }
  }

  async function downloadEntry(entry: WorkspaceFileEntry) {
    if (busy) return;
    setBusy(`save-${entry.path}`);
    setError(undefined);
    try {
      const place = await saveToPhone(pod, `/api/files/content?path=${encodeURIComponent(entry.path)}`, entry.name, mimeTypeOf(entry.name));
      if (place) setNotice(`Saved ${entry.name} to ${place}`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(undefined);
    }
  }

  async function uploadPicked(kind: "photos" | "files") {
    if (busy) return;
    setBusy(kind);
    setError(undefined);
    try {
      const files = await pickFiles(kind);
      if (!files.length) return;
      const taken = new Set((await listFolder(pod, dir)).map((entry) => entry.name));
      for (const [index, file] of files.entries()) {
        setNotice(`Uploading ${index + 1} of ${files.length}: ${file.name}`);
        await uploadToCloud(pod, dir, file, taken);
      }
      await loadDir(dir);
      setNotice(`Uploaded ${files.length} file${files.length === 1 ? "" : "s"}`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(undefined);
    }
  }

  async function shareEntry(entry: WorkspaceFileEntry) {
    const settings = pod.getSettings();
    if (!settings) return;
    setBusy(`share-${entry.path}`);
    setError(undefined);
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
      setError(err);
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
    setCreateError(undefined);
    try {
      if (creating === "folder") {
        const res = await fetch(`${settings.url}/api/files/mkdir`, {
          method: "POST",
          headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/json" },
          body: JSON.stringify({ path: relPath }),
        });
        if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? `HTTP ${res.status}`);
        setNotice(`Created folder ${cleanName}`);
      } else {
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
        setNotice(`Uploaded ${cleanName}`);
      }
      setCreating(null);
      setNameInput("");
      setBodyInput("");
      await loadDir(dir);
    } catch (err) {
      setCreateError(err);
    } finally {
      setBusy(undefined);
    }
  }

  async function deleteEntry(entry: WorkspaceFileEntry) {
    const settings = pod.getSettings();
    if (!settings) return;
    setBusy(`del-${entry.path}`);
    setError(undefined);
    try {
      const res = await fetch(`${settings.url}/api/files/entry?path=${encodeURIComponent(entry.path)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${settings.token}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNotice(`Removed ${entry.name}`);
      await loadDir(dir);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(undefined);
    }
  }

  const parts = dir ? dir.split("/") : [];

  const addMenuItems: MenuItem[] = [
    ...(canUseFiles ? [
      { key: "photos", label: "Upload photos", icon: "image" as const, onPress: () => void uploadPicked("photos") },
      { key: "files", label: "Upload files", icon: "upload" as const, onPress: () => void uploadPicked("files") },
    ] : []),
    {
      key: "note",
      label: "New note",
      icon: "file-text",
      onPress: () => {
        setNameInput("");
        setBodyInput("");
        setCreateError(undefined);
        setCreating("file");
      },
    },
    {
      key: "folder",
      label: "New folder",
      icon: "files",
      onPress: () => {
        setNameInput("");
        setCreateError(undefined);
        setCreating("folder");
      },
    },
  ];

  const fileMenuItems: MenuItem[] = fileMenu ? [
    ...(canUseFiles ? [{ key: "save", label: "Save to phone", icon: "download" as const, onPress: () => void downloadEntry(fileMenu) }] : []),
    { key: "share", label: "Share", icon: "share", onPress: () => void shareEntry(fileMenu) },
    { key: "delete", label: "Delete", icon: "trash", destructive: true, onPress: () => void deleteEntry(fileMenu) },
  ] : [];

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
      <ScreenHeader
        back
        title={dir ? parts.at(-1) ?? "Files" : "Files"}
        subtitle={dir ? `~/Helm/Cloud/${dir}` : undefined}
        onBack={dir ? () => setDir(parts.slice(0, -1).join("/")) : undefined}
        right={
          online ? (
            <>
              <IconButton icon="refresh" accessibilityLabel="Sync now" loading={busy === "sync"} onPress={() => void syncNow()} />
              <Button
                size="sm"
                tone="secondary"
                label="New note"
                accessibilityLabel="+ New note"
                onPress={() => {
                  setNameInput("");
                  setBodyInput("");
                  setCreateError(undefined);
                  setCreating("file");
                }}
              />
              <IconButton icon="plus" accessibilityLabel="More upload options" onPress={() => setAddMenu(true)} />
            </>
          ) : undefined
        }
      />

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} />}
      >
        <View style={styles.inner}>
          {error ? (
            <View style={styles.gutterPad}>
              <ErrorLine error={error} onRetry={() => void loadDir(dir)} onDismiss={() => setError(undefined)} />
            </View>
          ) : null}

          {notice ? (
            <View style={styles.gutterPad}>
              <Text variant="meta" tone="ok">{notice}</Text>
            </View>
          ) : null}

          {!online ? (
            <OfflineStrip
              computerName={pods.find((saved) => saved.url === connection.url)?.name}
              whatWorks="Cloud files load when your computer reconnects. Your saved chats stay readable."
              onRetry={() => {
                setRefreshing(true);
                void pod.refreshHealth().then(() => loadDir(dir)).finally(() => setRefreshing(false));
              }}
              retrying={refreshing}
              onSavedChats={() => router.push("/chat")}
            />
          ) : (
            <>
              {fleetStatus && fleetStatus.activeTransfers.length > 0 ? (
                <View style={[styles.syncStrip, { backgroundColor: c.accentSoft, borderRadius: radius.sm }]}>
                  <Text variant="meta" weight="medium" tone="accent">Fleet sync in progress</Text>
                  <Text variant="caption" tone="muted">
                    {fleetStatus.activeTransfers.map((t) => `${t.podName} ${t.direction === "upload" ? "uploading" : "downloading"} ${t.path}`).join(" · ")}
                  </Text>
                </View>
              ) : null}

              {dir ? (
                <View style={styles.crumbs}>
                  <Pressable accessibilityRole="button" hitSlop={6} onPress={() => setDir("")}>
                    <Text variant="meta" weight="medium" tone="accent">Cloud</Text>
                  </Pressable>
                  {parts.map((part, idx) => {
                    const target = parts.slice(0, idx + 1).join("/");
                    const last = idx === parts.length - 1;
                    return (
                      <View key={target} style={styles.crumbItem}>
                        <Icon name="chevron-right" size={14} color={c.subtle} />
                        <Pressable accessibilityRole="button" hitSlop={6} disabled={last} onPress={() => setDir(target)}>
                          <Text variant="meta" weight={last ? "semibold" : "medium"} tone={last ? "default" : "accent"}>
                            {part}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {fleetStatus ? (
                <View style={styles.gutterPad}>
                  <Text variant="caption" tone="subtle" mono>
                    {formatBytes(fleetStatus.usedBytes)} / {(fleetStatus.quotaBytes / 1024 ** 3).toFixed(0)} GB · {fleetStatus.storageBackend.toUpperCase()}
                  </Text>
                </View>
              ) : null}

              {loading && loadedDir !== dir ? (
                <DelayedSpinner />
              ) : entries.length === 0 ? (
                <EmptyState
                  icon="files"
                  title="No files in this folder yet"
                  body="Drop files in ~/Helm/Cloud on your computer or upload from this phone."
                  actionLabel={canUseFiles ? "Upload files" : "New note"}
                  onAction={() => (canUseFiles ? void uploadPicked("files") : setCreating("file"))}
                />
              ) : (
                <Section detail={`${entries.length} item${entries.length === 1 ? "" : "s"}`}>
                  {entries.map((entry) => (
                    <Row
                      key={entry.path}
                      title={entry.name}
                      subtitle={
                        entry.kind === "dir"
                          ? "Folder"
                          : `${formatBytes(entry.sizeBytes)} · ${new Date(entry.mtimeMs).toLocaleDateString()}`
                      }
                      leading={
                        <Icon
                          name={entry.kind === "dir" ? "files" : "file-text"}
                          size={18}
                          color={entry.kind === "dir" ? c.accent : c.muted}
                        />
                      }
                      chevron={entry.kind === "dir"}
                      trailing={
                        entry.kind === "file" ? (
                          <IconButton
                            icon="more"
                            size="sm"
                            accessibilityLabel={`Actions for ${entry.name}`}
                            onPress={() => setFileMenu(entry)}
                          />
                        ) : undefined
                      }
                      onPress={() => (entry.kind === "dir" ? setDir(entry.path) : canUseFiles ? void downloadEntry(entry) : setFileMenu(entry))}
                      onLongPress={entry.kind === "file" ? () => setFileMenu(entry) : undefined}
                    />
                  ))}
                </Section>
              )}
            </>
          )}
        </View>
      </ScrollView>

      <Menu open={addMenu} onClose={() => setAddMenu(false)} title="Add to Cloud" items={addMenuItems} />
      <Menu open={Boolean(fileMenu)} onClose={() => setFileMenu(undefined)} title={fileMenu?.name} items={fileMenuItems} />

      <Sheet
        open={creating !== null}
        onClose={() => setCreating(null)}
        title={creating === "folder" ? "New folder" : "New note"}
        footer={
          <View style={styles.footerRow}>
            <Button label="Cancel" tone="ghost" onPress={() => setCreating(null)} />
            <Button
              tone="primary"
              label={creating === "folder" ? "Create folder" : "Upload"}
              loading={busy === "create"}
              disabled={!nameInput.trim()}
              onPress={() => void submitCreate()}
            />
          </View>
        }
      >
        <ErrorLine error={createError} />
        <Field
          label={creating === "folder" ? "Folder name" : "File name"}
          placeholder={creating === "folder" ? "reports" : "note.md"}
          value={nameInput}
          onChangeText={setNameInput}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
        />
        {creating === "file" ? (
          <Field
            label="Content"
            placeholder="Write or paste content…"
            value={bodyInput}
            onChangeText={setBodyInput}
            multiline
          />
        ) : null}
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: space.xxl,
    paddingTop: space.xs,
  },
  inner: {
    width: "100%",
    maxWidth: layout.maxContentWidth,
    alignSelf: "center",
    gap: space.md,
  },
  gutterPad: {
    paddingHorizontal: space.gutter,
  },
  syncStrip: {
    marginHorizontal: space.gutter,
    padding: space.md,
    gap: 2,
  },
  crumbs: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.gutter,
  },
  crumbItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
