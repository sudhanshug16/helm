import { useMemo, useState } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import { studioMapLocations, type ComponentId, type StudioMapWidget, type StudioPinIcon } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, Text } from "../kit";
import { AppOptionPill } from "./AppPrimitives";
import { PartErrorCard } from "./PartErrorCard";
import { sourceRows, type MobileAppHost } from "./types";

const PIN_GLYPH: Record<StudioPinIcon, string> = {
  pin: "●",
  dot: "•",
  star: "★",
  home: "⌂",
  flag: "⚑",
  truck: "⛟",
  store: "▣",
  person: "◉",
};

/**
 * Flat mobile Map part:
 * - Relative coordinate map canvas with tap-to-focus stops.
 * - Optional category filter pills when multiple categories exist.
 * - Clean stop rows with open-record link, "Map ↗", and "Open route ↗" Google Maps directions.
 */
export function MapPart({
  host,
  cid,
  widget,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  widget: StudioMapWidget;
}) {
  const c = useThemeColors();
  const state = widget.query ? host.pageData?.sources[widget.query] : undefined;
  const rows = sourceRows(state);
  const [categoryFilter, setCategoryFilter] = useState<string>();
  const [focusedIndex, setFocusedIndex] = useState<number>();

  const { pins, invalidRows, overflowRows } = useMemo(
    () => studioMapLocations(widget, rows ?? []),
    [rows, widget],
  );

  const categories = useMemo(
    () => [...new Set(pins.map((p) => p.category).filter((cat): cat is string => Boolean(cat)))],
    [pins],
  );

  const visiblePins = useMemo(
    () => (categoryFilter ? pins.filter((p) => p.category === categoryFilter) : pins),
    [categoryFilter, pins],
  );

  const plotted = useMemo(() => {
    if (visiblePins.length === 0) return [];
    const lats = visiblePins.map((p) => p.lat);
    const lngs = visiblePins.map((p) => p.lng);
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs);
    const maxLng = Math.max(...lngs);
    const latSpan = Math.max(0.005, maxLat - minLat);
    const lngSpan = Math.max(0.005, maxLng - minLng);
    return visiblePins.map((pin, idx) => ({
      pin,
      idx,
      xPct: 16 + ((pin.lng - minLng) / lngSpan) * 68,
      yPct: 18 + (1 - (pin.lat - minLat) / latSpan) * 62,
    }));
  }, [visiblePins]);

  if (widget.query && !rows) {
    const queryDef = host.doc.queries[widget.query];
    const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
    const connMatch = connSlot ? host.pageData?.connections?.find((m) => m.slot === connSlot) : undefined;
    if (connMatch && connMatch.state !== "matched") return null;
    if (state && state.status !== "ok") {
      return <PartErrorCard host={host} state={state} queryId={widget.query} componentId={cid} noun={widget.label} />;
    }
    return (
      <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
        <Text variant="row" weight="semibold">{widget.label}</Text>
        <Text variant="meta" tone="muted">
          {host.loading
            ? "Loading map…"
            : host.offline
              ? "You're offline — reconnect to load map locations."
              : "No locations yet."}
        </Text>
      </View>
    );
  }

  const firstPin = visiblePins[0];
  const lastPin = visiblePins[visiblePins.length - 1];
  const routeUrl =
    widget.route && widget.route !== "none" && firstPin && lastPin && visiblePins.length >= 2
      ? `https://www.google.com/maps/dir/?api=1&origin=${firstPin.lat},${firstPin.lng}&destination=${lastPin.lat},${lastPin.lng}`
        + (visiblePins.length > 2
          ? `&waypoints=${encodeURIComponent(visiblePins.slice(1, -1).slice(0, 8).map((p) => `${p.lat},${p.lng}`).join("|"))}`
          : "")
        + `&travelmode=${widget.travelMode ?? "driving"}`
      : undefined;

  return (
    <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
      <View style={styles.spread}>
        <View style={styles.flex1}>
          <Text variant="row" weight="semibold">{widget.label}</Text>
          <Text variant="meta" tone="muted">
            {visiblePins.length} {visiblePins.length === 1 ? "stop" : "stops"}
            {widget.route === "directions" ? ` · ${widget.travelMode ?? "driving"}` : ""}
          </Text>
        </View>
        {routeUrl ? (
          <Button size="sm" tone="primary" label="Open route ↗" onPress={() => void Linking.openURL(routeUrl)} />
        ) : null}
      </View>

      {state && state.status !== "ok" ? (
        <PartErrorCard host={host} state={state} queryId={widget.query} componentId={cid} noun={widget.label} hasLastGood />
      ) : null}

      {categories.length > 1 ? (
        <View style={styles.wrapRow}>
          <AppOptionPill label="All" selected={!categoryFilter} onPress={() => setCategoryFilter(undefined)} />
          {categories.map((cat) => (
            <AppOptionPill
              key={cat}
              label={cat}
              selected={categoryFilter === cat}
              onPress={() => setCategoryFilter(categoryFilter === cat ? undefined : cat)}
            />
          ))}
        </View>
      ) : null}

      {visiblePins.length === 0 ? (
        <Text variant="meta" tone="muted">Nothing with a map address right now.</Text>
      ) : (
        <>
          <View
            accessibilityLabel={`${widget.label} map with ${visiblePins.length} pins`}
            style={[
              styles.canvas,
              {
                height: Math.min(220, Math.max(150, widget.height ? Math.round(widget.height * 0.55) : 170)),
                backgroundColor: c.canvas,
                borderRadius: radius.sm,
              },
            ]}
          >
            {[25, 50, 75].map((pct) => (
              <View
                key={`h-${pct}`}
                style={{ position: "absolute", left: 0, right: 0, top: `${pct}%`, height: StyleSheet.hairlineWidth, backgroundColor: c.line }}
              />
            ))}
            {[25, 50, 75].map((pct) => (
              <View
                key={`v-${pct}`}
                style={{ position: "absolute", top: 0, bottom: 0, left: `${pct}%`, width: StyleSheet.hairlineWidth, backgroundColor: c.line }}
              />
            ))}

            {plotted.map(({ pin, idx, xPct, yPct }) => {
              const active = focusedIndex === idx;
              const color = pin.color ?? c.accent;
              return (
                <Pressable
                  key={`${pin.label}-${idx}`}
                  accessibilityRole="button"
                  accessibilityLabel={pin.label}
                  onPress={() => setFocusedIndex(active ? undefined : idx)}
                  style={[
                    styles.pinMarker,
                    {
                      left: `${xPct}%`,
                      top: `${yPct}%`,
                      backgroundColor: active ? c.primary : color,
                      borderColor: c.surface,
                    },
                  ]}
                >
                  <Text variant="caption" weight="semibold" style={{ color: active ? c.primaryInk : "#ffffff" }}>
                    {widget.route && widget.route !== "none" ? String(idx + 1) : PIN_GLYPH[pin.icon ?? "pin"]}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.pinList}>
            {visiblePins.map((pin, idx) => {
              const active = focusedIndex === idx;
              return (
                <View
                  key={`${pin.label}-${idx}`}
                  style={[
                    styles.pinRow,
                    idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.sm } : null,
                    active ? { backgroundColor: c.accentSoft, borderRadius: radius.sm, padding: space.sm } : null,
                  ]}
                >
                  <View style={styles.pinLead}>
                    <View style={[styles.pinBadge, { backgroundColor: pin.color ?? c.accent }]}>
                      <Text variant="caption" weight="semibold" style={{ color: "#ffffff" }}>
                        {widget.route && widget.route !== "none" ? idx + 1 : PIN_GLYPH[pin.icon ?? "pin"]}
                      </Text>
                    </View>
                    <View style={styles.flex1}>
                      <Text variant="body" weight="medium" numberOfLines={1}>{pin.label}</Text>
                      <Text variant="caption" tone="muted" numberOfLines={1} tabular>
                        {pin.category ? `${pin.category} · ` : ""}
                        {pin.lat.toFixed(4)}, {pin.lng.toFixed(4)}
                      </Text>
                    </View>
                  </View>
                  <View style={styles.pinActions}>
                    {widget.link && pin.row ? (
                      <Button size="sm" tone="secondary" label="Open" onPress={() => host.follow(widget.link!, pin.row)} />
                    ) : null}
                    <Button
                      size="sm"
                      tone="ghost"
                      label="Map ↗"
                      onPress={() => void Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lng}`)}
                    />
                  </View>
                </View>
              );
            })}
          </View>

          {invalidRows > 0 || overflowRows > 0 ? (
            <Text variant="caption" tone="muted">
              {invalidRows > 0 ? `${invalidRows} item${invalidRows === 1 ? "" : "s"} had no valid address. ` : ""}
              {overflowRows > 0 ? `Showing first ${visiblePins.length} stops.` : ""}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  surface: {
    padding: space.gutter,
    gap: space.md,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  wrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  canvas: {
    overflow: "hidden",
    position: "relative",
  },
  pinMarker: {
    position: "absolute",
    transform: [{ translateX: -14 }, { translateY: -14 }],
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  pinList: {
    gap: space.sm,
  },
  pinRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  pinLead: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  pinBadge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  pinActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xxs,
    flexShrink: 0,
  },
});
