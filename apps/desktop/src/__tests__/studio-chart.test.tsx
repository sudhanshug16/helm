import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeNiceScale,
  formatCompactNumber,
  formatFullNumber,
  StudioChart,
  type StudioChartKind,
  type StudioChartTone,
} from "../views/studio/StudioChart";

const SAMPLE_SERIES = [
  { label: "Mon", value: 120 },
  { label: "Tue", value: 185 },
  { label: "Wed", value: 160 },
  { label: "Thu", value: 240 },
  { label: "Fri", value: 210 },
] as const;

describe("StudioChart variants and accessibility", () => {
  const kinds: StudioChartKind[] = ["barChart", "lineChart", "areaChart", "pieChart", "donutChart"];

  for (const kind of kinds) {
    test(`renders ${kind} with accessible figure, SVG metadata, tooltips, and sr-only data table`, () => {
      const html = renderToStaticMarkup(
        <StudioChart kind={kind} label="Weekly signups" points={SAMPLE_SERIES} tone="accent" />,
      );
      expect(html).toContain(`data-studio-chart="${kind}"`);
      expect(html).toContain('role="figure"');
      expect(html).toContain('aria-label="Weekly signups"');
      expect(html).toContain('role="img"');
      expect(html).toContain("<title");
      expect(html).toContain("<desc");
      expect(html).toContain('class="sr-only"');
      expect(html).toContain("Mon");
      expect(html).toContain("240");
      expect(html).not.toContain("NaN");
      expect(html).not.toContain("Infinity");
    });
  }

  test("areaChart renders a linearGradient fill and trend delta badge", () => {
    const html = renderToStaticMarkup(
      <StudioChart kind="areaChart" label="Active sessions" points={SAMPLE_SERIES} tone="success" />,
    );
    expect(html).toContain("<linearGradient");
    expect(html).toContain("url(#studio-chart-grad-");
    // 120 -> 210 is +75%
    expect(html).toContain("+75%");
    expect(html).toContain("var(--c-ok)");
  });

  test("donutChart renders center total and proportional legend percentages", () => {
    const html = renderToStaticMarkup(
      <StudioChart
        kind="donutChart"
        label="Plan mix"
        points={[
          { label: "Pro", value: 75 },
          { label: "Starter", value: 25 },
        ]}
        tone="accent"
      />,
    );
    expect(html).toContain("100");
    expect(html).toContain("Total");
    expect(html).toContain("75%");
    expect(html).toContain("25%");
    expect(html).toContain("@max-[380px]:flex-col");
  });

  test("maps all five tones to Helm semantic CSS variables without hardcoded hex colors", () => {
    const expectedVar: Record<StudioChartTone, string> = {
      neutral: "var(--c-primary)",
      accent: "var(--c-info)",
      success: "var(--c-ok)",
      warning: "var(--c-warn)",
      danger: "var(--c-bad)",
    };
    for (const [tone, token] of Object.entries(expectedVar) as [StudioChartTone, string][]) {
      const html = renderToStaticMarkup(
        <StudioChart kind="barChart" label={`Tone ${tone}`} points={SAMPLE_SERIES} tone={tone} />,
      );
      expect(html).toContain(`data-tone="${tone}"`);
      expect(html).toContain(token);
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    }
  });
});

describe("StudioChart scales, zero, and negative values", () => {
  test("computeNiceScale anchors bar charts to zero and preserves tight non-zero trends for lines", () => {
    const barScale = computeNiceScale([98, 99.2, 100.4], { forceZero: true });
    expect(barScale.min).toBe(0);
    expect(barScale.max).toBeGreaterThanOrEqual(100.4);

    const lineScale = computeNiceScale([98, 99.2, 100.4], { forceZero: false });
    expect(lineScale.min).toBeGreaterThan(90);
    expect(lineScale.max).toBeGreaterThanOrEqual(100.4);

    const mixedScale = computeNiceScale([-45, 0, 80], { forceZero: true });
    expect(mixedScale.min).toBeLessThanOrEqual(-45);
    expect(mixedScale.max).toBeGreaterThanOrEqual(80);
    expect(mixedScale.ticks).toContain(0);

    const allZeroScale = computeNiceScale([0, 0, 0], { forceZero: true });
    expect(allZeroScale.min).toBe(0);
    expect(allZeroScale.max).toBeGreaterThan(0);
  });

  test("barChart renders mixed negative, zero, and positive bars cleanly", () => {
    const html = renderToStaticMarkup(
      <StudioChart
        kind="barChart"
        label="Net margin"
        points={[
          { label: "Q1", value: -40 },
          { label: "Q2", value: 0 },
          { label: "Q3", value: 65 },
        ]}
        tone="accent"
      />,
    );
    expect(html).toContain("Q1: -40");
    expect(html).toContain("Q2: 0");
    expect(html).toContain("Q3: 65");
    expect(html).toContain("var(--c-bad)");
    expect(html).not.toContain("NaN");
  });

  test("close line-chart ticks stay distinguishable across compact and decimal ranges", () => {
    for (const values of [[10_000, 10_010], [120.1, 120.2]]) {
      const points = values.map((value, i) => ({ label: `Day ${i + 1}`, value }));
      const html = renderToStaticMarkup(<StudioChart kind="lineChart" label="Trend" points={points} />);
      const labels = Array.from(html.matchAll(/<text [^>]*dominant-baseline="central"[^>]*>([^<]+)<\/text>/g), (m) => m[1]);
      expect(labels).toEqual(computeNiceScale(values, { forceZero: false }).ticks.map(String));
    }
  });

  test("negative-only areas close at the zero tick above the data", () => {
    const html = renderToStaticMarkup(
      <StudioChart kind="areaChart" label="Loss" points={[{ label: "Mon", value: -11 }, { label: "Tue", value: -10 }]} />,
    );
    const zero = html.match(/<text [^>]* y="([^"]+)"[^>]*>0<\/text>/)?.[1];
    const path = html.match(/<path d="M ([^"]+) Z" fill="url\(/)?.[1];
    expect(zero).toBeDefined();
    expect(path).toBeDefined();
    const y = path!.split(" L ").map((point) => Number(point.split(" ")[1]));
    expect(y.slice(-2)).toEqual([Number(zero), Number(zero)]);
    expect(y.slice(0, 2).every((value) => value > Number(zero))).toBe(true);
  });

  test("cartesian charts handle all-zero datasets without inventing non-zero values", () => {
    const html = renderToStaticMarkup(
      <StudioChart
        kind="lineChart"
        label="Errors"
        points={[
          { label: "Mon", value: 0 },
          { label: "Tue", value: 0 },
        ]}
      />,
    );
    expect(html).toContain("All values are 0");
    expect(html).toContain("0%");
    expect(html).not.toContain("NaN");
  });

  test("pieChart and donutChart handle all-zero and negative values without fabricating slices", () => {
    const allZero = renderToStaticMarkup(
      <StudioChart
        kind="pieChart"
        label="Zero share"
        points={[
          { label: "A", value: 0 },
          { label: "B", value: 0 },
        ]}
      />,
    );
    expect(allZero).toContain("All values are 0");
    expect(allZero).not.toContain("<path");

    const allNegative = renderToStaticMarkup(
      <StudioChart
        kind="donutChart"
        label="Loss"
        points={[
          { label: "A", value: -10 },
          { label: "B", value: -20 },
        ]}
      />,
    );
    expect(allNegative).toContain("Requires positive values");
    expect(allNegative).toContain("-10");
    expect(allNegative).toContain("-20");

    const mixed = renderToStaticMarkup(
      <StudioChart
        kind="pieChart"
        label="Mixed"
        points={[
          { label: "Gain", value: 50 },
          { label: "Refund", value: -15 },
        ]}
      />,
    );
    expect(mixed).toContain("1 non-positive value not shown in slices");
    expect(mixed).toContain("100%");
    expect(mixed).toContain("Refund");
    expect(mixed).toContain("-15");
  });
});

describe("StudioChart single point, empty, invalid, and large datasets", () => {
  test("single point renders cleanly across all chart kinds", () => {
    const single = [{ label: "Today", value: 42 }];
    for (const kind of ["barChart", "lineChart", "areaChart", "pieChart", "donutChart"] as const) {
      const html = renderToStaticMarkup(<StudioChart kind={kind} label="Single" points={single} />);
      expect(html).toContain("Today");
      expect(html).toContain("42");
      expect(html).not.toContain("NaN");
      if (kind === "pieChart" || kind === "donutChart") {
        expect(html).toContain("<circle");
        expect(html).toContain("100%");
      }
    }
  });

  test("empty dataset renders calm empty state with no invented values", () => {
    const html = renderToStaticMarkup(<StudioChart kind="barChart" label="Empty" points={[]} />);
    expect(html).toContain('data-state="empty"');
    expect(html).toContain("No data to display");
    expect(html).not.toContain("<svg");
  });

  test("invalid values are filtered out rather than coerced to zero", () => {
    const allBad = renderToStaticMarkup(
      <StudioChart
        kind="lineChart"
        label="Broken"
        points={[
          { label: "A", value: Number.NaN },
          { label: "B", value: Number.POSITIVE_INFINITY },
        ]}
      />,
    );
    expect(allBad).toContain('data-state="invalid"');
    expect(allBad).toContain("No valid numeric values");
    expect(allBad).toContain("2 values were non-numeric or missing");

    const partialBad = renderToStaticMarkup(
      <StudioChart
        kind="barChart"
        label="Partial"
        points={[
          { label: "Valid", value: 25 },
          { label: "Bad1", value: Number.NaN },
          { label: "Bad2", value: Number.NEGATIVE_INFINITY },
        ]}
      />,
    );
    expect(partialBad).toContain('data-points="1"');
    expect(partialBad).toContain("Valid: 25");
    expect(partialBad).toContain("2 invalid values omitted");
    expect(partialBad).not.toContain("Bad1");
  });

  test("handles 100-row datasets cleanly with thinned axis labels and full accessible table", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => ({
      label: `Day ${i + 1}`,
      value: Math.round(50 + Math.sin(i / 8) * 30 + i * 0.5),
    }));

    const lineHtml = renderToStaticMarkup(
      <StudioChart kind="lineChart" label="100-day trend" points={hundred} tone="accent" />,
    );
    expect(lineHtml).toContain('data-points="100"');
    expect(lineHtml).toContain("Day 1");
    expect(lineHtml).toContain("Day 100");
    expect(lineHtml).not.toContain("NaN");
    // 100 points in the sr-only table.
    expect(lineHtml.match(/<tr><td>Day /g)).toHaveLength(100);
    // Dense line chart hides static dots by default to keep trend crisp.
    expect(lineHtml).not.toContain("<circle");

    const barHtml = renderToStaticMarkup(
      <StudioChart kind="barChart" label="100-day bars" points={hundred} tone="neutral" />,
    );
    expect(barHtml.match(/data-chart-point="/g)).toHaveLength(100);
    expect(barHtml).not.toContain("NaN");
  });

  test("groups large radial datasets into exact Other remainder while keeping all rows in sr-only table", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      label: `Region ${i + 1}`,
      value: (20 - i) * 10,
    }));
    const html = renderToStaticMarkup(<StudioChart kind="donutChart" label="Regions" points={twenty} />);
    expect(html).toContain("Other (13)");
    expect(html).toContain("2,100");
    expect(html.match(/<tr><td>Region /g)).toHaveLength(20);
    expect(html).not.toContain("NaN");
  });
});

describe("number formatting helpers", () => {
  test("formats compact and full numbers cleanly", () => {
    expect(formatCompactNumber(0)).toBe("0");
    expect(formatCompactNumber(-0)).toBe("0");
    expect(formatCompactNumber(1500)).toBe("1.5k");
    expect(formatCompactNumber(2_400_000)).toBe("2.4M");
    expect(formatFullNumber(12345.5)).toBe("12,345.5");
    expect(formatFullNumber(-0)).toBe("0");
  });
});
