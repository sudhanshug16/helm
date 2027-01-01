import { useEffect, useMemo, useState } from "react";
import { Image, Platform, Pressable, Switch, Text, TextInput, View } from "react-native";
import {
  appActionId, readField,
  type AppFormComponent, type AppFormField, type ComponentId, type StudioRow,
} from "@helm/protocol";
import { pickFiles } from "../../lib/device-files";
import { formatRemoteFieldValue, useFieldFormDraft } from "../../lib/drafts";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, Chip, Feedback, ListRow, ModalSheet, useUi } from "../ui";
import { displayValue, present, searchA11yLabel, searchPlaceholder, sourceRows, type MobileAppHost } from "./types";

interface AttachedMedia {
  name: string;
  mimeType: string;
  uri?: string;
  sizeBytes?: number;
  base64?: string;
}

const MAX_FORM_PHOTO_BYTES = 10 * 1024 * 1024;

/**
 * Pick a photo from the camera or library (works on both web mobile browsers via
 * `<input type="file" accept="image/*" capture="environment">` and native via expo-document-picker).
 */
function pickWebFile(options: { accept: string; capture?: string }): Promise<AttachedMedia | undefined> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") {
      resolve(undefined);
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = options.accept;
    if (options.capture) input.setAttribute("capture", options.capture);
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(undefined);
        return;
      }
      if (file.size > MAX_FORM_PHOTO_BYTES) {
        resolve(undefined);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : undefined;
        const base64 = dataUrl?.includes(",") ? dataUrl.split(",")[1] : undefined;
        resolve({
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          uri: dataUrl,
          sizeBytes: file.size,
          base64,
        });
      };
      reader.onerror = () => resolve(undefined);
      reader.readAsDataURL(file);
    };
    input.click();
  });
}

/**
 * Record picker modal for `record` form fields (`lookup: { connection, resource, labelField, valueField }`).
 */
function RecordPickerSheet({
  visible,
  field,
  host,
  selectedValue,
  onSelect,
  onClose,
}: {
  visible: boolean;
  field: AppFormField;
  host: MobileAppHost;
  selectedValue: unknown;
  onSelect: (value: string | number, label: string) => void;
  onClose: () => void;
}) {
  const s = useUi();
  const c = useThemeColors();
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState<StudioRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!visible || !field.lookup || host.offline) return;
    let active = true;
    setLoading(true);
    setError(undefined);
    void host
      .lookupRecords({ connection: field.lookup.connection, resource: field.lookup.resource, search: search.trim() || undefined })
      .then((list) => { if (active) setRows(list); })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : "Couldn't load choices"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [field.lookup, host, search, visible]);

  const valueKey = field.lookup?.valueField ?? "id";
  const labelKey = field.lookup?.labelField ?? "name";

  return (
    <ModalSheet visible={visible} onClose={onClose} title={`Choose ${field.label}`}>
      <TextInput
        value={search}
        onChangeText={setSearch}
        placeholder={searchPlaceholder(field.label)}
        placeholderTextColor={c.muted}
        autoCapitalize="none"
        autoCorrect={false}
        style={s.input}
        accessibilityLabel={searchA11yLabel(field.label)}
      />
      {host.offline ? (
        <Banner tone="gold" title="You're offline" body="You need to be online to search for records." />
      ) : null}
      {error ? <Feedback text={error} error /> : null}
      {loading ? <Text style={s.muted}>Loading…</Text> : null}
      {!loading && rows.length === 0 ? <Text style={s.muted}>No matches found.</Text> : null}
      <View style={{ gap: 8 }}>
        {rows.map((row, idx) => {
          const val = readField(row, valueKey);
          const lbl = displayValue(readField(row, labelKey));
          const idVal = typeof val === "number" || typeof val === "string" ? val : String(idx);
          const isPicked = String(selectedValue ?? "") === String(idVal);
          return (
            <ListRow
              key={String(idVal)}
              title={lbl}
              right={isPicked ? <Text style={{ color: c.accent, fontWeight: "800" }}>✓</Text> : undefined}
              onPress={() => {
                onSelect(idVal, lbl);
                onClose();
              }}
            />
          );
        })}
      </View>
    </ModalSheet>
  );
}

/**
 * Thumb- and keyboard-friendly mobile form:
 * - Big 46px+ touch targets, clear field labels, required markers, help text, and server errors right beside each field.
 * - Supports text, textarea, number, boolean, date, datetime, select, multiselect, record picker, file, and camera/library photos.
 * - Offline: clearly disables submit and never silently queues writes.
 */
export function FormPart({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: AppFormComponent;
}) {
  const s = useUi();
  const c = useThemeColors();
  const recordRow = component.record ? sourceRows(host.pageData?.sources[component.record])?.[0] : undefined;
  const savedValues = useMemo(() => {
    const init: Record<string, unknown> = {};
    for (const f of component.fields) {
      const fromRecord = recordRow ? readField(recordRow, f.name) : undefined;
      if (present(fromRecord)) {
        init[f.name] = fromRecord;
      } else if (f.defaultValue !== undefined) {
        init[f.name] = f.defaultValue;
      } else if (f.input === "boolean") {
        init[f.name] = false;
      } else if (f.input === "multiselect") {
        init[f.name] = [];
      } else {
        init[f.name] = "";
      }
    }
    return init;
  }, [component.fields, recordRow]);

  const paramsKey = useMemo(() => {
    const entries = Object.entries(host.params).sort(([a], [b]) => a.localeCompare(b));
    return entries.length ? JSON.stringify(entries) : "";
  }, [host.params]);
  const draftKey = `app.form.${host.appId}.${host.entry.pageId}.${cid}${paramsKey ? `.${paramsKey}` : ""}`;
  const draftOwner = useMemo(
    () => ({ appId: host.appId, ...(host.company ? { company: host.company } : {}) }),
    [host.appId, host.company],
  );
  const { values, remoteChanges, setField, useRemoteValue, clearSubmitted } = useFieldFormDraft(
    draftKey,
    savedValues,
    { savedReady: !component.record || Boolean(recordRow), owner: draftOwner },
  );

  const [recordLabels, setRecordLabels] = useState<Record<string, string>>({});
  const [media, setMedia] = useState<Record<string, AttachedMedia>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pickerField, setPickerField] = useState<AppFormField>();
  const [photoPrompt, setPhotoPrompt] = useState<AppFormField>();
  const [formNotice, setFormNotice] = useState<{ text: string; error?: boolean }>();

  function setValue(name: string, next: unknown) {
    setField(name, next);
    setFieldErrors((prev) => {
      if (!prev[name]) return prev;
      const copy = { ...prev };
      delete copy[name];
      return copy;
    });
  }

  async function pickPhotoOrFile(field: AppFormField, mode: "camera" | "library" | "file") {
    setPhotoPrompt(undefined);
    setFormNotice(undefined);
    try {
      let picked: AttachedMedia | undefined;
      if (Platform.OS === "web") {
        picked = await pickWebFile({
          accept: field.accept || (mode === "file" ? "*/*" : "image/*"),
          capture: mode === "camera" ? "environment" : undefined,
        });
      } else {
        const files = await pickFiles(mode === "file" ? "files" : "photos");
        const first = files[0];
        if (first) {
          if ((first.sizeBytes ?? 0) > MAX_FORM_PHOTO_BYTES) {
            setFieldErrors((prev) => ({ ...prev, [field.name]: "Please choose a file smaller than 10 MB." }));
            return;
          }
          picked = first;
        }
      }
      if (!picked) return;
      if (host.uploadFormFile && picked.uri) {
        const uploaded = await host.uploadFormFile({
          uri: picked.uri,
          name: picked.name,
          mimeType: picked.mimeType,
          sizeBytes: picked.sizeBytes,
        });
        setMedia((prev) => ({ ...prev, [field.name]: { ...picked!, uri: uploaded.url ?? picked!.uri, base64: uploaded.base64 ?? picked!.base64 } }));
        setValue(field.name, uploaded);
      } else {
        setMedia((prev) => ({ ...prev, [field.name]: picked! }));
        setValue(field.name, {
          name: picked.name,
          mimeType: picked.mimeType,
          ...(picked.base64 ? { base64: picked.base64 } : { uri: picked.uri }),
        });
      }
    } catch (cause) {
      setFieldErrors((prev) => ({
        ...prev,
        [field.name]: cause instanceof Error ? cause.message : "Couldn't attach that file.",
      }));
    }
  }

  function submit() {
    if (host.offline) {
      setFormNotice({ text: "You're offline. Nothing was sent.", error: true });
      return;
    }
    const missing: Record<string, string> = {};
    for (const field of component.fields) {
      const val = values[field.name];
      const empty = val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0);
      if (field.required && empty) {
        missing[field.name] = `Enter ${field.label.toLowerCase()}.`;
      }
    }
    if (Object.keys(missing).length > 0) {
      setFieldErrors(missing);
      setFormNotice({ text: "Check the highlighted fields above.", error: true });
      return;
    }

    setFieldErrors({});
    setFormNotice(undefined);
    const args: Record<string, unknown> = {};
    for (const field of component.fields) {
      const val = values[field.name];
      if (val === undefined || val === null || val === "") continue;
      if (field.input === "number") {
        const n = Number(val);
        if (Number.isFinite(n)) args[field.name] = n;
      } else {
        args[field.name] = val;
      }
    }

    const submittedSnapshot = { ...values };
    const actionKey = appActionId({ kind: "form", componentId: cid });
    if (!actionKey) return;
    host.runAction({
      actionKey,
      label: component.submitLabel ?? component.title ?? "Save",
      tone: "accent",
      componentId: cid,
      args,
      row: recordRow,
      confirm: component.confirm,
      onFieldErrors: (errors) => {
        setFieldErrors(errors);
        setFormNotice({ text: "Please fix the marked fields and try again.", error: true });
      },
      onDone: (res) => {
        clearSubmitted(submittedSnapshot);
        setFormNotice({ text: res.message ?? component.after?.say ?? "Saved." });
      },
    });
  }

  return (
    <View style={[s.panel, { gap: 14 }]}>
      {component.title ? <Text style={s.subheading}>{component.title}</Text> : null}
      {component.description ? <Text style={s.muted}>{component.description}</Text> : null}

      {component.fields.map((field) => {
        const val = values[field.name];
        const err = fieldErrors[field.name];
        const attached = media[field.name];
        const hasRemoteChange = Object.prototype.hasOwnProperty.call(remoteChanges, field.name);
        const remoteValue = hasRemoteChange ? remoteChanges[field.name] : undefined;

        return (
          <View key={field.id} style={{ gap: 6 }}>
            <View style={s.row}>
              <Text style={s.label}>
                {field.label}
                {field.required ? <Text style={{ color: c.red }}> *</Text> : null}
              </Text>
            </View>
            {field.help ? <Text style={s.muted}>{field.help}</Text> : null}

            {field.input === "boolean" ? (
              <View style={[s.spread, { backgroundColor: c.bg, borderRadius: 12, borderWidth: 1, borderColor: err ? c.red : c.line, paddingHorizontal: 12, minHeight: 46 }]}>
                <Text style={s.body}>{val === true ? "Yes" : "No"}</Text>
                <Switch
                  accessibilityLabel={field.label}
                  value={val === true}
                  onValueChange={(on) => setValue(field.name, on)}
                  thumbColor={val === true ? c.green : c.muted}
                  trackColor={{ false: c.line, true: c.greenDark }}
                />
              </View>
            ) : field.input === "select" || field.input === "multiselect" ? (
              <View style={s.actions}>
                {(field.options ?? []).map((opt) => {
                  const multi = field.input === "multiselect";
                  const arr = Array.isArray(val) ? val : [];
                  const selected = multi
                    ? arr.some((item) => String(item) === String(opt.value))
                    : present(val) && String(val) === String(opt.value);
                  return (
                    <Chip
                      key={String(opt.value)}
                      label={opt.label}
                      selected={selected}
                      onPress={() => {
                        if (multi) {
                          setValue(
                            field.name,
                            selected ? arr.filter((item) => String(item) !== String(opt.value)) : [...arr, opt.value],
                          );
                        } else {
                          setValue(field.name, selected ? undefined : opt.value);
                        }
                      }}
                    />
                  );
                })}
              </View>
            ) : field.input === "record" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Choose ${field.label}`}
                onPress={() => setPickerField(field)}
                style={[
                  s.input,
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    borderColor: err ? c.red : c.line,
                  },
                ]}
              >
                <Text style={{ color: present(val) ? c.text : c.muted, fontSize: 15, flex: 1 }} numberOfLines={1}>
                  {present(val) ? recordLabels[field.name] ?? String(val) : (field.placeholder ?? `Choose ${field.label.toLowerCase()}…`)}
                </Text>
                <Text style={{ color: c.muted, fontSize: 18 }}>›</Text>
              </Pressable>
            ) : field.input === "photo" ? (
              <View style={{ gap: 8 }}>
                {attached?.uri ? (
                  <View style={[s.panelClear, { padding: 10, gap: 8 }]}>
                    <Image
                      accessibilityLabel={field.label}
                      source={{ uri: attached.uri }}
                      resizeMode="cover"
                      style={{ width: "100%", height: 180, borderRadius: 10, backgroundColor: c.panelAlt }}
                    />
                    <View style={s.spread}>
                      <Text numberOfLines={1} style={[s.muted, { flex: 1 }]}>{attached.name}</Text>
                      <View style={s.row}>
                        <Button size="sm" label="Retake" onPress={() => setPhotoPrompt(field)} />
                        <Button
                          size="sm"
                          tone="danger"
                          label="Remove"
                          onPress={() => {
                            setMedia((prev) => {
                              const copy = { ...prev };
                              delete copy[field.name];
                              return copy;
                            });
                            setValue(field.name, undefined);
                          }}
                        />
                      </View>
                    </View>
                  </View>
                ) : (
                  <View style={s.actions}>
                    <Button
                      label="Take photo"
                      tone="normal"
                      onPress={() => void pickPhotoOrFile(field, "camera")}
                      accessibilityLabel={`Take photo for ${field.label}`}
                    />
                    <Button
                      label="Choose photo"
                      tone="ghost"
                      onPress={() => void pickPhotoOrFile(field, "library")}
                      accessibilityLabel={`Choose photo for ${field.label}`}
                    />
                  </View>
                )}
              </View>
            ) : field.input === "file" ? (
              <View style={{ gap: 8 }}>
                {attached ? (
                  <View style={[s.spread, s.panelClear, { padding: 10 }]}>
                    <Text numberOfLines={1} style={[s.body, { flex: 1 }]}>{attached.name}</Text>
                    <Button
                      size="sm"
                      tone="danger"
                      label="Remove"
                      onPress={() => {
                        setMedia((prev) => {
                          const copy = { ...prev };
                          delete copy[field.name];
                          return copy;
                        });
                        setValue(field.name, undefined);
                      }}
                    />
                  </View>
                ) : (
                  <View style={{ alignItems: "flex-start" }}>
                    <Button label="Choose file" onPress={() => void pickPhotoOrFile(field, "file")} />
                  </View>
                )}
              </View>
            ) : (
              <TextInput
                value={val === undefined || val === null ? "" : String(val)}
                onChangeText={(text) => setValue(field.name, text)}
                placeholder={
                  field.placeholder
                  ?? (field.input === "date" ? "YYYY-MM-DD" : field.input === "datetime" ? "YYYY-MM-DD HH:MM" : field.label)
                }
                placeholderTextColor={c.muted}
                keyboardType={field.input === "number" ? "decimal-pad" : "default"}
                multiline={field.input === "textarea"}
                autoCapitalize={field.input === "text" || field.input === "textarea" ? "sentences" : "none"}
                accessibilityLabel={field.label}
                style={[
                  s.input,
                  { borderColor: err ? c.red : c.line },
                  field.input === "textarea" ? { minHeight: 96, textAlignVertical: "top" } : null,
                ]}
              />
            )}

            {hasRemoteChange ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <Text style={[s.muted, { fontSize: 12, flexShrink: 1 }]} numberOfLines={1}>
                  Updated elsewhere: {formatRemoteFieldValue(remoteValue)}
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel={`Use updated ${field.label}`} hitSlop={6} onPress={() => useRemoteValue(field.name)}>
                  <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Use it</Text>
                </Pressable>
              </View>
            ) : null}

            {err ? <Text accessibilityLiveRegion="polite" style={s.error}>{err}</Text> : null}
          </View>
        );
      })}

      <Feedback {...formNotice} />

      {host.offline ? (
        <Text style={[s.muted, { color: c.gold }]}>You're offline. Submitting this form needs your computer online.</Text>
      ) : null}

      <Button
        tone="primary"
        label={component.submitLabel ?? "Submit"}
        disabled={host.offline}
        onPress={submit}
      />

      {pickerField ? (
        <RecordPickerSheet
          visible={Boolean(pickerField)}
          field={pickerField}
          host={host}
          selectedValue={values[pickerField.name]}
          onSelect={(v, lbl) => {
            setValue(pickerField.name, v);
            setRecordLabels((prev) => ({ ...prev, [pickerField.name]: lbl }));
          }}
          onClose={() => setPickerField(undefined)}
        />
      ) : null}

      <ModalSheet
        visible={Boolean(photoPrompt)}
        onClose={() => setPhotoPrompt(undefined)}
        title={photoPrompt ? `Photo: ${photoPrompt.label}` : "Add photo"}
      >
        <ListRow
          title="Take a photo with camera"
          onPress={() => photoPrompt && void pickPhotoOrFile(photoPrompt, "camera")}
        />
        <ListRow
          title="Choose from photo library"
          onPress={() => photoPrompt && void pickPhotoOrFile(photoPrompt, "library")}
        />
      </ModalSheet>
    </View>
  );
}
