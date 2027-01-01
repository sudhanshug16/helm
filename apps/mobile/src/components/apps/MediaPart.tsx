import { useEffect, useState } from "react";
import { Image, Linking, Text, View } from "react-native";
import { readField, studioImageSource, type AppMediaComponent, type ComponentId } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, useUi } from "../ui";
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
  const s = useUi();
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
      <View style={[s.panel, { padding: 14, gap: 8 }]}>
        <View style={s.spread}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={s.label}>{component.label}</Text>
            <Text style={s.muted} numberOfLines={1}>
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
      </View>
    );
  }

  if (!url || imgFailed) {
    return (
      <View style={[s.panel, { paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }]}>
        <Text style={s.label}>{component.label}</Text>
        <Text style={s.muted} numberOfLines={1}>
          {imgFailed ? "Photo unavailable" : (component.emptyText ?? "No photo yet")}
        </Text>
      </View>
    );
  }

  return (
    <View style={[s.panel, { padding: 12, gap: 8 }]}>
      <Text style={s.label}>{component.label}</Text>
      <Image
        accessibilityLabel={alt}
        source={{ uri: url }}
        resizeMode="cover"
        onError={() => setImgFailed(true)}
        style={{
          width: "100%",
          height: component.height ?? 200,
          borderRadius: 12,
          backgroundColor: c.panelAlt,
        }}
      />
    </View>
  );
}
