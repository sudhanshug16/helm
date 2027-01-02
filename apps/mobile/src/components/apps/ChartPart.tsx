import { StyleSheet, View } from "react-native";
import { readField, type ComponentId, type StudioWidgetComponent } from "@helm/protocol";
import { radius, space, useTheme, useThemeColors } from "../../lib/theme";
import { Text } from "../kit";
import { PartErrorCard } from "./PartErrorCard";
import { connectionForSlot, displayValue, formatNumber, humanizeValue, sourceRows, toNumber, toneColor, type MobileAppHost } from "./types";

type ChartWidget = Extract<
  StudioWidgetComponent,
  { kind: "barChart" | "lineChart" | "areaChart" | "pieChart" | "donutChart" }
>;

const SERIES_PALETTE_DARK = ["#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#ff8598", "#60a5fa", "#f97316"];
const SERIES_PALETTE_LIGHT = ["#025e91", "#047857", "#92400e", "#6d28d9", "#be123c", "#0369a1", "#c2410c"];

/**
 * Flat mobile chart renderer supporting bar, line, area, pie, and donut charts
 * without native SVG/canvas dependencies so it renders identically on iOS, Android, and Web.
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
  const { scheme } = useTheme();
  const c = useThemeColors();
  const state = widget.query ? host.pageData?.sources[widget.query] : undefined;
  const rows = sourceRows(state);
  const queryDef = widget.query ? host.doc.queries[widget.query] : undefined;
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  const waitingForConn = Boolean(connMatch && connMatch.state !== "matched");
  const palette = scheme === "light" ? SERIES_PALETTE_LIGHT : SERIES_PALETTE_DARK;
  const ink = toneColor(c, widget.tone ?? "accent");

  if (!rows) {
    if (waitingForConn) return null;
    if (state && state.status !== "ok") {
      return <PartErrorCard host={host} state={state} queryId={widget.query} componentId={cid} noun={widget.label} />;
    }
    return (
      <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
        <Text variant="row" weight="semibold">{widget.label}</Text>
        <Text variant="meta" tone="muted">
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
      const labelText =
        rawLabel !== undefined && rawLabel !== null && rawLabel !== ""
          ? typeof rawLabel === "string" && /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(rawLabel.trim())
            ? humanizeValue(rawLabel)
            : displayValue(rawLabel)
          : `#${index + 1}`;
      return {
        label: labelText,
        value: toNumber(rawVal) ?? 0,
      };
    })
    .slice(0, 24);

  if (points.length === 0) {
    return (
      <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
        <Text variant="row" weight="semibold">{widget.label}</Text>
        <Text variant="meta" tone="muted">Nothing to show for the current selection.</Text>
      </View>
    );
  }

  const isShare = widget.kind === "pieChart" || widget.kind === "donutChart";
  const isTrend = widget.kind === "lineChart" || widget.kind === "areaChart";
  const total = points.reduce((sum, p) => sum + Math.max(0, p.value), 0);
  const max = Math.max(1, ...points.map((p) => Math.abs(p.value)));

  return (
    <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
      <View style={styles.spread}>
        <Text variant="row" weight="semibold" style={styles.flex1} numberOfLines={2}>
          {widget.label}
        </Text>
        {isShare && total > 0 ? (
          <Text variant="meta" tone="muted" tabular>
            Total {formatNumber(total)}
          </Text>
        ) : null}
      </View>

      {state && state.status !== "ok" ? (
        <PartErrorCard host={host} state={state} queryId={widget.query} componentId={cid} noun={widget.label} hasLastGood />
      ) : null}

      {isShare && total > 0 ? (
        <View
          style={[
            styles.shareStrip,
            {
              height: widget.kind === "donutChart" ? 12 : 16,
              backgroundColor: c.canvas,
              borderRadius: radius.full,
            },
          ]}
        >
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

      {isTrend ? (
        <View style={styles.trendWrap}>
          <View style={styles.trendPlot}>
            {points.map((pt, idx) => {
              const heightPct = Math.max(6, (Math.abs(pt.value) / max) * 100);
              return (
                <View key={`${pt.label}-${idx}`} style={styles.trendCol}>
                  <View style={[styles.trendDot, { backgroundColor: ink }]} />
                  <View
                    style={{
                      width: widget.kind === "areaChart" ? "100%" : 3,
                      height: `${Math.min(86, heightPct)}%`,
                      borderRadius: 4,
                      backgroundColor: widget.kind === "areaChart" ? `${ink}44` : `${ink}88`,
                      borderTopWidth: widget.kind === "areaChart" ? 2 : 0,
                      borderTopColor: ink,
                    }}
                  />
                </View>
              );
            })}
          </View>
          <View style={styles.spread}>
            <Text variant="caption" tone="subtle" numberOfLines={1}>{points[0]?.label}</Text>
            <Text variant="caption" tone="subtle" numberOfLines={1}>{points[points.length - 1]?.label}</Text>
          </View>
        </View>
      ) : null}

      <View style={styles.rows}>
        {points.map((pt, idx) => {
          const ratio = isShare ? (total ? Math.max(0, pt.value) / total : 0) : Math.abs(pt.value) / max;
          const barColor = isShare ? palette[idx % palette.length]! : ink;
          return (
            <View key={`${pt.label}-${idx}`} style={styles.rowItem}>
              <View style={styles.spread}>
                <View style={styles.labelRow}>
                  {isShare ? <View style={[styles.dot, { backgroundColor: barColor }]} /> : null}
                  <Text variant="meta" style={styles.flex1} numberOfLines={1}>
                    {pt.label}
                  </Text>
                </View>
                <Text variant="meta" weight="medium" tabular>
                  {formatNumber(pt.value)}
                  {isShare ? ` · ${Math.round(ratio * 100)}%` : ""}
                </Text>
              </View>
              {!isShare ? (
                <View style={[styles.track, { backgroundColor: c.canvas, borderRadius: radius.full }]}>
                  <View
                    style={{
                      width: `${Math.max(2, ratio * 100)}%`,
                      height: "100%",
                      borderRadius: radius.full,
                      backgroundColor: barColor,
                    }}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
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
  shareStrip: {
    flexDirection: "row",
    overflow: "hidden",
    gap: 2,
  },
  trendWrap: {
    gap: space.xs,
  },
  trendPlot: {
    height: 112,
    flexDirection: "row",
    alignItems: "flex-end",
    gap: space.xs,
    paddingTop: space.sm,
    paddingHorizontal: 2,
  },
  trendCol: {
    flex: 1,
    height: "100%",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 3,
  },
  trendDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  rows: {
    gap: space.sm,
  },
  rowItem: {
    gap: space.xxs,
  },
  labelRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  track: {
    height: 7,
    overflow: "hidden",
  },
});
