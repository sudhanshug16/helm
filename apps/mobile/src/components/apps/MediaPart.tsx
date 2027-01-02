import { useEffect, useState } from "react";
import { Image, Linking, StyleSheet, View } from "react-native";
import { readField, studioImageSource, type AppMediaComponent, type ComponentId } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, Text } from "../kit";
import { PartErrorCard } from "./PartErrorCard";
import { displayValue, present, sourceRows, type MobileAppHost } from "./types";

/** Renders a `media` part (`photo` or `file`) with strict HTTPS URL checking and clean empty fallback. */
export function MediaPart({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: AppMediaComponent;
}) {
  const c = useThemeColors();
  const state = component.query ? host.pageData?.sources[component.query] : undefined;
  const row = sourceRows(state)?.[0];
  const boundSrc = row && component.valueField ? readField(row, component.valueField) : undefined;
  const altVal = row && component.altField ? readField(row, component.altField) : undefined;
  const alt = present(altVal) ? displayValue(altVal) : component.label;
  const url = studioImageSource(boundSrc ?? component.src);
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => setImgFailed(false), [url]);

  if (state && state.status !== "ok" && !url) {
    return <PartErrorCard host={host} state={state} queryId={component.query} componentId={cid} noun={component.label} />;
  }

  if (component.kind === "file") {
    return (
      <View style={[styles.surface, styles.spread, { backgroundColor: c.surface, borderRadius: radius.md }]}>
        <View style={styles.flex1}>
          <Text variant="body" weight="medium">{component.label}</Text>
          <Text variant="meta" tone="muted" numberOfLines={1}>
            {url ? alt : (component.emptyText ?? "No file attached.")}
          </Text>
        </View>
        {url ? (
          <Button
            size="sm"
            tone="primary"
            label={component.downloadable ? "Open file ↗" : "View ↗"}
            onPress={() => void Linking.openURL(url)}
          />
        ) : null}
      </View>
    );
  }

  if (!url || imgFailed) {
    return (
      <View style={[styles.emptyRow, { backgroundColor: c.surface, borderRadius: radius.md }]}>
        <Text variant="body" weight="medium">{component.label}</Text>
        <Text variant="meta" tone="muted" numberOfLines={1}>
          {imgFailed ? "Photo unavailable" : (component.emptyText ?? "No photo yet")}
        </Text>
      </View>
    );
  }

  return (
    <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
      <Text variant="body" weight="medium">{component.label}</Text>
      <Image
        accessibilityLabel={alt}
        source={{ uri: url }}
        resizeMode="cover"
        onError={() => setImgFailed(true)}
        style={[
          styles.photo,
          {
            height: component.height ?? 200,
            borderRadius: radius.sm,
            backgroundColor: c.canvas,
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  surface: {
    padding: space.gutter,
    gap: space.sm,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  emptyRow: {
    paddingHorizontal: space.gutter,
    paddingVertical: space.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  photo: {
    width: "100%",
  },
});
