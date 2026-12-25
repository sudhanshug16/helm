import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { STUDIO_LIMITS, studioMapPins, type PageId, type QueryId, type StudioMapWidget, type StudioRow } from "@helm/protocol";
import { StudioMap } from "../views/studio/StudioMap";
import {
  buildGoogleMapsDirectionsUrl,
  buildRouteSegments,
  computeScaleBar,
  fitViewport,
  latToWorldY,
  lngToWorldX,
  MAX_GOOGLE_WAYPOINTS,
  panViewport,
  projectToViewport,
  selectedPinIndex,
  shortestLngDelta,
  visibleOsmTiles,
  worldXToLng,
  worldYToLat,
  zoomViewport,
} from "../views/studio/map-math";

const baseWidget = (overrides: Partial<StudioMapWidget> = {}): StudioMapWidget => ({
  type: "widget",
  kind: "map",
  label: "Delivery stops",
  ...overrides,
});

describe("StudioMap math & Mercator projection", () => {
  test("Web Mercator projection round-trips coordinates and handles zero coordinates and poles", () => {
    const zoom = 6;
    const x0 = lngToWorldX(0, zoom);
    const y0 = latToWorldY(0, zoom);
    expect(worldXToLng(x0, zoom)).toBeCloseTo(0, 6);
    expect(worldYToLat(y0, zoom)).toBeCloseTo(0, 6);

    const sf = { lat: 37.7749, lng: -122.4194 };
    const sfX = lngToWorldX(sf.lng, zoom);
    const sfY = latToWorldY(sf.lat, zoom);
    expect(worldXToLng(sfX, zoom)).toBeCloseTo(sf.lng, 5);
    expect(worldYToLat(sfY, zoom)).toBeCloseTo(sf.lat, 5);

    // Northern hemisphere has smaller Y than southern hemisphere.
    expect(latToWorldY(37.7749, zoom)).toBeLessThan(latToWorldY(-33.8688, zoom));
    // Poles clamp cleanly without NaN/Infinity.
    expect(Number.isFinite(latToWorldY(90, zoom))).toBe(true);
    expect(Number.isFinite(latToWorldY(-90, zoom))).toBe(true);
  });

  test("panViewport and zoomViewport preserve anchor coordinate under cursor", () => {
    const start = { lat: 37.7749, lng: -122.4194, zoom: 10 };
    const panned = panViewport(start, 64, -32);
    // Dragging right (+dx) moves viewport center west (smaller lng).
    expect(panned.lng).toBeLessThan(start.lng);
    // Dragging up (-dy) moves viewport center south (smaller lat).
    expect(panned.lat).toBeLessThan(start.lat);

    const anchor = { x: 480, y: 120 };
    const zoomed = zoomViewport(start, 12, 640, 360, anchor);
    expect(zoomed.zoom).toBe(12);
    // Re-projecting the geographic point that was at `anchor` should stay at `anchor`.
    const beforeWorldX = lngToWorldX(start.lng, start.zoom) + (anchor.x - 320);
    const beforeWorldY = latToWorldY(start.lat, start.zoom) + (anchor.y - 180);
    const anchorGeo = { lat: worldYToLat(beforeWorldY, start.zoom), lng: worldXToLng(beforeWorldX, start.zoom) };
    const afterPixel = projectToViewport(anchorGeo.lat, anchorGeo.lng, zoomed, 640, 360);
    expect(afterPixel.x).toBeCloseTo(anchor.x, 1);
    expect(afterPixel.y).toBeCloseTo(anchor.y, 1);
  });

  test("antimeridian pins fit tightly near ±180° and draw short route segments", () => {
    const fiji = { lat: -17.7, lng: 179.5 };
    const samoa = { lat: -17.5, lng: -179.5 };
    expect(shortestLngDelta(179.5, -179.5)).toBeCloseTo(1, 6);

    const fitted = fitViewport([fiji, samoa], 640, 360);
    expect(Math.abs(fitted.lng)).toBeGreaterThan(178);
    expect(fitted.zoom).toBeGreaterThanOrEqual(6);

    const pFiji = projectToViewport(fiji.lat, fiji.lng, fitted, 640, 360);
    const pSamoa = projectToViewport(samoa.lat, samoa.lng, fitted, 640, 360);
    // Fitted tightly to the padded inner width (640 - 2 * 48 = 544px).
    expect(pFiji.x).toBeGreaterThanOrEqual(47);
    expect(pSamoa.x).toBeLessThanOrEqual(593);
    expect(Math.abs(pSamoa.x - pFiji.x)).toBeCloseTo(544, 0);
    // Samoa (-179.5) is east of Fiji (+179.5), so it projects to the right.
    expect(pSamoa.x).toBeGreaterThan(pFiji.x);

    const segments = buildRouteSegments([fiji, samoa], fitted, 640, 360);
    expect(segments.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(segments[0]!.x2 - segments[0]!.x1)).toBeCloseTo(544, 0);
  });

  test("east-west stops fit inside both the fallback and a measured narrow stage", () => {
    const pins = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }];
    for (const width of [640, 400]) {
      const viewport = fitViewport(pins, width, 360);
      const [left, right] = pins.map(({ lat, lng }) => projectToViewport(lat, lng, viewport, width, 360).x);
      expect(left).toBeCloseTo(48);
      expect(right).toBeCloseTo(width - 48);
    }
  });

  test("only requests intersecting tiles when edges line up with tile boundaries", () => {
    const tiles = visibleOsmTiles({ lat: 0, lng: 0, zoom: 4 }, 512, 512);
    expect(tiles).toHaveLength(4);
    expect(tiles.every((tile) => tile.left < 512 && tile.top < 512)).toBe(true);
  });

  test("a wrapped tile can cover both edges without reusing its placement key", () => {
    const tiles = visibleOsmTiles({ lat: 0, lng: -80, zoom: 1 }, 400, 360);
    const row = tiles.filter((tile) => tile.y === 0);
    expect(row.map((tile) => tile.x)).toEqual([1, 0, 1]);
    expect(row[0]!.left).toBeLessThan(0);
    expect(row[2]!.left + row[2]!.size).toBeGreaterThan(400);
    expect(row[0]!.url).toBe(row[2]!.url);
    expect(row[0]!.key).not.toBe(row[2]!.key);
  });

  test("large fractional-zoom stages get complete tile coverage within the request budget", () => {
    const tiles = visibleOsmTiles({ lat: 0, lng: 0, zoom: 5.5 }, 1800, 800);
    expect(tiles.length).toBeLessThanOrEqual(42);
    for (const x of [0, 1799]) {
      for (const y of [0, 799]) {
        expect(tiles.some((tile) => tile.left <= x && tile.left + tile.size > x &&
          tile.top <= y && tile.top + tile.size > y)).toBe(true);
      }
    }
  });

  test("visibleOsmTiles wraps X across antimeridian and stays bounded to the viewport", () => {
    const tiles = visibleOsmTiles({ lat: 0, lng: 179.8, zoom: 4 }, 640, 360);
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.length).toBeLessThanOrEqual(42);
    const xs = new Set(tiles.map((t) => t.x));
    // At zoom 4 (16 tiles wide), ±180° wraps between x=15 and x=0.
    expect(xs.has(15)).toBe(true);
    expect(xs.has(0)).toBe(true);
    for (const tile of tiles) {
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.x).toBeLessThan(16);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeLessThan(16);
      expect(tile.url).toBe(`https://tile.openstreetmap.org/4/${tile.x}/${tile.y}.png`);
    }
  });

  test("computeScaleBar returns human-readable distance and positive pixel width", () => {
    const cityScale = computeScaleBar(37.7749, 13);
    expect(cityScale.widthPx).toBeGreaterThanOrEqual(28);
    expect(cityScale.label).toMatch(/\d+ (m|km)$/);
  });
});

describe("StudioMap pin resolution & Google Maps directions", () => {
  test("resolves manual + row pins, preserves (0, 0), applies category styles, and skips invalid coordinates", () => {
    const widget = baseWidget({
      latField: "coords.lat",
      lngField: "coords.lng",
      labelField: "name",
      categoryField: "kind",
      pins: [
        { lat: 0, lng: 0, label: "Null Island", category: "depot" },
      ],
      styles: [
        { category: "depot", color: "#34d399", icon: "home" },
        { category: "stop", color: "#fbbf24", icon: "truck" },
      ],
    });

    const rows: StudioRow[] = [
      { id: "r1", name: "Warehouse A", kind: "stop", coords: { lat: 37.7749, lng: -122.4194 } },
      { id: "r2", name: "Origin Buoy", kind: "depot", coords: { lat: 0, lng: 0 } },
      { id: "r3", name: "Missing Coords", kind: "stop", coords: { lat: "", lng: "" } },
      { id: "r4", name: "Out Of Range", kind: "stop", coords: { lat: 95, lng: 10 } },
      { id: "r5", name: "NaN Coords", kind: "stop", coords: { lat: Number.NaN, lng: 10 } },
    ];

    const pins = studioMapPins(widget, rows);
    expect(pins).toHaveLength(3);
    expect(pins[0]).toMatchObject({ lat: 0, lng: 0, label: "Null Island", category: "depot", color: "#34d399", icon: "home" });
    expect(pins[0]?.row).toBeUndefined();
    expect(pins[1]).toMatchObject({ lat: 37.7749, lng: -122.4194, label: "Warehouse A", category: "stop", color: "#fbbf24", icon: "truck" });
    expect(pins[1]?.row).toEqual(rows[0]);
    expect(pins[2]).toMatchObject({ lat: 0, lng: 0, label: "Origin Buoy", category: "depot", color: "#34d399", icon: "home" });
  });

  test("filtering or reordering pins never transfers a selection to a different record", () => {
    const widget = baseWidget({
      latField: "lat", lngField: "lng", categoryField: "category",
      pins: [{ lat: 0, lng: 0, label: "Depot", category: "home" }],
      styles: [{ category: "home", color: "#abcdef" }],
    });
    const first = { id: "a", lat: 1, lng: 1, category: "a" };
    const second = { id: "b", lat: 1, lng: 1, category: "b" };
    const pins = studioMapPins(widget, [first, second]);
    const reordered = studioMapPins(widget, [second, first]);
    expect(selectedPinIndex(reordered, pins[0]!)).toBe(0);
    expect(selectedPinIndex(reordered, pins[1]!)).toBe(2);
    expect(selectedPinIndex(pins.filter((pin) => pin.category === "b"), pins[1]!)).toBe(-1);
    expect(selectedPinIndex(reordered, null)).toBe(-1);
  });

  test("builds Google Maps directions URLs with travelMode, waypoint limits, transit rule, and zero data leakage", () => {
    const single = buildGoogleMapsDirectionsUrl([{ lat: 0, lng: 0 }], "walking");
    expect(single?.url).toBe("https://www.google.com/maps/dir/?api=1&destination=0%2C0&travelmode=walking");

    const stops = Array.from({ length: 13 }, (_, i) => ({
      lat: 37.7 + i * 0.01,
      lng: -122.4 - i * 0.01,
      label: `Secret Customer ${i} ssn-123-45-6789`,
      category: "vip-private",
      row: { email: `secret${i}@example.com`, notes: "confidential" },
    }));

    const driving = buildGoogleMapsDirectionsUrl(stops, "driving");
    expect(driving).toBeDefined();
    expect(new URL(driving!.url).searchParams.get("waypoints")!.split("|")).toHaveLength(MAX_GOOGLE_WAYPOINTS);
    expect(driving?.omittedWaypoints).toBe(2);
    expect(driving?.transitOmittedWaypoints).toBe(false);
    // Strict privacy check: no labels, categories, or raw row fields in URL.
    expect(driving?.url).not.toContain("Secret");
    expect(driving?.url).not.toContain("ssn");
    expect(driving?.url).not.toContain("vip-private");
    expect(driving?.url).not.toContain("example.com");
    expect(driving?.url).not.toContain("confidential");

    const transit = buildGoogleMapsDirectionsUrl(stops.slice(0, 4), "transit");
    expect(transit?.transitOmittedWaypoints).toBe(true);
    expect(transit?.omittedWaypoints).toBe(2);
    expect(transit?.url).not.toContain("waypoints=");
    expect(transit?.url).toContain("travelmode=transit");
  });
});

describe("StudioMap rendering & mode safety", () => {
  const samplePinsWidget = baseWidget({
    route: "directions",
    travelMode: "bicycling",
    link: { kind: "page", pageId: "pg_detail" as PageId },
    pins: [
      { lat: 37.7749, lng: -122.4194, label: "HQ", category: "office", color: "#38bdf8", icon: "home" },
      { lat: 0, lng: 0, label: "Equator Station", category: "field", color: "#34d399", icon: "flag" },
    ],
  });

  test("Edit and Preview modes never render tile images or enable external directions", () => {
    for (const mode of ["edit", "preview"] as const) {
      const html = renderToStaticMarkup(<StudioMap component={samplePinsWidget} rows={[]} mode={mode} />);
      expect(html).not.toContain("tile.openstreetmap.org");
      expect(html).not.toContain("<img");
      expect(html).not.toContain("OpenStreetMap contributors");
      expect(html).toContain("Offline preview");
      expect(html).toContain("data-map-offline-layer");
      expect(html).toContain("data-map-route-layer");
      // Directions button exists but is disabled outside Live.
      expect(html).toContain('aria-label="Open bicycling directions in Google Maps"');
      expect(html).toContain("disabled");
      // Pins render with distinct icons, colors, and (0, 0) coordinates.
      expect(html).toContain('data-pin-icon="home"');
      expect(html).toContain('data-pin-color="#38bdf8"');
      expect(html).toContain('data-pin-icon="flag"');
      expect(html).toContain('data-pin-color="#34d399"');
      expect(html).toContain("0.0000, 0.0000");
    }
  });

  test("Live mode renders on-demand OpenStreetMap tiles, attribution, and enabled directions button", () => {
    const html = renderToStaticMarkup(<StudioMap component={samplePinsWidget} rows={[]} mode="live" />);
    expect(html).toContain("data-map-tile-layer");
    expect(html).toContain("https://tile.openstreetmap.org/");
    expect(html).toContain("© OpenStreetMap contributors");
    expect(html).toContain('aria-label="Open bicycling directions in Google Maps"');
    // Directions button should NOT be aria-disabled in Live mode.
    expect(html).not.toContain('aria-disabled="true"');
  });

  test("unbound maps show sample markers in Edit/Preview only, and never in Live", () => {
    const unboundWidget = baseWidget();

    for (const mode of ["edit", "preview"] as const) {
      const html = renderToStaticMarkup(<StudioMap component={unboundWidget} rows={[]} mode={mode} />);
      expect(html).toContain('data-map-sample="true"');
      expect(html).toContain("data-map-illustration");
      expect(html).toContain("Illustrative sample");
      expect(html).toContain("Sample HQ");
      expect(html).toContain("data-map-pin=");
      expect(html).not.toContain("<img");
      expect(html).not.toContain("tile.openstreetmap.org");
    }

    const liveUnbound = renderToStaticMarkup(<StudioMap component={unboundWidget} rows={[]} mode="live" />);
    expect(liveUnbound).not.toContain("data-map-sample");
    expect(liveUnbound).not.toContain("data-map-illustration");
    expect(liveUnbound).not.toContain("Illustrative sample");
    expect(liveUnbound).not.toContain("Sample HQ");
    expect(liveUnbound).not.toContain("data-map-pin=");
    expect(liveUnbound).toContain("data-map-empty");
    expect(liveUnbound).toContain("No locations to display.");
  });

  test("the illustrated neighborhood stays off configured maps, even with no valid pins", () => {
    const cases: [StudioMapWidget, StudioRow[]][] = [
      [samplePinsWidget, []],
      [baseWidget({ center: { lat: 0, lng: 0 } }), []],
      [baseWidget({ query: "q_stops" as QueryId }), []],
      [baseWidget({ latField: "lat", lngField: "lng" }), [{ lat: 10, lng: 20 }]],
      [baseWidget({ latField: "lat", lngField: "lng" }), []],
      [baseWidget(), [{ id: "unmapped" }]],
    ];
    for (const mode of ["edit", "preview", "live"] as const) {
      for (const [component, rows] of cases) {
        const html = renderToStaticMarkup(<StudioMap component={component} rows={rows} mode={mode} />);
        expect(html).not.toContain("data-map-illustration");
        expect(html).not.toContain("Sample HQ");
      }
    }
  });

  test("missing coordinates and valid rows beyond the pin limit are reported separately", () => {
    const widget = baseWidget({
      query: "qry_stops" as QueryId, latField: "lat", lngField: "lng",
      pins: [{ lat: 1, lng: 2, label: "Depot" }, { lat: 2, lng: 3, label: "Office" }],
    });
    const rows = Array.from({ length: STUDIO_LIMITS.maxPins - 1 }, (_, id) => ({ id, lat: 0, lng: 0 }));
    const html = renderToStaticMarkup(<StudioMap component={widget} rows={[...rows, { lat: null, lng: 4 }]} mode="preview" />);
    expect(html).toContain("1 row has missing or invalid coordinates.");
    expect(html).toContain(`1 more row exceeds the ${STUDIO_LIMITS.maxPins}-pin limit.`);
    const valid = renderToStaticMarkup(<StudioMap component={widget} rows={rows} mode="live" />);
    expect(valid).not.toContain("invalid coordinates");
    expect(valid).toContain("1 more row exceeds");
  });

  test("Live mode with empty query results renders no mock pins", () => {
    const queryWidget = baseWidget({
      query: "q_stops" as QueryId,
      latField: "lat",
      lngField: "lng",
      labelField: "title",
    });

    const html = renderToStaticMarkup(<StudioMap component={queryWidget} rows={[]} mode="live" />);
    expect(html).not.toContain("data-map-sample");
    expect(html).toContain("data-map-empty");
    expect(html).toContain("No matching locations in the current results.");
    expect(html).not.toContain("data-map-pin=");
    expect(html).not.toContain("data-map-route-layer");
  });

  test("renders accessible map controls, category legend, and location list", () => {
    const html = renderToStaticMarkup(<StudioMap component={samplePinsWidget} rows={[]} mode="preview" />);
    expect(html).toContain('role="application"');
    expect(html).toContain('aria-label="Zoom in"');
    expect(html).toContain('aria-label="Zoom out"');
    expect(html).toContain('aria-label="Fit all pins"');
    expect(html).toContain('aria-label="Pin categories"');
    expect(html).toContain('aria-label="Delivery stops locations"');
    expect(html).toContain("HQ");
    expect(html).toContain("Equator Station");
  });
});
