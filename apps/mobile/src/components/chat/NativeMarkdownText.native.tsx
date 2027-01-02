import { memo, useCallback, useMemo } from "react";
import { PixelRatio, Platform, StyleSheet, Text, View } from "react-native";
import {
  EnrichedMarkdownText,
  type MarkdownImageOccurrence,
  type MarkdownStyle,
  type TextContextMenuItem,
} from "react-native-enriched-markdown";
import { hapticSend } from "../../lib/haptics";
import { monoFont, radius, typeScale, useTheme, type ThemeColors } from "../../lib/theme";
import {
  analyzeNativeMarkdownForPod,
  DeferredMarkdownImages,
  openSafeLinkDirect,
  openSafeLinkWithCheck,
  resolveImageUri,
  resolveSpoofedLinkForTap,
  safeImageUrl,
  safeLinkUrl,
  type MarkdownTextProps,
} from "./MarkdownText";

const MD4C_FLAGS = {
  latexMath: false,
  admonitions: false,
} as const;

const CONTAINER_STYLE = { flexShrink: 1, minWidth: 0 } as const;

function resolveSafeNativeImageSource(image: MarkdownImageOccurrence) {
  const safe = safeImageUrl(image.url);
  const resolved = resolveImageUri(safe);
  // Returning empty uri tells react-native-enriched-markdown never to request the original URL.
  return { uri: resolved ?? "" };
}

function buildMarkdownStyle(c: ThemeColors, dark: boolean, fontScale: number): MarkdownStyle {
  const body = {
    color: c.text,
    fontSize: typeScale.row.fontSize,
    lineHeight: typeScale.row.lineHeight,
    marginTop: 0,
    marginBottom: 8,
  };
  const heading = (fontSize: number, lineHeight: number) => ({
    ...body,
    color: c.text,
    fontWeight: "bold",
    fontSize,
    lineHeight,
    marginTop: 0,
    marginBottom: 0,
  });

  return {
    paragraph: body,
    h1: heading(18, 24),
    h2: heading(17, 23),
    h3: heading(16, 23),
    h4: heading(16, 23),
    h5: heading(16, 23),
    h6: heading(16, 23),
    strong: {
      color: c.text,
      fontWeight: "bold",
    },
    em: {
      color: c.text,
      fontStyle: "italic",
    },
    strikethrough: {
      color: c.muted,
    },
    link: {
      color: c.accent,
      underline: true,
    },
    code: {
      fontFamily: monoFont,
      color: c.text,
      backgroundColor: c.code,
      borderColor: "transparent",
      fontSize: 13.5,
    },
    codeBlock: {
      ...body,
      color: c.text,
      backgroundColor: c.code,
      fontFamily: monoFont,
      fontSize: 13,
      lineHeight: 19,
      marginTop: 0,
      marginBottom: 0,
      borderRadius: radius.sm,
      borderWidth: 0,
      borderColor: "transparent",
      padding: 12,
      syntaxColors: dark
        ? {
            keyword: "#ff7b72",
            string: "#a5d6ff",
            number: "#79c0ff",
            constant: "#79c0ff",
            comment: "#8b949e",
            function: "#d2a8ff",
            type: "#ffa657",
            property: "#79c0ff",
            tag: "#7ee787",
            attribute: "#79c0ff",
          }
        : {
            keyword: "#cf222e",
            string: "#0a3069",
            number: "#0550ae",
            constant: "#0550ae",
            comment: "#6e7781",
            function: "#8250df",
            type: "#953800",
            property: "#0550ae",
            tag: "#116329",
            attribute: "#0550ae",
          },
    },
    blockquote: {
      ...body,
      color: c.muted,
      backgroundColor: "transparent",
      borderColor: c.lineStrong,
      borderWidth: 2,
      gapWidth: 12,
    },
    list: {
      ...body,
      bulletColor: c.muted,
      markerColor: c.muted,
      gapWidth: Math.round(10 * fontScale),
      itemSpacing: 4,
    },
    thematicBreak: {
      color: c.line,
      height: 1,
      marginTop: 6,
      marginBottom: 6,
    },
    table: {
      ...body,
      color: c.text,
      fontSize: 13,
      lineHeight: 18,
      marginTop: 0,
      marginBottom: 0,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.line,
      headerTextColor: c.muted,
      headerBackgroundColor: c.surface,
      rowEvenBackgroundColor: c.surface,
      rowOddBackgroundColor: c.surface,
      cellPaddingHorizontal: 10,
      cellPaddingVertical: 7,
    },
    taskList: {
      checkedColor: c.accent,
      checkedTextColor: c.muted,
      borderColor: c.lineStrong,
      checkedStrikethrough: false,
    },
    image: {
      maxHeight: 220,
      borderRadius: radius.sm,
      resizeMode: "cover",
      marginTop: 4,
      marginBottom: 8,
    },
  };
}

// Cache the normalized MarkdownStyle object by (scheme, fontScale) so every message row shares one reference.
const styleCache = new Map<string, MarkdownStyle>();
function getCachedMarkdownStyle(c: ThemeColors, dark: boolean, fontScale: number): MarkdownStyle {
  const key = `${dark ? "d" : "l"}:${Math.round(fontScale * 100)}`;
  let style = styleCache.get(key);
  if (!style) {
    style = buildMarkdownStyle(c, dark, fontScale);
    styleCache.set(key, style);
  }
  return style;
}

const HAS_MARKDOWN_OR_LINK = /[\n\r`*_~[\]\\<>]|^\s{0,3}(?:#|[-*+]|\d+[.)])|\b(?:https?|helm|slack):\/\//i;

/**
 * Native C++ `md4c` Markdown renderer powered by `react-native-enriched-markdown` (MIT).
 * - Both finished assistant blocks and the single bounded trailing live block render in
 *   `EnrichedMarkdownText` (`flavor="github"`) with identical styles so transitioning from
 *   live streaming to settled causes 0 px height change and zero native view remounts.
 * - Preserves Helm's safety guarantees (no raw HTML, only `safeLinkUrl` / `safeImageUrl` URLs).
 */
export const NativeMarkdownText = memo(function NativeMarkdownText({
  text,
  messageId,
  streaming = false,
  onOpenLink,
  onOpenMenu,
}: MarkdownTextProps) {
  const { scheme, colors: c } = useTheme();
  const fontScale = PixelRatio.getFontScale();
  const dark = scheme === "dark";

  const markdownStyle = getCachedMarkdownStyle(c, dark, fontScale);
  const analyzed = useMemo(() => analyzeNativeMarkdownForPod(text), [text]);
  const prepared = analyzed.markdown;
  const hasDeferredImages =
    analyzed.externalImages.length > 0 || analyzed.tooLargeImages.length > 0;

  const handleLinkPress = useCallback(
    ({ url }: { url: string }) => {
      const safe = safeLinkUrl(url);
      if (!safe) return;
      // R15-F1b: Check spoofed destination at tap time using the exact URL native md4c hands over.
      openSafeLinkWithCheck(safe, resolveSpoofedLinkForTap(safe, analyzed), onOpenLink);
    },
    [analyzed, onOpenLink],
  );

  const handleImagePress = useCallback(
    ({ url }: { url: string }) => {
      const safe = safeImageUrl(url);
      const resolved = resolveImageUri(safe);
      if (resolved) openSafeLinkDirect(resolved, onOpenLink);
    },
    [onOpenLink],
  );

  const handleCopyPress = useCallback(() => {
    hapticSend();
  }, []);

  const contextMenuItems = useMemo<TextContextMenuItem[] | undefined>(
    () =>
      onOpenMenu
        ? [{ text: "Details", onPress: () => onOpenMenu() }]
        : undefined,
    [onOpenMenu],
  );

  const hasText = prepared.trim().length > 0;
  if (!hasText && !hasDeferredImages) return null;

  const deferredImagesNode = hasDeferredImages ? (
    <DeferredMarkdownImages
      messageId={messageId}
      externalImages={analyzed.externalImages}
      tooLargeImages={analyzed.tooLargeImages}
      onOpenLink={onOpenLink}
    />
  ) : null;

  if (!hasText) {
    return deferredImagesNode;
  }

  // Fast path for short, settled plain-text bubbles (e.g. 1-line user messages): native <Text>
  // avoids allocating a GFM container view while still allowing native selection.
  // Never taken while `streaming` so a live block never swaps view type or height when settling.
  if (!streaming && !HAS_MARKDOWN_OR_LINK.test(prepared) && !onOpenMenu) {
    const plainNode = (
      <Text
        selectable
        selectionColor={c.accentSoft}
        style={{
          color: c.text,
          fontSize: typeScale.row.fontSize,
          lineHeight: typeScale.row.lineHeight,
        }}
      >
        {prepared.trim()}
      </Text>
    );
    if (!deferredImagesNode) return plainNode;
    return (
      <View style={CONTAINER_STYLE}>
        {plainNode}
        {deferredImagesNode}
      </View>
    );
  }

  const nativeMarkdownNode = (
    <EnrichedMarkdownText
      markdown={prepared}
      markdownStyle={markdownStyle}
      containerStyle={CONTAINER_STYLE}
      flavor="github"
      selectable
      selectionColor={c.accentSoft}
      selectionHandleColor={c.accent}
      md4cFlags={MD4C_FLAGS}
      enableTaskListItemToggle={false}
      enableCodeBlockWrapToggle={false}
      spoilerOverlay="solid"
      streamingAnimation={false}
      textBreakStrategy={Platform.OS === "android" ? "simple" : undefined}
      resolveImageSource={resolveSafeNativeImageSource}
      onLinkPress={handleLinkPress}
      onImagePress={handleImagePress}
      onCopyPress={handleCopyPress}
      contextMenuItems={contextMenuItems}
    />
  );

  if (!deferredImagesNode) return nativeMarkdownNode;
  return (
    <View style={CONTAINER_STYLE}>
      {nativeMarkdownNode}
      {deferredImagesNode}
    </View>
  );
});
