import { memo, useState } from "react";
import { Image, Linking, Modal, Pressable, Text, View } from "react-native";
import type { Attachment, MessagePart } from "@helm/protocol";
import { canUseFiles, saveToPhone } from "../../lib/device-files";
import { errorText, pod } from "../../lib/helm";
import { useThemeColors } from "../../lib/theme";
import { Button, monoFont } from "../ui";
import { resolveImageUri, safeImageUrl, safeLinkUrl } from "./MarkdownText";

type ContextPart = Extract<MessagePart, { kind: "context" }>;
type CitationPart = Extract<MessagePart, { kind: "citation" }>;

function urlHost(raw: string): string {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function flatWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/* ------------------------------------------------------------------------ */
/* Context chips (tab, point, view, app)                                    */
/* ------------------------------------------------------------------------ */

const ContextChipItem = memo(function ContextChipItem({
  part,
  align = "end",
}: {
  part: ContextPart;
  align?: "start" | "end";
}) {
  const c = useThemeColors();
  const [open, setOpen] = useState(false);

  if (part.source === "tab") {
    const safe = part.url ? safeLinkUrl(part.url) : null;
    const host = part.url ? urlHost(part.url) : undefined;
    const content = (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: c.line,
          backgroundColor: c.panel,
          maxWidth: "100%",
        }}
      >
        <Text style={{ color: c.muted, fontSize: 11 }}>◎</Text>
        <Text numberOfLines={1} style={{ color: c.text, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
          {part.label}
        </Text>
        {host && host !== part.label ? (
          <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11.5, maxWidth: 120 }}>
            {host}
          </Text>
        ) : null}
      </View>
    );
    if (!safe) return content;
    return (
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={`Open tab ${part.label}${host ? `, ${host}` : ""}`}
        onPress={() => void Linking.openURL(safe).catch(() => undefined)}
        style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1, maxWidth: "100%" })}
      >
        {content}
      </Pressable>
    );
  }

  const prefix = part.source === "app"
    ? "App"
    : part.viewing || part.source === "view"
      ? "Viewing"
      : "Pointed at";
  const glyph = part.source === "app" ? "◫" : part.viewing || part.source === "view" ? "◉" : "⌖";

  return (
    <View style={{ alignItems: align === "end" ? "flex-end" : "flex-start", maxWidth: "100%", gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${prefix} ${part.label}`}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: open ? c.accent + "66" : c.line,
          backgroundColor: c.panel,
          maxWidth: "100%",
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Text style={{ color: c.accent, fontSize: 11, flexShrink: 0 }}>{glyph}</Text>
        <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11.5, flexShrink: 0 }}>{prefix}</Text>
        <Text numberOfLines={1} style={{ color: c.text, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
          {part.label}
        </Text>
        <Text style={{ color: c.muted, fontSize: 10, flexShrink: 0 }}>{open ? "▾" : "▸"}</Text>
      </Pressable>
      {open ? (
        <View
          style={{
            alignSelf: "stretch",
            borderRadius: 10,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.panel,
            padding: 10,
          }}
        >
          <Text selectable style={{ color: c.muted, fontFamily: monoFont, fontSize: 11.5, lineHeight: 17 }}>
            {part.detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

export const ContextChips = memo(function ContextChips({
  parts,
  align = "end",
}: {
  parts: readonly ContextPart[];
  align?: "start" | "end";
}) {
  if (!parts.length) return null;
  return (
    <View style={{ alignItems: align === "end" ? "flex-end" : "flex-start", gap: 6, maxWidth: "100%" }}>
      {parts.map((part, index) => (
        <ContextChipItem key={`${part.source}:${part.label}:${index}`} part={part} align={align} />
      ))}
    </View>
  );
});

/* ------------------------------------------------------------------------ */
/* Citation cards                                                           */
/* ------------------------------------------------------------------------ */

export const CitationCard = memo(function CitationCard({
  citation,
  onJumpToMessage,
}: {
  citation: CitationPart;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const c = useThemeColors();
  const quote = flatWhitespace(citation.quote);
  const prefix = citation.anchor?.prefix ? flatWhitespace(citation.anchor.prefix) : "";
  const suffix = citation.anchor?.suffix ? flatWhitespace(citation.anchor.suffix) : "";
  const clickable = Boolean(citation.messageId && onJumpToMessage);

  const hasSurrounding = Boolean(prefix || suffix);

  const cardBody = (
    <View
      style={{
        borderRadius: 9,
        backgroundColor: c.panel,
        borderLeftWidth: 2.5,
        borderLeftColor: c.accent,
        borderWidth: 1,
        borderColor: c.line,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      <Text numberOfLines={3} style={{ color: c.muted, fontSize: 12.5, lineHeight: 18 }}>
        {hasSurrounding ? (
          <>
            {prefix ? `…${prefix} ` : null}
            <Text style={{ color: c.text, backgroundColor: c.accentSoft }}>{quote}</Text>
            {suffix ? ` ${suffix}…` : null}
          </>
        ) : (
          quote
        )}
      </Text>
    </View>
  );

  return (
    <View style={{ gap: 6 }}>
      {clickable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Go to quoted message: ${quote.slice(0, 80)}`}
          onPress={() => onJumpToMessage?.(citation.messageId!)}
          style={({ pressed }) => ({ opacity: pressed ? 0.72 : 1 })}
        >
          {cardBody}
        </Pressable>
      ) : (
        cardBody
      )}
      {citation.comment ? (
        <Text selectable style={{ color: c.text, fontSize: 15, lineHeight: 22 }}>
          {citation.comment}
        </Text>
      ) : null}
    </View>
  );
});

/* ------------------------------------------------------------------------ */
/* Attachments (with image thumbnails + lightbox + save to phone)           */
/* ------------------------------------------------------------------------ */

const AttachmentItem = memo(function AttachmentItem({
  attachment,
}: {
  attachment: Pick<Attachment, "id" | "kind" | "name" | "url" | "mimeType" | "sizeBytes">;
}) {
  const c = useThemeColors();
  const [state, setState] = useState<{ busy?: boolean; text?: string; error?: boolean }>({});
  const [imgFailed, setImgFailed] = useState(false);
  const [lightbox, setLightbox] = useState(false);

  const isImage = attachment.kind === "image" || attachment.kind === "screenshot" || Boolean(attachment.mimeType?.startsWith("image/"));
  const safeSrc = attachment.url ? safeImageUrl(attachment.url) : null;
  const resolvedImg = isImage ? resolveImageUri(safeSrc) : null;
  const savePath = canUseFiles && attachment.url?.startsWith("/api/attachments/") ? attachment.url : undefined;
  const sizeLabel = formatBytes(attachment.sizeBytes);

  async function save() {
    if (!savePath || state.busy) return;
    setState({ busy: true, text: "Saving…" });
    try {
      const place = await saveToPhone(pod, savePath, attachment.name, attachment.mimeType ?? "application/octet-stream");
      setState(place ? { text: `Saved to ${place}` } : {});
    } catch (error) {
      setState({ text: errorText(error), error: true });
    }
  }

  if (isImage && resolvedImg && !imgFailed) {
    return (
      <>
        <Pressable
          accessibilityRole="imagebutton"
          accessibilityLabel={`Preview image ${attachment.name}`}
          onPress={() => setLightbox(true)}
          style={({ pressed }) => ({
            width: 56,
            height: 56,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.panelAlt,
            overflow: "hidden",
            opacity: pressed ? 0.78 : 1,
          })}
        >
          <Image
            source={{ uri: resolvedImg }}
            accessibilityLabel={attachment.name}
            resizeMode="cover"
            onError={() => setImgFailed(true)}
            style={{ width: 56, height: 56 }}
          />
        </Pressable>
        <Modal visible={lightbox} transparent animationType="fade" onRequestClose={() => setLightbox(false)}>
          <View style={{ flex: 1, backgroundColor: "#000000dd", justifyContent: "center", padding: 16, gap: 12 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close image preview"
              onPress={() => setLightbox(false)}
              style={{ flex: 1, alignItems: "center", justifyContent: "center" }}
            >
              <Image
                source={{ uri: resolvedImg }}
                accessibilityLabel={attachment.name}
                resizeMode="contain"
                style={{ width: "100%", height: "100%" }}
              />
            </Pressable>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <Text numberOfLines={1} style={{ flex: 1, color: "#ffffff", fontSize: 13 }}>
                {attachment.name}{sizeLabel ? ` · ${sizeLabel}` : ""}
              </Text>
              {savePath ? (
                <Button label={state.busy ? "Saving…" : "Save"} size="sm" onPress={() => void save()} />
              ) : null}
              <Button label="Close" size="sm" onPress={() => setLightbox(false)} />
            </View>
          </View>
        </Modal>
      </>
    );
  }

  return (
    <Pressable
      disabled={!savePath}
      onPress={() => void save()}
      accessibilityRole={savePath ? "button" : undefined}
      accessibilityLabel={savePath ? `Save ${attachment.name} to this phone` : attachment.name}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        backgroundColor: c.panel,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: c.line,
        paddingHorizontal: 10,
        paddingVertical: 6,
        opacity: pressed ? 0.68 : 1,
        maxWidth: "100%",
      })}
    >
      <Text style={{ color: c.muted, fontSize: 12 }}>{isImage ? "▣" : "📎"}</Text>
      <Text numberOfLines={1} style={{ color: c.text, fontSize: 12.5, fontWeight: "600", flexShrink: 1, maxWidth: 180 }}>
        {attachment.name}
      </Text>
      {sizeLabel ? <Text style={{ color: c.muted, fontSize: 11 }}>{sizeLabel}</Text> : null}
      {state.text ? (
        <Text numberOfLines={2} style={{ color: state.error ? c.red : c.muted, fontSize: 11, flexShrink: 1 }}>
          · {state.text}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const AttachmentList = memo(function AttachmentList({
  attachments,
  align = "start",
}: {
  attachments: readonly Pick<Attachment, "id" | "kind" | "name" | "url" | "mimeType" | "sizeBytes">[];
  align?: "start" | "end";
}) {
  if (!attachments.length) return null;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: align === "end" ? "flex-end" : "flex-start",
        gap: 8,
      }}
    >
      {attachments.map((attachment) => (
        <AttachmentItem key={attachment.id} attachment={attachment} />
      ))}
    </View>
  );
});
