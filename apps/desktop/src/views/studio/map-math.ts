import {
  studioMapPins,
  type StudioMapPin,
  type StudioMapWidget,
  type StudioPinIcon,
  type StudioRow,
} from "@helm/protocol";

export type ResolvedStudioMapPin = StudioMapPin & { row?: StudioRow };
export type StudioTravelMode = NonNullable<StudioMapWidget["travelMode"]>;

export interface MapViewport {
  lat: number;
  lng: number;
  zoom: number;
}

export interface ProjectedPoint {
  x: number;
  y: number;
}

export interface OsmTileSpec {
  key: string;
  tileId: string;
  z: number;
  x: number;
  y: number;
  left: number;
  top: number;
  size: number;
  url: string;
}

export interface DirectionsLink {
  url: string;
  travelMode: StudioTravelMode;
  waypointCount: number;
  omittedWaypoints: number;
  transitOmittedWaypoints: boolean;
}

export const TILE_SIZE = 256;
export const MAX_MERCATOR_LAT = 85.05112877980659;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 18;
export const DEFAULT_ZOOM = 2;
export const SINGLE_PIN_ZOOM = 12;
export const MAX_GOOGLE_WAYPOINTS = 9;
export const OSM_ATTRIBUTION_URL = "https://www.openstreetmap.org/copyright";

const HEX_COLOR_RE = /^#[\da-f]{6}$/i;

/** High-contrast categorical palette that reads cleanly on both dark and light themes. */
const CATEGORY_PALETTE = [
  "#38bdf8",
  "#34d399",
  "#fbbf24",
  "#fb7185",
  "#a78bfa",
  "#f97316",
  "#2dd4bf",
  "#60a5fa",
] as const;

export const DEFAULT_PIN_COLOR = "#38bdf8";

export function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value);
}

export function isValidLat(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isValidLng(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -180 && value <= 180;
}

export function clampLat(lat: number): number {
  if (!Number.isFinite(lat)) return 0;
  return Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
}

export function normalizeLng(lng: number): number {
  if (!Number.isFinite(lng)) return 0;
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  return Object.is(wrapped, -0) ? 0 : wrapped;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return DEFAULT_ZOOM;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

/** Shortest signed longitudinal delta in [-180, 180) from `fromLng` to `toLng`. */
export function shortestLngDelta(fromLng: number, toLng: number): number {
  const delta = (((toLng - fromLng) % 360) + 540) % 360 - 180;
  return Object.is(delta, -0) ? 0 : delta;
}

export function worldSize(zoom: number): number {
  return TILE_SIZE * Math.pow(2, zoom);
}

export function lngToWorldX(lng: number, zoom: number): number {
  return ((normalizeLng(lng) + 180) / 360) * worldSize(zoom);
}

export function latToWorldY(lat: number, zoom: number): number {
  const clamped = clampLat(lat);
  const rad = (clamped * Math.PI) / 180;
  const merc = Math.log(Math.tan(Math.PI / 4 + rad / 2));
  return (0.5 - merc / (2 * Math.PI)) * worldSize(zoom);
}

export function worldXToLng(x: number, zoom: number): number {
  return normalizeLng((x / worldSize(zoom)) * 360 - 180);
}

export function worldYToLat(y: number, zoom: number): number {
  const ws = worldSize(zoom);
  const clampedY = Math.max(0, Math.min(ws, y));
  const n = Math.PI - (2 * Math.PI * clampedY) / ws;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

/** Project a geographic coordinate to viewport pixel coordinates using shortest path across the antimeridian. */
export function projectToViewport(
  lat: number,
  lng: number,
  viewport: MapViewport,
  width: number,
  height: number,
): ProjectedPoint {
  const ws = worldSize(viewport.zoom);
  const deltaLng = shortestLngDelta(viewport.lng, lng);
  const dx = (deltaLng / 360) * ws;
  const dy = latToWorldY(lat, viewport.zoom) - latToWorldY(viewport.lat, viewport.zoom);
  return {
    x: width / 2 + dx,
    y: height / 2 + dy,
  };
}

/** Pan a viewport by pixel delta `(dx, dy)` (positive dx drags map right, moving center west). */
export function panViewport(viewport: MapViewport, dx: number, dy: number): MapViewport {
  const centerX = lngToWorldX(viewport.lng, viewport.zoom) - dx;
  const centerY = latToWorldY(viewport.lat, viewport.zoom) - dy;
  return {
    lat: clampLat(worldYToLat(centerY, viewport.zoom)),
    lng: worldXToLng(centerX, viewport.zoom),
    zoom: viewport.zoom,
  };
}

/** Zoom a viewport around an optional anchor pixel `(anchorX, anchorY)` in the viewport. */
export function zoomViewport(
  viewport: MapViewport,
  nextZoom: number,
  width: number,
  height: number,
  anchor?: ProjectedPoint,
): MapViewport {
  const clampedZoom = clampZoom(nextZoom);
  if (!anchor || width <= 0 || height <= 0) {
    return { ...viewport, zoom: clampedZoom };
  }
  const worldAnchorX = lngToWorldX(viewport.lng, viewport.zoom) + (anchor.x - width / 2);
  const worldAnchorY = latToWorldY(viewport.lat, viewport.zoom) + (anchor.y - height / 2);
  const anchorLat = worldYToLat(worldAnchorY, viewport.zoom);
  const anchorLng = worldXToLng(worldAnchorX, viewport.zoom);

  const nextWorldAnchorX = lngToWorldX(anchorLng, clampedZoom);
  const nextWorldAnchorY = latToWorldY(anchorLat, clampedZoom);
  const nextCenterX = nextWorldAnchorX - (anchor.x - width / 2);
  const nextCenterY = nextWorldAnchorY - (anchor.y - height / 2);
  return {
    lat: clampLat(worldYToLat(nextCenterY, clampedZoom)),
    lng: worldXToLng(nextCenterX, clampedZoom),
    zoom: clampedZoom,
  };
}

/**
 * Antimeridian-aware viewport fitting.
 * Finds the smallest longitudinal arc covering all pins so pins on both sides of +/-180°
 * stay tightly framed rather than zooming out to the whole world.
 */
export function fitViewport(
  pins: readonly Pick<StudioMapPin, "lat" | "lng">[],
  width: number,
  height: number,
  options?: {
    padding?: number;
    fallbackCenter?: { lat: number; lng: number };
    fallbackZoom?: number;
  },
): MapViewport {
  const padding = options?.padding ?? 48;
  const fallbackCenter = options?.fallbackCenter;
  const fallbackZoom = options?.fallbackZoom;

  if (pins.length === 0) {
    return {
      lat: clampLat(fallbackCenter?.lat ?? 20),
      lng: normalizeLng(fallbackCenter?.lng ?? 0),
      zoom: clampZoom(fallbackZoom ?? (fallbackCenter ? 10 : DEFAULT_ZOOM)),
    };
  }

  if (pins.length === 1) {
    const only = pins[0]!;
    return {
      lat: clampLat(only.lat),
      lng: normalizeLng(only.lng),
      zoom: clampZoom(fallbackZoom ?? SINGLE_PIN_ZOOM),
    };
  }

  // Convert longitudes to [0, 360) and find the largest empty gap.
  const uLngs = pins.map((p) => ((normalizeLng(p.lng) % 360) + 360) % 360).sort((a, b) => a - b);
  let maxGap = -1;
  let spanStart = uLngs[0]!;

  for (let i = 0; i < uLngs.length; i++) {
    const current = uLngs[i]!;
    const next = i === uLngs.length - 1 ? uLngs[0]! + 360 : uLngs[i + 1]!;
    const gap = next - current;
    if (gap > maxGap) {
      maxGap = gap;
      spanStart = i === uLngs.length - 1 ? uLngs[0]! : uLngs[i + 1]!;
    }
  }

  const lngSpan = Math.max(0, 360 - maxGap);
  const centerLng = normalizeLng(spanStart + lngSpan / 2);

  let yMin = Infinity;
  let yMax = -Infinity;
  for (const pin of pins) {
    const y = latToWorldY(pin.lat, 0);
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
  }
  const centerLat = clampLat(worldYToLat((yMin + yMax) / 2, 0));

  const innerW = Math.max(48, width - padding * 2);
  const innerH = Math.max(48, height - padding * 2);
  const xSpan0 = (lngSpan / 360) * TILE_SIZE;
  const ySpan0 = yMax - yMin;

  if (xSpan0 < 1e-6 && ySpan0 < 1e-6) {
    return {
      lat: centerLat,
      lng: centerLng,
      zoom: clampZoom(fallbackZoom ?? SINGLE_PIN_ZOOM),
    };
  }

  const zoomX = xSpan0 > 1e-6 ? Math.log2(innerW / xSpan0) : MAX_ZOOM;
  const zoomY = ySpan0 > 1e-6 ? Math.log2(innerH / ySpan0) : MAX_ZOOM;
  const fittedZoom = Math.min(zoomX, zoomY, 16);

  return {
    lat: centerLat,
    lng: centerLng,
    zoom: clampZoom(fittedZoom),
  };
}

/**
 * Compute strictly visible OpenStreetMap raster tiles for the current viewport.
 * Never blanket-fetches outside the viewport; wraps X across the antimeridian and omits invalid Y.
 */
export function visibleOsmTiles(viewport: MapViewport, width: number, height: number): OsmTileSpec[] {
  if (width <= 0 || height <= 0) return [];
  const tileZoom = Math.max(0, Math.min(19, Math.round(viewport.zoom)));
  return tilesAtZoom(viewport, width, height, tileZoom);
}

function tilesAtZoom(viewport: MapViewport, width: number, height: number, tileZoom: number): OsmTileSpec[] {
  const scale = Math.pow(2, viewport.zoom - tileZoom);
  const scaledSize = TILE_SIZE * scale;
  const n = Math.pow(2, tileZoom);

  const centerX = lngToWorldX(viewport.lng, tileZoom);
  const centerY = latToWorldY(viewport.lat, tileZoom);

  const minPx = centerX - width / 2 / scale;
  const maxPx = centerX + width / 2 / scale;
  const minPy = centerY - height / 2 / scale;
  const maxPy = centerY + height / 2 / scale;

  // A wrapped tile can cover both edges. Keep both placements, sharing the URL.
  const minTx = Math.floor(minPx / TILE_SIZE);
  const maxTx = Math.ceil(maxPx / TILE_SIZE) - 1;
  const minTy = Math.max(0, Math.floor(minPy / TILE_SIZE));
  const maxTy = Math.min(n - 1, Math.ceil(maxPy / TILE_SIZE) - 1);

  const maxTiles = 42;
  // Use a coarser raster on very wide stages rather than leaving partial rows.
  if (tileZoom > 0 && (maxTx - minTx + 1) * (maxTy - minTy + 1) > maxTiles) {
    return tilesAtZoom(viewport, width, height, tileZoom - 1);
  }
  const tiles: OsmTileSpec[] = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      if (tiles.length >= maxTiles) return tiles;
      const wrappedX = ((tx % n) + n) % n;
      const left = width / 2 + (tx * TILE_SIZE - centerX) * scale;
      const top = height / 2 + (ty * TILE_SIZE - centerY) * scale;
      tiles.push({
        key: `${tileZoom}/${tx}/${ty}`,
        tileId: `${tileZoom}/${wrappedX}/${ty}`,
        z: tileZoom,
        x: wrappedX,
        y: ty,
        left,
        top,
        size: scaledSize,
        url: `https://tile.openstreetmap.org/${tileZoom}/${wrappedX}/${ty}.png`,
      });
    }
  }
  return tiles;
}

/** Build SVG path segments for an ordered route, breaking cleanly across antimeridian wraps. */
export function buildRouteSegments(
  pins: readonly Pick<StudioMapPin, "lat" | "lng">[],
  viewport: MapViewport,
  width: number,
  height: number,
): Array<{ x1: number; y1: number; x2: number; y2: number }> {
  if (pins.length < 2) return [];
  const ws = worldSize(viewport.zoom);
  const segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (let i = 0; i < pins.length - 1; i++) {
    const a = pins[i]!;
    const b = pins[i + 1]!;
    const pA = projectToViewport(a.lat, a.lng, viewport, width, height);
    const pB = projectToViewport(b.lat, b.lng, viewport, width, height);
    const deltaLng = shortestLngDelta(a.lng, b.lng);
    const shortX2 = pA.x + (deltaLng / 360) * ws;
    segments.push({ x1: pA.x, y1: pA.y, x2: shortX2, y2: pB.y });
    // If the shortest path crossed the viewport wrap seam, also draw the counterpart entering from the opposite side.
    if (Math.abs(shortX2 - pB.x) > 1) {
      const shortX1 = pB.x - (deltaLng / 360) * ws;
      segments.push({ x1: shortX1, y1: pA.y, x2: pB.x, y2: pB.y });
    }
  }
  return segments;
}

export function formatCoordNumber(value: number): string {
  const fixed = Number(value.toFixed(6));
  return String(Object.is(fixed, -0) ? 0 : fixed);
}

export function formatCoordinates(lat: number, lng: number): string {
  const fLat = Number(lat.toFixed(4));
  const fLng = Number(lng.toFixed(4));
  const sLat = (Object.is(fLat, -0) ? 0 : fLat).toFixed(4);
  const sLng = (Object.is(fLng, -0) ? 0 : fLng).toFixed(4);
  return `${sLat}, ${sLng}`;
}

/**
 * Build a Google Maps Directions URL (Maps URLs API v1, no key required).
 * Privacy: encodes ONLY numeric coordinates and travel mode — never pin labels, categories, or raw row fields.
 */
export function buildGoogleMapsDirectionsUrl(
  pins: readonly Pick<StudioMapPin, "lat" | "lng">[],
  travelMode?: StudioTravelMode,
): DirectionsLink | undefined {
  const valid = pins.filter((p) => isValidLat(p.lat) && isValidLng(p.lng));
  if (valid.length === 0) return undefined;

  const mode: StudioTravelMode = travelMode ?? "driving";
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");

  const coord = (p: Pick<StudioMapPin, "lat" | "lng">) =>
    `${formatCoordNumber(p.lat)},${formatCoordNumber(p.lng)}`;

  let waypointCount = 0;
  let omittedWaypoints = 0;
  let transitOmittedWaypoints = false;

  if (valid.length === 1) {
    url.searchParams.set("destination", coord(valid[0]!));
  } else if (valid.length === 2) {
    url.searchParams.set("origin", coord(valid[0]!));
    url.searchParams.set("destination", coord(valid[1]!));
  } else {
    const first = valid[0]!;
    const last = valid[valid.length - 1]!;
    const middle = valid.slice(1, -1);
    url.searchParams.set("origin", coord(first));
    url.searchParams.set("destination", coord(last));

    if (mode === "transit") {
      // Google Maps URLs API does not support intermediate waypoints for transit mode.
      transitOmittedWaypoints = true;
      omittedWaypoints = middle.length;
    } else {
      const kept = middle.slice(0, MAX_GOOGLE_WAYPOINTS);
      waypointCount = kept.length;
      omittedWaypoints = Math.max(0, middle.length - MAX_GOOGLE_WAYPOINTS);
      if (kept.length > 0) {
        url.searchParams.set("waypoints", kept.map(coord).join("|"));
      }
    }
  }

  url.searchParams.set("travelmode", mode);
  return {
    url: url.href,
    travelMode: mode,
    waypointCount,
    omittedWaypoints,
    transitOmittedWaypoints,
  };
}

/** Compute a human-readable Mercator scale bar at the current viewport center latitude and zoom. */
export function computeScaleBar(lat: number, zoom: number): { label: string; widthPx: number } {
  const metersPerPixel = (156543.03392 * Math.cos((clampLat(lat) * Math.PI) / 180)) / Math.pow(2, zoom);
  const targetMeters = Math.max(1, metersPerPixel * 88);
  const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000, 2000000, 5000000];
  let chosen = steps[steps.length - 1]!;
  for (const step of steps) {
    if (step >= targetMeters * 0.55) {
      chosen = step;
      break;
    }
  }
  const widthPx = Math.max(28, Math.min(130, Math.round(chosen / Math.max(metersPerPixel, 1e-6))));
  const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
  return { label, widthPx };
}

/** Deterministic fallback color for a category when no explicit style color is configured. */
export function resolvePinColor(pin: Pick<StudioMapPin, "color" | "category">): string {
  if (isValidHexColor(pin.color)) return pin.color;
  if (!pin.category) return DEFAULT_PIN_COLOR;
  let hash = 0;
  for (let i = 0; i < pin.category.length; i++) {
    hash = (hash * 31 + pin.category.charCodeAt(i)) >>> 0;
  }
  return CATEGORY_PALETTE[hash % CATEGORY_PALETTE.length]!;
}

export function resolvePinIcon(pin: Pick<StudioMapPin, "icon">): StudioPinIcon {
  return pin.icon ?? "pin";
}

/** Contrast ink color (#0b0c10 or #ffffff) for badges filled with a 6-digit hex color. */
export function contrastInk(hex: string): string {
  if (!isValidHexColor(hex)) return "#0b0c10";
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? "#0b0c10" : "#ffffff";
}

// ---------------------------------------------------------------------------
// Protocol pin resolution (uses @helm/protocol's studioMapPins directly)
// ---------------------------------------------------------------------------

/**
 * Resolve valid pins for a `StudioMapWidget` from manual pins + bound query rows
 * via `@helm/protocol`'s `studioMapPins`, guarding against any invalid coordinates.
 */
export function resolveStudioMapPins(
  component: StudioMapWidget,
  rows: readonly StudioRow[],
): ResolvedStudioMapPin[] {
  return studioMapPins(component, rows).filter((pin) => isValidLat(pin.lat) && isValidLng(pin.lng));
}

/** Match the selected record itself across filtering or reordering, never its old position. */
export function selectedPinIndex(
  pins: readonly ResolvedStudioMapPin[],
  selected: ResolvedStudioMapPin | null,
): number {
  if (!selected) return -1;
  if (selected.row) return pins.findIndex((pin) => pin.row === selected.row);
  // A category style can cause the protocol to copy a manual pin on every refresh.
  const index = pins.indexOf(selected);
  if (index !== -1) return index;
  return pins.findIndex((pin) => !pin.row && pin.lat === selected.lat && pin.lng === selected.lng &&
    pin.label === selected.label && pin.category === selected.category);
}

// ---------------------------------------------------------------------------
// Offline vector basemap geometry (simplified world continents + graticule)
// ---------------------------------------------------------------------------

export function graticuleStep(zoom: number): number {
  if (zoom < 2) return 45;
  if (zoom < 3.5) return 30;
  if (zoom < 5) return 15;
  if (zoom < 7) return 5;
  if (zoom < 9.5) return 1;
  if (zoom < 12) return 0.25;
  if (zoom < 14.5) return 0.05;
  return 0.01;
}

export function formatDegreeLabel(value: number, axis: "lat" | "lng"): string {
  const rounded = Number(value.toFixed(2));
  if (rounded === 0) return "0°";
  const abs = Math.abs(rounded);
  const suffix = axis === "lat" ? (rounded > 0 ? "N" : "S") : rounded > 0 ? "E" : "W";
  return `${abs}°${suffix}`;
}

/**
 * Coarse world landmass outlines `[lng, lat][]` for the offline cartographic basemap.
 * Purely static geometry bundled inline — zero network requests.
 */
export const OFFLINE_LANDMASSES: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  // North America
  [[-168, 66], [-156, 71], [-136, 69], [-120, 70], [-95, 68], [-82, 62], [-64, 60], [-55, 52], [-66, 44], [-75, 36], [-81, 25], [-90, 29], [-97, 26], [-96, 19], [-87, 21], [-83, 10], [-78, 8], [-85, 11], [-93, 15], [-105, 20], [-110, 24], [-117, 32], [-124, 41], [-125, 49], [-136, 58], [-152, 60], [-164, 55]],
  // Greenland
  [[-52, 60], [-42, 60], [-22, 70], [-18, 81], [-45, 83], [-68, 77], [-55, 68]],
  // South America
  [[-78, 9], [-72, 12], [-61, 10], [-50, 1], [-35, -6], [-39, -18], [-48, -26], [-58, -38], [-66, -54], [-74, -52], [-73, -38], [-71, -18], [-81, -5], [-79, 2]],
  // Europe
  [[-9, 37], [-9, 43], [-2, 43], [-4, 48], [2, 51], [8, 54], [10, 58], [5, 61], [15, 68], [28, 71], [40, 67], [42, 55], [38, 46], [28, 41], [22, 37], [16, 41], [12, 44], [5, 43], [0, 39], [-5, 36]],
  // UK & Ireland
  [[-6, 50], [-2, 51], [1, 53], [-3, 58], [-6, 57], [-10, 52]],
  // Africa
  [[-17, 15], [-13, 28], [-6, 36], [10, 37], [25, 32], [33, 31], [43, 12], [51, 11], [41, -2], [40, -15], [33, -26], [28, -33], [18, -35], [14, -22], [12, -6], [9, 4], [-8, 5], [-16, 11]],
  // Madagascar
  [[44, -25], [47, -25], [50, -13], [47, -15]],
  // Asia
  [[28, 41], [40, 42], [42, 55], [40, 67], [68, 73], [105, 77], [140, 73], [170, 66], [162, 55], [142, 53], [135, 44], [128, 35], [122, 31], [114, 22], [108, 16], [104, 2], [100, 8], [96, 16], [88, 22], [80, 9], [72, 20], [66, 25], [56, 26], [49, 29], [44, 13], [36, 28], [35, 36]],
  // Japan
  [[130, 32], [136, 34], [141, 38], [145, 44], [141, 45], [137, 37], [131, 34]],
  // Indonesia / SE Asia islands
  [[96, 5], [105, -6], [115, -8], [118, 2], [110, 1], [102, 1]],
  // Australia
  [[114, -22], [122, -17], [131, -12], [136, -12], [142, -11], [146, -18], [153, -28], [150, -37], [140, -38], [131, -32], [115, -34], [113, -26]],
  // New Zealand
  [[167, -46], [173, -41], [178, -37], [174, -35], [170, -43]],
];
