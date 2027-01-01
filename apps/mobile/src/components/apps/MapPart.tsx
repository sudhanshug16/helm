import { useMemo, useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import { studioMapLocations, type ComponentId, type StudioMapWidget, type StudioPinIcon } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, Chip, EmptyState, useUi } from "../ui";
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
 * Mobile Map part:
 * - Visual coordinate map canvas plotting pins in relative geographic position with tap-to-focus.
 * - Category filter chips when multiple categories exist.
 * - Pin cards with open-record link, "Map ↗", and "Open route ↗" Google Maps directions.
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
  const s = useUi();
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

  // Normalize lat/lng onto a clean visual 2D map preview box.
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
      <View style={s.panel}>
        <Text style={s.label}>{widget.label}</Text>
        <Text style={s.muted}>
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
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      <View style={s.spread}>
        <View style={{ flex: 1 }}>
          <Text style={[s.label, { fontSize: 15 }]}>{widget.label}</Text>
          <Text style={s.muted}>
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
        <View style={s.actions}>
          <Chip label="All" selected={!categoryFilter} onPress={() => setCategoryFilter(undefined)} />
          {categories.map((cat) => (
            <Chip
              key={cat}
              label={cat}
              selected={categoryFilter === cat}
              onPress={() => setCategoryFilter(categoryFilter === cat ? undefined : cat)}
            />
          ))}
        </View>
      ) : null}

      {visiblePins.length === 0 ? (
        <EmptyState title="No locations" body="Nothing with a map address right now." />
      ) : (
        <>
          {/* Visual map canvas with subtle grid and interactive pins */}
          <View
            accessibilityLabel={`${widget.label} map with ${visiblePins.length} pins`}
            style={{
              height: Math.min(220, Math.max(150, widget.height ? Math.round(widget.height * 0.55) : 170)),
              borderRadius: 14,
              backgroundColor: c.panelAlt,
              borderWidth: 1,
              borderColor: c.line,
              overflow: "hidden",
              position: "relative",
            }}
          >
            {/* Subtle map grid lines */}
            {[25, 50, 75].map((pct) => (
              <View
                key={`h-${pct}`}
                style={{ position: "absolute", left: 0, right: 0, top: `${pct}%`, height: 1, backgroundColor: c.line + "55" }}
              />
            ))}
            {[25, 50, 75].map((pct) => (
              <View
                key={`v-${pct}`}
                style={{ position: "absolute", top: 0, bottom: 0, left: `${pct}%`, width: 1, backgroundColor: c.line + "55" }}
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
                  style={{
                    position: "absolute",
                    left: `${xPct}%`,
                    top: `${yPct}%`,
                    transform: [{ translateX: -14 }, { translateY: -14 }],
                    width: 28,
                    height: 28,
                    borderRadius: 14,
                    backgroundColor: active ? c.primary : color,
                    borderWidth: 2,
                    borderColor: c.panel,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: active ? c.primaryInk : "#ffffff", fontSize: 12, fontWeight: "900" }}>
                    {widget.route && widget.route !== "none" ? String(idx + 1) : PIN_GLYPH[pin.icon ?? "pin"]}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Pin list */}
          <View style={{ gap: 8 }}>
            {visiblePins.map((pin, idx) => {
              const active = focusedIndex === idx;
              return (
                <View
                  key={`${pin.label}-${idx}`}
                  style={[
                    s.spread,
                    idx > 0 ? s.divider : null,
                    active ? { backgroundColor: c.accentSoft, borderRadius: 10, padding: 8 } : null,
                  ]}
                >
                  <View style={[s.row, { flex: 1, minWidth: 0 }]}>
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        backgroundColor: pin.color ?? c.accent,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "800" }}>
                        {widget.route && widget.route !== "none" ? idx + 1 : PIN_GLYPH[pin.icon ?? "pin"]}
                      </Text>
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={s.label} numberOfLines={1}>{pin.label}</Text>
                      <Text style={s.muted} numberOfLines={1}>
                        {pin.category ? `${pin.category} · ` : ""}
                        {pin.lat.toFixed(4)}, {pin.lng.toFixed(4)}
                      </Text>
                    </View>
                  </View>
                  <View style={s.row}>
                    {widget.link && pin.row ? (
                      <Button size="sm" label="Open" onPress={() => host.follow(widget.link!, pin.row)} />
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
            <Text style={s.muted}>
              {invalidRows > 0 ? `${invalidRows} item${invalidRows === 1 ? "" : "s"} had no valid address. ` : ""}
              {overflowRows > 0 ? `Showing first ${visiblePins.length} stops.` : ""}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}
