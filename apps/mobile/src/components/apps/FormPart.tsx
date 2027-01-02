import { useEffect, useMemo, useState } from "react";
import { Image, Platform, Pressable, StyleSheet, Switch, View } from "react-native";
import {
  appActionId, readField,
  type AppFormComponent, type AppFormField, type ComponentId, type StudioRow,
} from "@helm/protocol";
import { pickFiles } from "../../lib/device-files";
import { formatRemoteFieldValue, useFieldFormDraft } from "../../lib/drafts";
import { layout, radius, space, useThemeColors } from "../../lib/theme";
import { Button, ErrorLine, Field, Icon, Row, Sheet, Text } from "../kit";
import { AppNotice, AppOptionPill } from "./AppPrimitives";
import { displayValue, present, searchA11yLabel, searchPlaceholder, sourceRows, type MobileAppHost } from "./types";

interface AttachedMedia {
  name: string;
  mimeType: string;
  uri?: string;
  sizeBytes?: number;
  base64?: string;
}

const MAX_FORM_PHOTO_BYTES = 10 * 1024 * 1024;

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
      if (!file || file.size > MAX_FORM_PHOTO_BYTES) {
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
    <Sheet open={visible} onClose={onClose} title={`Choose ${field.label}`} scrollable>
      <Field
        value={search}
        onChangeText={setSearch}
        placeholder={searchPlaceholder(field.label)}
        accessibilityLabel={searchA11yLabel(field.label)}
        autoCapitalize="none"
        autoCorrect={false}
        leading={<Icon name="search" size={16} color={c.subtle} />}
        onClear={() => setSearch("")}
      />
      {host.offline ? (
        <AppNotice tone="warn" title="You're offline" body="You need to be online to search for records." />
      ) : null}
      {error ? <ErrorLine error={error} /> : null}
      {loading ? <Text variant="meta" tone="muted">Loading…</Text> : null}
      {!loading && rows.length === 0 ? <Text variant="meta" tone="muted">No matches found.</Text> : null}
      <View>
        {rows.map((row, idx) => {
          const val = readField(row, valueKey);
          const lbl = displayValue(readField(row, labelKey));
          const idVal = typeof val === "number" || typeof val === "string" ? val : String(idx);
          const isPicked = String(selectedValue ?? "") === String(idVal);
          return (
            <Row
              key={String(idVal)}
              inset={false}
              title={lbl}
              trailing={isPicked ? <Icon name="check" size={16} color={c.accent} /> : undefined}
              onPress={() => {
                onSelect(idVal, lbl);
                onClose();
              }}
            />
          );
        })}
      </View>
    </Sheet>
  );
}

/**
 * Flat thumb-friendly mobile form:
 * - Fields sit directly on canvas without an enclosing card box.
 * - Preserves typed drafts across reloads and shows server field errors beside each field.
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
    <View style={styles.root}>
      {component.title ? <Text variant="title" weight="semibold">{component.title}</Text> : null}
      {component.description ? <Text variant="meta" tone="muted">{component.description}</Text> : null}

      {component.fields.map((field) => {
        const val = values[field.name];
        const err = fieldErrors[field.name];
        const attached = media[field.name];
        const hasRemoteChange = Object.prototype.hasOwnProperty.call(remoteChanges, field.name);
        const remoteValue = hasRemoteChange ? remoteChanges[field.name] : undefined;
        const fieldLabel = field.required ? `${field.label} *` : field.label;

        return (
          <View key={field.id} style={styles.fieldGroup}>
            {field.input === "boolean" ? (
              <>
                <Text variant="meta" weight="medium" tone="muted">{fieldLabel}</Text>
                {field.help ? <Text variant="caption" tone="subtle">{field.help}</Text> : null}
                <View style={[styles.switchBox, { backgroundColor: c.surface, borderRadius: radius.sm, borderColor: err ? c.danger : "transparent", borderWidth: err ? 1 : 0 }]}>
                  <Text variant="body">{val === true ? "Yes" : "No"}</Text>
                  <Switch
                    accessibilityLabel={field.label}
                    value={val === true}
                    onValueChange={(on) => setValue(field.name, on)}
                    thumbColor={val === true ? c.ok : c.subtle}
                    trackColor={{ false: c.canvas, true: c.okSoft }}
                  />
                </View>
                {err ? <Text accessibilityLiveRegion="polite" variant="caption" tone="danger">{err}</Text> : null}
              </>
            ) : field.input === "select" || field.input === "multiselect" ? (
              <>
                <Text variant="meta" weight="medium" tone="muted">{fieldLabel}</Text>
                {field.help ? <Text variant="caption" tone="subtle">{field.help}</Text> : null}
                <View style={styles.wrapRow}>
                  {(field.options ?? []).map((opt) => {
                    const multi = field.input === "multiselect";
                    const arr = Array.isArray(val) ? val : [];
                    const selected = multi
                      ? arr.some((item) => String(item) === String(opt.value))
                      : present(val) && String(val) === String(opt.value);
                    return (
                      <AppOptionPill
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
                {err ? <Text accessibilityLiveRegion="polite" variant="caption" tone="danger">{err}</Text> : null}
              </>
            ) : field.input === "record" ? (
              <>
                <Text variant="meta" weight="medium" tone="muted">{fieldLabel}</Text>
                {field.help ? <Text variant="caption" tone="subtle">{field.help}</Text> : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Choose ${field.label}`}
                  unstable_pressDelay={0}
                  onPress={() => setPickerField(field)}
                  style={({ pressed }) => [
                    styles.pickerBox,
                    {
                      backgroundColor: pressed ? c.press : c.surface,
                      borderRadius: radius.sm,
                      borderWidth: err ? 1 : 0,
                      borderColor: err ? c.danger : "transparent",
                    },
                  ]}
                >
                  <Text variant="body" tone={present(val) ? "default" : "subtle"} numberOfLines={1} style={styles.flex1}>
                    {present(val) ? recordLabels[field.name] ?? String(val) : (field.placeholder ?? `Choose ${field.label.toLowerCase()}…`)}
                  </Text>
                  <Icon name="chevron-right" size={16} color={c.subtle} />
                </Pressable>
                {err ? <Text accessibilityLiveRegion="polite" variant="caption" tone="danger">{err}</Text> : null}
              </>
            ) : field.input === "photo" ? (
              <>
                <Text variant="meta" weight="medium" tone="muted">{fieldLabel}</Text>
                {field.help ? <Text variant="caption" tone="subtle">{field.help}</Text> : null}
                {attached?.uri ? (
                  <View style={[styles.mediaBox, { backgroundColor: c.surface, borderRadius: radius.md }]}>
                    <Image
                      accessibilityLabel={field.label}
                      source={{ uri: attached.uri }}
                      resizeMode="cover"
                      style={[styles.photoPreview, { borderRadius: radius.sm, backgroundColor: c.canvas }]}
                    />
                    <View style={styles.spread}>
                      <Text variant="caption" tone="muted" numberOfLines={1} style={styles.flex1}>
                        {attached.name}
                      </Text>
                      <View style={styles.inlineRow}>
                        <Button size="sm" tone="secondary" label="Retake" onPress={() => setPhotoPrompt(field)} />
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
                  <View style={styles.wrapRow}>
                    <Button
                      label="Take photo"
                      tone="secondary"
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
                {err ? <Text accessibilityLiveRegion="polite" variant="caption" tone="danger">{err}</Text> : null}
              </>
            ) : field.input === "file" ? (
              <>
                <Text variant="meta" weight="medium" tone="muted">{fieldLabel}</Text>
                {field.help ? <Text variant="caption" tone="subtle">{field.help}</Text> : null}
                {attached ? (
                  <View style={[styles.fileBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
                    <Text variant="body" numberOfLines={1} style={styles.flex1}>{attached.name}</Text>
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
                  <Button label="Choose file" tone="secondary" style={styles.selfStart} onPress={() => void pickPhotoOrFile(field, "file")} />
                )}
                {err ? <Text accessibilityLiveRegion="polite" variant="caption" tone="danger">{err}</Text> : null}
              </>
            ) : (
              <Field
                label={fieldLabel}
                hint={field.help}
                error={err}
                value={val === undefined || val === null ? "" : String(val)}
                onChangeText={(text) => setValue(field.name, text)}
                placeholder={
                  field.placeholder
                  ?? (field.input === "date" ? "YYYY-MM-DD" : field.input === "datetime" ? "YYYY-MM-DD HH:MM" : field.label)
                }
                keyboardType={field.input === "number" ? "decimal-pad" : "default"}
                multiline={field.input === "textarea"}
                autoCapitalize={field.input === "text" || field.input === "textarea" ? "sentences" : "none"}
                accessibilityLabel={field.label}
              />
            )}

            {hasRemoteChange ? (
              <View style={styles.remoteRow}>
                <Text variant="caption" tone="muted" numberOfLines={1} style={styles.flexShrink}>
                  Updated elsewhere: {formatRemoteFieldValue(remoteValue)}
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel={`Use updated ${field.label}`} hitSlop={6} onPress={() => useRemoteValue(field.name)}>
                  <Text variant="caption" weight="semibold" tone="accent">Use it</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      })}

      {formNotice ? (
        formNotice.error ? (
          <ErrorLine error={formNotice.text} />
        ) : (
          <Text variant="meta" tone="ok">{formNotice.text}</Text>
        )
      ) : null}

      {host.offline ? (
        <Text variant="meta" tone="warn">You&apos;re offline. Submitting this form needs your computer online.</Text>
      ) : null}

      <Button
        tone="primary"
        fullWidth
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

      <Sheet
        open={Boolean(photoPrompt)}
        onClose={() => setPhotoPrompt(undefined)}
        title={photoPrompt ? `Photo: ${photoPrompt.label}` : "Add photo"}
      >
        <View>
          <Row
            inset={false}
            title="Take a photo with camera"
            onPress={() => photoPrompt && void pickPhotoOrFile(photoPrompt, "camera")}
          />
          <Row
            inset={false}
            title="Choose from photo library"
            onPress={() => photoPrompt && void pickPhotoOrFile(photoPrompt, "library")}
          />
        </View>
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: space.md,
  },
  fieldGroup: {
    gap: space.xs,
  },
  switchBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.md,
    minHeight: layout.minHit,
  },
  pickerBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.md,
    minHeight: layout.minHit,
    gap: space.sm,
  },
  wrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  mediaBox: {
    padding: space.sm,
    gap: space.sm,
  },
  photoPreview: {
    width: "100%",
    height: 180,
  },
  fileBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: space.sm,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  remoteRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  flexShrink: {
    flexShrink: 1,
  },
  selfStart: {
    alignSelf: "flex-start",
  },
});
