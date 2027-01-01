import { Text, View } from "react-native";
import { readField, type ComponentId, type StudioWidgetComponent } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { EmptyState, useUi } from "../ui";
import { PartErrorCard } from "./PartErrorCard";
import { connectionForSlot, displayValue, formatNumber, sourceRows, toNumber, toneColor, type MobileAppHost } from "./types";

type ChartWidget = Extract<
  StudioWidgetComponent,
  { kind: "barChart" | "lineChart" | "areaChart" | "pieChart" | "donutChart" }
>;

const SERIES_PALETTE_DARK = ["#60a5fa", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#38bdf8", "#f97316"];
const SERIES_PALETTE_LIGHT = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#e11d48", "#0284c7", "#ea580c"];

/**
 * Clean mobile chart renderer supporting bar, line, area, pie, and donut charts
 * without native SVG/canvas dependencies so it renders identically on iOS, Android, and Web export.
 */
export function ChartPart({
  host,
  cid,
  widget,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  widget: ChartWidget;
}) {
  const s = useUi();
  const c = useThemeColors();
  const state = widget.query ? host.pageData?.sources[widget.query] : undefined;
  const rows = sourceRows(state);
  const queryDef = widget.query ? host.doc.queries[widget.query] : undefined;
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  const waitingForConn = Boolean(connMatch && connMatch.state !== "matched");
  const palette = c.bg === "#f6f7f9" ? SERIES_PALETTE_LIGHT : SERIES_PALETTE_DARK;
  const ink = toneColor(c, widget.tone ?? "accent");

  if (!rows) {
    if (waitingForConn) return null;
    if (state && state.status !== "ok") {
      return <PartErrorCard host={host} state={state} queryId={widget.query} componentId={cid} noun={widget.label} />;
    }
    return (
      <View style={s.panel}>
        <Text style={s.label}>{widget.label}</Text>
        <Text style={s.muted}>
          {host.loading
            ? `Loading ${widget.label.toLowerCase()}…`
            : host.offline
              ? `You're offline — reconnect to load ${widget.label.toLowerCase()}.`
              : "No data yet."}
        </Text>
      </View>
    );
  }

  const points = rows
    .map((row, index) => {
      const rawLabel = widget.labelField ? readField(row, widget.labelField) : undefined;
      const rawVal = widget.valueField ? readField(row, widget.valueField) : undefined;
      return {
        label: rawLabel !== undefined && rawLabel !== null && rawLabel !== "" ? displayValue(rawLabel) : `#${index + 1}`,
        value: toNumber(rawVal) ?? 0,
      };
    })
    .slice(0, 24);

  if (points.length === 0) {
    return (
      <View style={s.panel}>
        <Text style={s.label}>{widget.label}</Text>
        <EmptyState title="No chart data" body="Nothing to plot for the current selection." />
      </View>
    );
  }

  const isShare = widget.kind === "pieChart" || widget.kind === "donutChart";
  const isTrend = widget.kind === "lineChart" || widget.kind === "areaChart";
  const total = points.reduce((sum, p) => sum + Math.max(0, p.value), 0);
  const max = Math.max(1, ...points.map((p) => Math.abs(p.value)));

  return (
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      <View style={s.spread}>
        <Text style={[s.label, { fontSize: 15, flex: 1 }]} numberOfLines={2}>{widget.label}</Text>
        {isShare && total > 0 ? <Text style={s.muted}>Total {formatNumber(total)}</Text> : null}
      </View>

      {state && state.status !== "ok" ? (
        <PartErrorCard host={host} state={state} queryId={widget.query} componentId={cid} noun={widget.label} hasLastGood />
      ) : null}

      {/* Stacked proportion strip for pie / donut charts */}
      {isShare && total > 0 ? (
        <View style={{ height: widget.kind === "donutChart" ? 14 : 18, borderRadius: 9, flexDirection: "row", overflow: "hidden", backgroundColor: c.panelAlt, gap: 2 }}>
          {points.map((pt, idx) => {
            const pct = (Math.max(0, pt.value) / total) * 100;
            if (pct <= 0) return null;
            return (
              <View
                key={`${pt.label}-${idx}`}
                style={{ flex: pct, backgroundColor: palette[idx % palette.length], height: "100%" }}
              />
            );
          })}
        </View>
      ) : null}

      {/* Vertical column trend preview for line / area charts */}
      {isTrend ? (
        <View style={{ gap: 6 }}>
          <View style={{ height: 112, flexDirection: "row", alignItems: "flex-end", gap: 6, paddingTop: 8, paddingHorizontal: 2 }}>
            {points.map((pt, idx) => {
              const heightPct = Math.max(6, (Math.abs(pt.value) / max) * 100);
              return (
                <View key={`${pt.label}-${idx}`} style={{ flex: 1, height: "100%", justifyContent: "flex-end", alignItems: "center", gap: 3 }}>
                  <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: ink }} />
                  <View
                    style={{
                      width: widget.kind === "areaChart" ? "100%" : 3,
                      height: `${Math.min(86, heightPct)}%`,
                      borderRadius: 4,
                      backgroundColor: widget.kind === "areaChart" ? ink + "44" : ink + "88",
                      borderTopWidth: widget.kind === "areaChart" ? 2 : 0,
                      borderTopColor: ink,
                    }}
                  />
                </View>
              );
            })}
          </View>
          <View style={s.spread}>
            <Text style={[s.muted, { fontSize: 11 }]} numberOfLines={1}>{points[0]?.label}</Text>
            <Text style={[s.muted, { fontSize: 11 }]} numberOfLines={1}>{points[points.length - 1]?.label}</Text>
          </View>
        </View>
      ) : null}

      {/* Clean breakdown rows with labels, values, percentages, and bars */}
      <View style={{ gap: 8 }}>
        {points.map((pt, idx) => {
          const ratio = isShare ? (total ? Math.max(0, pt.value) / total : 0) : Math.abs(pt.value) / max;
          const barColor = isShare ? palette[idx % palette.length]! : ink;
          return (
            <View key={`${pt.label}-${idx}`} style={{ gap: 4 }}>
              <View style={s.spread}>
                <View style={[s.row, { flex: 1, gap: 6 }]}>
                  {isShare ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: barColor }} /> : null}
                  <Text style={[s.body, { fontSize: 13, flex: 1 }]} numberOfLines={1}>{pt.label}</Text>
                </View>
                <Text style={[s.label, { fontSize: 13 }]}>
                  {formatNumber(pt.value)}
                  {isShare ? ` · ${Math.round(ratio * 100)}%` : ""}
                </Text>
              </View>
              {!isShare ? (
                <View style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
                  <View style={{ width: `${Math.max(2, ratio * 100)}%`, height: "100%", borderRadius: 4, backgroundColor: barColor }} />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}
