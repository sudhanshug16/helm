import { useState } from "react";
import { Linking, Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from "react-native";
import type { SecretRequest, SecretRequestField } from "@helm/protocol";
import { errorText } from "../../lib/helm";
import { useThemeColors } from "../../lib/theme";
import { Button, monoFont } from "../ui";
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
    <View style={{ gap: 5 }}>
      <Text style={{ color: c.text, fontSize: 13, fontWeight: "600" }}>
        {field.label}
        {!isRequired ? <Text style={{ color: c.muted, fontWeight: "400" }}> (optional)</Text> : null}
      </Text>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: c.bg,
          borderWidth: 1,
          borderColor: c.line,
          borderRadius: 10,
        }}
      >
        <TextInput
          accessibilityLabel={field.label}
          value={value}
          onChangeText={onChange}
          placeholder={field.placeholder}
          placeholderTextColor={c.muted}
          secureTextEntry={isSecret && !shown}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          importantForAutofill="no"
          editable={!disabled}
          style={{
            flex: 1,
            minHeight: 40,
            color: c.text,
            paddingHorizontal: 11,
            paddingVertical: 6,
            fontSize: 14,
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
              minHeight: 40,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 10,
              opacity: disabled ? 0.45 : pressed ? 0.65 : 1,
            })}
          >
            <Text style={{ color: c.muted, fontSize: 12, fontWeight: "700" }}>{shown ? "Hide" : "Show"}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Private input card pinned above the composer. Values live only in local state, go straight to
 * `secrets.requests.submit`, and are cleared once accepted.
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
  const c = useThemeColors();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"submit" | "cancel">();
  const [error, setError] = useState<string>();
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
      setError(errorText(failure));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={`Input needed: ${request.title}`}
      style={{
        borderWidth: 1,
        borderColor: c.line,
        backgroundColor: c.panel,
        borderRadius: 12,
        padding: 11,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.panelAlt,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: c.gold, fontSize: 13 }}>🔑</Text>
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <Text style={{ color: c.text, fontSize: 15, fontWeight: "700" }}>{request.title}</Text>
            {roleName ? (
              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 6, backgroundColor: c.accentSoft }}>
                <Text style={{ color: c.accent, fontSize: 11, fontWeight: "700" }}>{roleName}</Text>
              </View>
            ) : null}
          </View>
          <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>{request.reason}</Text>
        </View>
        <Text style={{ color: c.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
          {formatTime(request.createdAt)}
        </Text>
      </View>

      {link ? (
        <View style={{ flexDirection: "row" }}>
          <Button
            label="Open setup page ↗"
            size="sm"
            onPress={() => void Linking.openURL(link).catch(() => undefined)}
          />
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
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

      <Text style={{ color: c.muted, fontSize: 11.5, lineHeight: 16 }}>
        🔒 {secretDeliveryCaption(request.delivery)}
      </Text>

      {error ? <Text accessibilityLiveRegion="polite" style={{ color: c.red, fontSize: 13 }}>{error}</Text> : null}

      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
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

/** Pinned container above the composer holding one or more pending questions/secrets. */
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
  const c = useThemeColors();
  const { height } = useWindowDimensions();
  if (!requests.length) return null;
  const maxDockHeight = Math.min(340, Math.max(180, Math.round(height * 0.44)));
  return (
    <View
      style={{
        borderRadius: 14,
        borderWidth: 1,
        borderColor: c.gold + "55",
        backgroundColor: c.goldDark,
        padding: 8,
        gap: 6,
        maxHeight: maxDockHeight,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
        <Text style={{ color: c.gold, fontSize: 11, fontWeight: "800", letterSpacing: 0.6, textTransform: "uppercase" }}>
          Pinned · Needs you
        </Text>
        <Text style={{ color: c.muted, fontSize: 11.5, fontVariant: ["tabular-nums"] }}>
          {requests.length === 1 ? "1 request" : `${requests.length} requests`}
        </Text>
      </View>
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
