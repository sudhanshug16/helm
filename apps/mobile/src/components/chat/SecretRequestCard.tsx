import { useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, TextInput, View, useWindowDimensions } from "react-native";
import type { SecretRequest, SecretRequestField } from "@helm/protocol";
import { usePreventScreenCapture } from "../../lib/screen-security";
import { monoFont, radius, space, useThemeColors } from "../../lib/theme";
import { Button, ErrorLine, Icon, Text } from "../kit";
import { formatTime } from "./format";
import { safeLinkUrl } from "./MarkdownText";

export function secretDeliveryCaption(delivery: SecretRequest["delivery"]): string {
  return delivery === "file"
    ? "Written to a private file on this computer — never sent to the model or written to chat."
    : "Saved directly to this computer's local secret store as a reference — never sent to the model or written to chat.";
}

function SecretFieldInput({
  field,
  value,
  disabled,
  onChange,
}: {
  field: SecretRequestField;
  value: string;
  disabled: boolean;
  onChange: (text: string) => void;
}) {
  const c = useThemeColors();
  const [shown, setShown] = useState(false);
  const isSecret = field.secret !== false;
  const isRequired = field.required !== false;

  return (
    <View style={{ gap: 4 }}>
      <Text variant="meta" weight="medium">
        {field.label}
        {!isRequired ? <Text variant="meta" tone="muted"> (optional)</Text> : null}
      </Text>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: c.canvas,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: c.lineStrong,
          borderRadius: radius.sm,
        }}
      >
        <TextInput
          accessibilityLabel={field.label}
          value={value}
          onChangeText={onChange}
          placeholder={field.placeholder}
          placeholderTextColor={c.subtle}
          secureTextEntry={isSecret && !shown}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          importantForAutofill="no"
          editable={!disabled}
          style={{
            flex: 1,
            minHeight: 42,
            color: c.text,
            paddingHorizontal: 12,
            paddingVertical: 8,
            fontSize: 15,
            ...(isSecret ? { fontFamily: monoFont } : null),
          }}
        />
        {isSecret ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={shown ? `Hide ${field.label}` : `Show ${field.label}`}
            accessibilityState={{ selected: shown }}
            disabled={disabled}
            hitSlop={8}
            onPress={() => setShown((v) => !v)}
            style={({ pressed }) => ({
              minWidth: 44,
              minHeight: 42,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 10,
              backgroundColor: pressed ? c.press : "transparent",
              opacity: disabled ? 0.45 : 1,
            })}
          >
            <Icon name={shown ? "eye-off" : "eye"} size={17} color={c.muted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Private input row rendered in the conversation feed. Values live only in local state,
 * go straight to `secrets.requests.submit`, and are cleared once accepted.
 */
export function SecretRequestCard({
  request,
  roleName,
  onSubmit,
  onCancel,
}: {
  request: SecretRequest;
  roleName?: string;
  onSubmit: (values: Record<string, string>) => Promise<unknown>;
  onCancel?: () => Promise<unknown>;
}) {
  usePreventScreenCapture(true);
  const c = useThemeColors();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"submit" | "cancel">();
  const [error, setError] = useState<unknown>();
  const link = request.url ? safeLinkUrl(request.url) : null;
  const missing = request.fields.filter((field) => field.required !== false && !values[field.name]?.trim());

  async function submitOrCancel(kind: "submit" | "cancel") {
    if (busy) return;
    setBusy(kind);
    setError(undefined);
    try {
      if (kind === "submit") {
        const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ""));
        await onSubmit(filled);
        setValues({});
      } else {
        setValues({});
        await onCancel?.();
      }
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={`Input needed: ${request.title}`}
      style={{
        backgroundColor: c.surface,
        borderRadius: radius.md,
        padding: space.gutter,
        gap: space.md,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: radius.sm,
            backgroundColor: c.warnSoft,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="key" size={16} color={c.warn} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <Text variant="body" weight="semibold">{request.title}</Text>
            {roleName ? (
              <Text variant="caption" tone="muted">· {roleName}</Text>
            ) : null}
          </View>
          <Text variant="meta" tone="muted">{request.reason}</Text>
        </View>
        <Text variant="caption" tone="subtle" tabular>
          {formatTime(request.createdAt)}
        </Text>
      </View>

      {link ? (
        <View style={{ flexDirection: "row" }}>
          <Button
            label="Open setup page"
            size="sm"
            tone="secondary"
            onPress={() => void Linking.openURL(link).catch(() => undefined)}
          />
        </View>
      ) : null}

      <View style={{ gap: space.sm }}>
        {request.fields.map((field) => (
          <SecretFieldInput
            key={field.name}
            field={field}
            value={values[field.name] ?? ""}
            disabled={Boolean(busy)}
            onChange={(text) => setValues((current) => ({ ...current, [field.name]: text }))}
          />
        ))}
      </View>

      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
        <View style={{ paddingTop: 2 }}>
          <Icon name="lock" size={12} color={c.subtle} />
        </View>
        <Text variant="caption" tone="subtle" style={{ flex: 1 }}>
          {secretDeliveryCaption(request.delivery)}
        </Text>
      </View>

      {error ? <ErrorLine error={error} onDismiss={() => setError(undefined)} /> : null}

      <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
        <Button
          label="Submit securely"
          tone="primary"
          size="sm"
          loading={busy === "submit"}
          disabled={Boolean(busy) || missing.length > 0}
          onPress={() => void submitOrCancel("submit")}
        />
        {onCancel ? (
          <Button
            label="Cancel"
            tone="ghost"
            size="sm"
            loading={busy === "cancel"}
            disabled={Boolean(busy)}
            onPress={() => void submitOrCancel("cancel")}
          />
        ) : null}
      </View>
    </View>
  );
}

/** One-line jump bar shown above the composer only when a pending question/secret row is scrolled out of sight. */
export function PendingSecretJumpBar({
  requests,
  onJump,
}: {
  requests: readonly SecretRequest[];
  onJump: () => void;
}) {
  const c = useThemeColors();
  const first = requests[0];
  if (!first) return null;
  const label = requests.length === 1
    ? `Needs you: ${first.title}`
    : `Needs you: ${first.title} (+${requests.length - 1} more)`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Jump to ${label}`}
      onPress={onJump}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginHorizontal: space.md,
        marginBottom: 4,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: radius.sm,
        backgroundColor: pressed ? c.press : c.surface,
      })}
    >
      <Icon name="key" size={14} color={c.warn} />
      <Text numberOfLines={1} variant="meta" weight="medium" style={{ flex: 1 }}>
        {label}
      </Text>
      <Icon name="arrow-down" size={14} color={c.muted} />
    </Pressable>
  );
}

/** Legacy dock export kept for any external callers; renders cards cleanly without heavy borders. */
export function PinnedSecretsDock({
  requests,
  roleName,
  onSubmit,
  onCancel,
}: {
  requests: readonly SecretRequest[];
  roleName?: string;
  onSubmit: (id: SecretRequest["id"], values: Record<string, string>) => Promise<unknown>;
  onCancel: (id: SecretRequest["id"]) => Promise<unknown>;
}) {
  const { height } = useWindowDimensions();
  if (!requests.length) return null;
  const maxDockHeight = Math.min(340, Math.max(180, Math.round(height * 0.44)));
  return (
    <View style={{ maxHeight: maxDockHeight }}>
      <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8 }}>
        {requests.map((request) => (
          <SecretRequestCard
            key={request.id}
            request={request}
            roleName={roleName}
            onSubmit={(values) => onSubmit(request.id, values)}
            onCancel={() => onCancel(request.id)}
          />
        ))}
      </ScrollView>
    </View>
  );
}
