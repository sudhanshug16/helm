import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from "react";
import {
  ArrowUpRight,
  Compass,
  Flag,
  Home,
  MapPin,
  Maximize2,
  Minus,
  Navigation,
  Plus,
  Route,
  Star,
  Store,
  Truck,
  User,
  WifiOff,
  X,
} from "lucide-react";
import { STUDIO_LIMITS, studioMapLocations, type StudioMapWidget, type StudioPinIcon, type StudioRow } from "@helm/protocol";
import { cx, openExternal } from "../../components/ui";
import {
  buildGoogleMapsDirectionsUrl,
  buildRouteSegments,
  computeScaleBar,
  contrastInk,
  fitViewport,
  formatCoordinates,
  formatDegreeLabel,
  graticuleStep,
  latToWorldY,
  normalizeLng,
  OFFLINE_LANDMASSES,
  OSM_ATTRIBUTION_URL,
  panViewport,
  projectToViewport,
  resolvePinColor,
  resolvePinIcon,
  selectedPinIndex,
  shortestLngDelta,
  visibleOsmTiles,
  worldSize,
  worldYToLat,
  zoomViewport,
  type MapViewport,
  type ResolvedStudioMapPin,
  type StudioTravelMode,
} from "./map-math";

export type StudioMapMode = "edit" | "preview" | "live";

export interface StudioMapProps {
  component: StudioMapWidget;
  rows: readonly StudioRow[];
  mode: StudioMapMode;
  onRow?: (row: StudioRow) => void;
}

const DEFAULT_HEIGHT = 360;
const FALLBACK_WIDTH = 640;

/** Clearly labeled sample markers shown ONLY for unbound maps in Edit/Preview. Never used in Live. */
const UNBOUND_SAMPLE_PINS: readonly ResolvedStudioMapPin[] = [
  { lat: 37.7897, lng: -122.4014, label: "Sample HQ", category: "office", color: "#38bdf8", icon: "home" },
  { lat: 37.7749, lng: -122.4194, label: "Sample Depot", category: "depot", color: "#34d399", icon: "truck" },
  { lat: 37.7609, lng: -122.435, label: "Sample Store", category: "store", color: "#fbbf24", icon: "store" },
];

/** Original illustration in local Mercator pixels, anchored at the sample depot. */
function SampleNeighborhood({ viewport, width, height }: { viewport: MapViewport; width: number; height: number }) {
  const id = useId();
  const depot = UNBOUND_SAMPLE_PINS[1]!;
  const origin = projectToViewport(depot.lat, depot.lng, viewport, width, height);
  const scale = worldSize(viewport.zoom) / worldSize(13.3);
  if (scale < 0.16) return null;
  const avenues = "M-800 249L-153 145Q-117 139 -91 106L0 0L130 -135L348 -380 M-780 31L-212 -59Q-139 -70 -84 -40L0 0Q34 16 69 5L178 -30 M-89 -400L-16 52Q-8 94 36 115L208 204";
  const shore = "M221 -600L190 -152Q185 -117 219 -93L183 -47L202 -33L163 19Q140 48 105 55L92 89Q88 112 117 126L167 150L143 216L255 600H1400V-600Z";
  return (
    <g data-map-illustration="" transform={`translate(${origin.x} ${origin.y}) scale(${scale})`} className="text-surface dark:text-fg-3">
      <defs>
        <pattern id={id} width="76" height="48" patternUnits="userSpaceOnUse" patternTransform="rotate(-9)">
          <rect width="76" height="48" fill="var(--c-active)" />
          <path d="M0 0H76V48H0Z M0 24H76 M38 0V48" fill="none" stroke="currentColor" strokeOpacity=".54" strokeWidth="3" />
          <path fill="var(--c-line)" fillOpacity=".75" d="M5 5h16v6H11v8H5z M24 6h8v13h-8z M44 5h26v6H44z M47 14h18v5H47z M7 29h24v14H7z M43 28h8v15h-8z M55 29h15v6H55z" />
        </pattern>
        <pattern id={`${id}-south`} href={`#${id}`} patternTransform="rotate(24)" />
      </defs>
      <rect x="-1400" y="-600" width="2800" height="1200" fill={`url(#${id})`} />
      <path d="M-1400 345L-153 145Q-117 139 -91 106L0 0Q34 16 69 5L178 -30L232 600H-1400Z" fill={`url(#${id}-south)`} />
      {/* Parkland, a walking trail and a pond. */}
      <g transform="rotate(-9)" fill="color-mix(in srgb, var(--c-ok) 22%, var(--c-active))" stroke="currentColor" strokeWidth="3">
        <rect x="-190" y="-168" width="152" height="72" rx="5" />
        <rect x="-304" y="24" width="76" height="48" rx="4" />
        <rect x="38" y="-96" width="38" height="48" rx="3" />
        <path d="M-187 -111Q-154 -162 -115 -130T-40 -151" fill="none" strokeWidth="2" strokeOpacity=".68" />
        <ellipse cx="-161" cy="-145" rx="18" ry="10" fill="var(--c-info)" fillOpacity=".32" stroke="none" />
      </g>
      <g fill="none" strokeLinejoin="round">
        <path d={avenues} stroke="var(--c-line-2)" strokeWidth="9" />
        <path d={avenues} stroke="currentColor" strokeWidth="7" />
        <path d={avenues} stroke="var(--c-warn)" strokeOpacity=".20" strokeWidth="3" />
      </g>
      {/* Waterfront promenade and three piers. */}
      <path d={shore} fill="color-mix(in srgb, var(--c-info) 22%, var(--c-hover))" stroke="currentColor" strokeWidth="4" />
      <path d="M166 14l29 22m-45 -6 27 24m-46 -12 22 25" stroke="var(--c-active)" strokeWidth="8" />
      <path d="M193 36Q291 82 355 -36T565 -120" fill="none" stroke="var(--c-info)" strokeWidth="1.5" strokeDasharray="5 5" strokeOpacity=".48" />
      {scale > 0.65 && scale < 3 && (
        <g fontSize={11 / scale} letterSpacing={1.6 / scale} fill="var(--c-fg-2)" textAnchor="middle" fontWeight="500">
          <text x="-123" y="-94" transform="rotate(-9 -123 -94)">WEST PARK</text>
          <text x="242" y="104" transform="rotate(-24 242 104)">HARBOR</text>
        </g>
      )}
    </g>
  );
}

const TRAVEL_MODE_LABELS: Record<StudioTravelMode, string> = {
  driving: "Driving",
  walking: "Walking",
  bicycling: "Bicycling",
  transit: "Transit",
};

function PinGlyph({ icon, size = 12, color }: { icon: StudioPinIcon; size?: number; color?: string }) {
  const props = { size, strokeWidth: 2.1, "aria-hidden": true as const, style: color ? { color } : undefined };
  switch (icon) {
    case "dot":
      return (
        <span
          aria-hidden="true"
          className="block rounded-full"
          style={{
            width: Math.max(6, Math.round(size * 0.55)),
            height: Math.max(6, Math.round(size * 0.55)),
            backgroundColor: color ?? "currentColor",
          }}
        />
      );
    case "star":
      return <Star {...props} />;
    case "home":
      return <Home {...props} />;
    case "flag":
      return <Flag {...props} />;
    case "truck":
      return <Truck {...props} />;
    case "store":
      return <Store {...props} />;
    case "person":
      return <User {...props} />;
    case "pin":
    default:
      return <MapPin {...props} />;
  }
}

function clampHeight(height: number | undefined): number {
  if (typeof height !== "number" || !Number.isFinite(height)) return DEFAULT_HEIGHT;
  return Math.max(180, Math.min(800, Math.round(height)));
}

/** Build SVG polygon path strings for the offline vector landmasses across wrap copies. */
function buildLandmassPaths(viewport: MapViewport, width: number, height: number): string[] {
  const ws = worldSize(viewport.zoom);
  const centerY = latToWorldY(viewport.lat, viewport.zoom);
  const paths: string[] = [];

  for (const ring of OFFLINE_LANDMASSES) {
    for (const wrapOffset of [-360, 0, 360]) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      const pts: string[] = [];

      for (const [lng, lat] of ring) {
        const x = width / 2 + ((lng + wrapOffset - viewport.lng) / 360) * ws;
        const y = height / 2 + (latToWorldY(lat, viewport.zoom) - centerY);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }

      if (maxX >= -40 && minX <= width + 40 && maxY >= -40 && minY <= height + 40) {
        paths.push(`M${pts.join("L")}Z`);
      }
    }
  }
  return paths;
}

/** Build Mercator graticule lines + edge degree labels for the offline basemap. */
function buildGraticule(viewport: MapViewport, width: number, height: number) {
  const step = graticuleStep(viewport.zoom);
  const ws = worldSize(viewport.zoom);
  const centerY = latToWorldY(viewport.lat, viewport.zoom);

  const halfLngSpan = Math.min(180, ((width / 2) / ws) * 360 + step);
  const minLng = Math.floor((viewport.lng - halfLngSpan) / step) * step;
  const maxLng = Math.ceil((viewport.lng + halfLngSpan) / step) * step;

  const topLat = worldYToLat(centerY - height / 2, viewport.zoom);
  const bottomLat = worldYToLat(centerY + height / 2, viewport.zoom);
  const minLat = Math.max(-80, Math.floor(Math.min(topLat, bottomLat) / step) * step);
  const maxLat = Math.min(80, Math.ceil(Math.max(topLat, bottomLat) / step) * step);

  const verticals: Array<{ x: number; label: string }> = [];
  const seenV = new Set<number>();
  for (let lng = minLng; lng <= maxLng && verticals.length < 24; lng += step) {
    const x = width / 2 + ((lng - viewport.lng) / 360) * ws;
    if (x < -1 || x > width + 1) continue;
    const roundedX = Math.round(x);
    if (seenV.has(roundedX)) continue;
    seenV.add(roundedX);
    verticals.push({ x, label: formatDegreeLabel(normalizeLng(lng), "lng") });
  }

  const horizontals: Array<{ y: number; label: string }> = [];
  for (let lat = minLat; lat <= maxLat && horizontals.length < 20; lat += step) {
    const y = height / 2 + (latToWorldY(lat, viewport.zoom) - centerY);
    if (y < -1 || y > height + 1) continue;
    horizontals.push({ y, label: formatDegreeLabel(lat, "lat") });
  }

  return { verticals, horizontals };
}

export function StudioMap({ component, rows, mode, onRow }: StudioMapProps) {
  const mapHeight = clampHeight(component.height);
  const isLive = mode === "live";
  const canFollowRow = mode !== "edit" && Boolean(component.link) && typeof onRow === "function";

  const { pins: resolvedPins, invalidRows, overflowRows } = useMemo(() => studioMapLocations(component, rows), [component, rows]);
  const showingSample = !isLive && !component.query && !component.center && !component.pins?.length &&
    !component.latField && !component.lngField && rows.length === 0;
  const allPins = showingSample ? UNBOUND_SAMPLE_PINS : resolvedPins;

  const categories = useMemo(() => {
    const counts = new Map<string, { category: string; color: string; icon: StudioPinIcon; count: number }>();
    for (const pin of allPins) {
      if (!pin.category) continue;
      const existing = counts.get(pin.category);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(pin.category, {
          category: pin.category,
          color: resolvePinColor(pin),
          icon: resolvePinIcon(pin),
          count: 1,
        });
      }
    }
    return Array.from(counts.values());
  }, [allPins]);

  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const effectiveCategory = activeCategory && categories.some((c) => c.category === activeCategory) ? activeCategory : null;

  const visiblePins = useMemo(
    () => (effectiveCategory ? allPins.filter((pin) => pin.category === effectiveCategory) : allPins),
    [allPins, effectiveCategory],
  );

  const [selection, setSelection] = useState<ResolvedStudioMapPin | null>(null);
  const selectedIndex = selectedPinIndex(visiblePins, selection);
  const selectedPin = visiblePins[selectedIndex];
  useEffect(() => {
    if (selection && !selectedPin) setSelection(null);
  }, [selection, selectedPin]);

  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: FALLBACK_WIDTH,
    height: mapHeight,
  });

  useEffect(() => {
    setStageSize((prev) => (prev.height === mapHeight ? prev : { ...prev, height: mapHeight }));
  }, [mapHeight]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: Math.round(rect.width), height: Math.round(rect.height) },
        );
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Auto-fit follows the measured stage, including its first measurement. A user's
  // pan or zoom survives resizes until the locations change or they choose Fit.
  const fittedViewport = useMemo(
    () => fitViewport(visiblePins, stageSize.width, stageSize.height, {
      fallbackCenter: component.center,
      fallbackZoom: component.zoom,
    }),
    [visiblePins, stageSize.width, stageSize.height, component.center, component.zoom],
  );

  const pinSignature = useMemo(
    () => `${component.center?.lat ?? ""},${component.center?.lng ?? ""},${component.zoom ?? ""}|${visiblePins.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(";")}`,
    [component.center?.lat, component.center?.lng, component.zoom, visiblePins],
  );

  const [manualView, setManualView] = useState<{ signature: string; viewport: MapViewport } | null>(null);
  const viewport = manualView?.signature === pinSignature ? manualView.viewport : fittedViewport;
  useEffect(() => {
    if (manualView && manualView.signature !== pinSignature) setManualView(null);
  }, [manualView, pinSignature]);
  const setViewport = useCallback((update: (prev: MapViewport) => MapViewport) => {
    setManualView((prev) => ({
      signature: pinSignature,
      viewport: update(prev?.signature === pinSignature ? prev.viewport : fittedViewport),
    }));
  }, [pinSignature, fittedViewport]);

  // Drag-to-pan state
  const dragRef = useRef<{ pointerId: number; lastX: number; lastY: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);

  // Live raster tile failure tracking (reset when zoom changes significantly or mode leaves live)
  const [failedTiles, setFailedTiles] = useState<ReadonlySet<string>>(() => new Set());
  const [externalError, setExternalError] = useState<string | null>(null);

  useEffect(() => {
    if (!isLive) {
      setFailedTiles(new Set());
      setExternalError(null);
    }
  }, [isLive]);

  const handleFit = useCallback(() => setManualView(null), []);

  const handleZoomBy = useCallback(
    (delta: number, anchor?: { x: number; y: number }) => {
      setViewport((prev) => zoomViewport(prev, prev.zoom + delta, stageSize.width, stageSize.height, anchor));
    },
    [stageSize.height, stageSize.width, setViewport],
  );

  const handleSelectPin = useCallback(
    (index: number, centerOnPin: boolean) => {
      const pin = visiblePins[index];
      if (!pin) return;
      setSelection(pin);
      if (centerOnPin) {
        setViewport((prev) => ({
          lat: pin.lat,
          lng: normalizeLng(pin.lng),
          zoom: Math.max(prev.zoom, 6),
        }));
      }
    },
    [visiblePins, setViewport],
  );

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, a")) return;
    dragRef.current = { pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY, moved: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  }, []);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) drag.moved = true;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    setViewport((prev) => panViewport(prev, dx, dy));
  }, [setViewport]);

  const handlePointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }, []);

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLDivElement>) => {
      if (Math.abs(event.deltaY) < 1) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const step = event.deltaY < 0 ? 0.75 : -0.75;
      handleZoomBy(step, anchor);
    },
    [handleZoomBy],
  );

  const handleStageKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest("button, a")) return;
      const panStep = 64;
      switch (event.key) {
        case "ArrowLeft":
          event.preventDefault();
          setViewport((prev) => panViewport(prev, panStep, 0));
          break;
        case "ArrowRight":
          event.preventDefault();
          setViewport((prev) => panViewport(prev, -panStep, 0));
          break;
        case "ArrowUp":
          event.preventDefault();
          setViewport((prev) => panViewport(prev, 0, panStep));
          break;
        case "ArrowDown":
          event.preventDefault();
          setViewport((prev) => panViewport(prev, 0, -panStep));
          break;
        case "+":
        case "=":
          event.preventDefault();
          handleZoomBy(1);
          break;
        case "-":
        case "_":
          event.preventDefault();
          handleZoomBy(-1);
          break;
        case "0":
          event.preventDefault();
          handleFit();
          break;
      }
    },
    [handleFit, handleZoomBy, setViewport],
  );

  const openSafeExternal = useCallback(
    (url: string) => {
      if (!isLive) return;
      setExternalError(null);
      void openExternal(url).catch((error) => {
        setExternalError(error instanceof Error ? error.message : "Could not open external link.");
      });
    },
    [isLive],
  );

  const routeMode = component.route ?? "none";
  const showRouteLine = (routeMode === "line" || routeMode === "directions") && visiblePins.length >= 2;
  const directions = useMemo(
    () => (routeMode === "directions" ? buildGoogleMapsDirectionsUrl(visiblePins, component.travelMode) : undefined),
    [component.travelMode, routeMode, visiblePins],
  );

  const selectedDirections = useMemo(
    () => (routeMode === "directions" && selectedPin ? buildGoogleMapsDirectionsUrl([selectedPin], component.travelMode) : undefined),
    [component.travelMode, routeMode, selectedPin],
  );

  const osmTiles = useMemo(
    () => (isLive ? visibleOsmTiles(viewport, stageSize.width, stageSize.height) : []),
    [isLive, stageSize.height, stageSize.width, viewport],
  );

  const allTilesFailed = isLive && osmTiles.length > 0 && osmTiles.every((tile) => failedTiles.has(tile.tileId));

  const landmassPaths = useMemo(
    () => buildLandmassPaths(viewport, stageSize.width, stageSize.height),
    [stageSize.height, stageSize.width, viewport],
  );

  const graticule = useMemo(
    () => buildGraticule(viewport, stageSize.width, stageSize.height),
    [stageSize.height, stageSize.width, viewport],
  );

  const routeSegments = useMemo(
    () => (showRouteLine ? buildRouteSegments(visiblePins, viewport, stageSize.width, stageSize.height) : []),
    [showRouteLine, stageSize.height, stageSize.width, viewport, visiblePins],
  );

  const projectedPins = useMemo(
    () =>
      visiblePins.map((pin, index) => {
        const point = projectToViewport(pin.lat, pin.lng, viewport, stageSize.width, stageSize.height);
        const color = resolvePinColor(pin);
        const icon = resolvePinIcon(pin);
        return { pin, index, point, color, icon };
      }),
    [stageSize.height, stageSize.width, viewport, visiblePins],
  );

  const scaleBar = useMemo(() => computeScaleBar(viewport.lat, viewport.zoom), [viewport.lat, viewport.zoom]);

  const pinCountLabel = showingSample
    ? "Sample pins"
    : allPins.length === 0
      ? "No pins"
      : effectiveCategory
        ? `${visiblePins.length} of ${allPins.length} pins`
        : `${allPins.length} ${allPins.length === 1 ? "pin" : "pins"}`;

  const travelModeLabel = TRAVEL_MODE_LABELS[component.travelMode ?? "driving"];

  return (
    <section
      aria-label={component.label}
      data-studio-map=""
      data-map-mode={mode}
      data-map-sample={showingSample ? "true" : undefined}
      className="card @container/map flex flex-col overflow-hidden"
    >
      {/* Header bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-field px-3.5 py-2.5">
        <h3 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-fg [overflow-wrap:anywhere]">
          <Compass size={14} className="shrink-0 text-fg-3" aria-hidden="true" />
          {component.label}
        </h3>
        <div className="flex flex-wrap items-center gap-1.5 @max-[560px]/map:order-last @max-[560px]/map:basis-full">
          <span className="pill">{pinCountLabel}</span>
          {!isLive && (
            <span className="pill" title="Street map tiles and external links are disabled outside Live mode">
              {showingSample ? `${mode === "edit" ? "Edit" : "Preview"} · sample` : mode === "edit" ? "Edit · offline" : "Preview · offline"}
            </span>
          )}
          {showRouteLine && (
            <span className="pill pill-info">
              <Route size={10} aria-hidden="true" />
              {routeMode === "directions" ? `${travelModeLabel} route` : "Route"}
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center empty:hidden">
          {directions && (
            <button
              type="button"
              className={cx("btn h-7 px-2.5 text-xs", !isLive && "opacity-60")}
              disabled={!isLive}
              aria-disabled={!isLive || undefined}
              aria-label={`Open ${travelModeLabel.toLowerCase()} directions in Google Maps`}
              title={
                isLive
                  ? `Open ${travelModeLabel.toLowerCase()} directions in Google Maps`
                  : "Directions open in Live mode only"
              }
              onClick={() => openSafeExternal(directions.url)}
            >
              <Navigation size={12} aria-hidden="true" />
              <span>Directions</span>
              <ArrowUpRight size={12} className="text-fg-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {(invalidRows > 0 || overflowRows > 0) && (
        <div role="status" className="border-b border-line px-3.5 py-1.5 text-xs text-fg-2">
          {invalidRows > 0 && <p>{invalidRows} {invalidRows === 1 ? "row has" : "rows have"} missing or invalid coordinates.</p>}
          {overflowRows > 0 && <p>{overflowRows} more {overflowRows === 1 ? "row exceeds" : "rows exceed"} the {STUDIO_LIMITS.maxPins}-pin limit.</p>}
        </div>
      )}

      {/* Category legend / filter bar */}
      {categories.length > 0 && (
        <div
          role="group"
          aria-label="Pin categories"
          className="flex flex-wrap items-center gap-1.5 border-b border-line bg-surface px-3.5 py-2"
        >
          {effectiveCategory && (
            <button
              type="button"
              className="pill cursor-pointer border-line-2 bg-hover text-fg transition-colors hover:bg-active"
              onClick={() => setActiveCategory(null)}
            >
              All ({allPins.length})
            </button>
          )}
          {categories.map((entry) => {
            const active = effectiveCategory === entry.category;
            return (
              <button
                key={entry.category}
                type="button"
                aria-pressed={active}
                className={cx(
                  "pill cursor-pointer gap-1.5 transition-colors",
                  active
                    ? "border-line-2 bg-active text-fg"
                    : "border-line bg-surface text-fg-2 hover:border-line-2 hover:bg-hover hover:text-fg",
                )}
                onClick={() => setActiveCategory((prev) => (prev === entry.category ? null : entry.category))}
              >
                <span
                  className="inline-flex size-3.5 items-center justify-center rounded-full"
                  style={{ backgroundColor: entry.color, color: contrastInk(entry.color) }}
                >
                  <PinGlyph icon={entry.icon} size={9} />
                </span>
                <span>{entry.category}</span>
                <span className="text-fg-3 tnum">{entry.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Main body: map viewport + accessible pin list */}
      <div className="grid grid-cols-1 @min-[640px]/map:grid-cols-[minmax(0,1fr)_248px]">
        {/* Interactive Map Viewport */}
        <div className="relative min-w-0 overflow-hidden bg-code" style={{ height: mapHeight }}>
          <div
            ref={stageRef}
            role="application"
            tabIndex={0}
            aria-label={`${component.label} interactive map. Use arrow keys to pan, plus or minus to zoom, zero to fit pins.`}
            data-map-viewport=""
            className={cx(
              "relative h-full w-full overflow-hidden select-none outline-none focus-visible:ring-2 focus-visible:ring-info/50 focus-visible:ring-inset",
              dragging ? "cursor-grabbing" : "cursor-grab",
            )}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onWheel={handleWheel}
            onDoubleClick={(event) => {
              if ((event.target as HTMLElement).closest("button, a")) return;
              const rect = event.currentTarget.getBoundingClientRect();
              handleZoomBy(1, { x: event.clientX - rect.left, y: event.clientY - rect.top });
            }}
            onKeyDown={handleStageKeyDown}
          >
            {/* Layer 1: Offline Mercator vector basemap (always rendered; serves Edit/Preview and Live fallback) */}
            <svg
              aria-hidden="true"
              data-map-offline-layer=""
              className="pointer-events-none absolute inset-0 h-full w-full"
              viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
              preserveAspectRatio="none"
            >
              {/* Subtle graticule lines */}
              <g stroke="var(--c-line)" strokeWidth="1">
                {graticule.verticals.map((line, i) => (
                  <line key={`v-${i}`} x1={line.x} y1={0} x2={line.x} y2={stageSize.height} />
                ))}
                {graticule.horizontals.map((line, i) => (
                  <line key={`h-${i}`} x1={0} y1={line.y} x2={stageSize.width} y2={line.y} />
                ))}
              </g>

              {/* Simplified Mercator continents */}
              <g fill="var(--c-active)" stroke="var(--c-line-2)" strokeWidth="0.9" opacity="0.85">
                {landmassPaths.map((d, i) => (
                  <path key={i} d={d} />
                ))}
              </g>

              {/* Equator & prime meridian subtle highlight */}
              {(() => {
                const eqY = stageSize.height / 2 + (latToWorldY(0, viewport.zoom) - latToWorldY(viewport.lat, viewport.zoom));
                const pmX = stageSize.width / 2 + (shortestLngDelta(viewport.lng, 0) / 360) * worldSize(viewport.zoom);
                return (
                  <g stroke="var(--c-line-2)" strokeWidth="1" strokeDasharray="3 3" opacity="0.65">
                    {eqY >= 0 && eqY <= stageSize.height && <line x1={0} y1={eqY} x2={stageSize.width} y2={eqY} />}
                    {pmX >= 0 && pmX <= stageSize.width && <line x1={pmX} y1={0} x2={pmX} y2={stageSize.height} />}
                  </g>
                );
              })()}

              {/* Leave the bottom corners clear for the scale and attribution. */}
              <g fill="var(--c-fg-3)" fontSize="9.5" fontFamily="var(--font-mono)">
                {graticule.verticals.map((line, i) =>
                  line.x > scaleBar.widthPx + 32 && line.x < stageSize.width - (isLive ? 240 : 170) ? (
                    <text key={`vl-${i}`} x={line.x + 3} y={stageSize.height - 6}>
                      {line.label}
                    </text>
                  ) : null,
                )}
                {graticule.horizontals.map((line, i) =>
                  line.y > 16 && line.y < stageSize.height - 40 ? (
                    <text key={`hl-${i}`} x={6} y={line.y - 3}>
                      {line.label}
                    </text>
                  ) : null,
                )}
              </g>
              {showingSample && <SampleNeighborhood viewport={viewport} width={stageSize.width} height={stageSize.height} />}
            </svg>

            {/* Layer 2: On-demand OpenStreetMap raster street tiles (LIVE MODE ONLY) */}
            {isLive && (
              <div
                data-map-tile-layer=""
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 overflow-hidden dark:brightness-[0.84] dark:contrast-[1.06] dark:saturate-[0.85]"
              >
                {osmTiles.map((tile) =>
                  failedTiles.has(tile.tileId) ? null : (
                    <img
                      key={tile.key}
                      src={tile.url}
                      alt=""
                      draggable={false}
                      loading="lazy"
                      decoding="async"
                      className="pointer-events-none absolute max-w-none select-none"
                      style={{
                        left: tile.left,
                        top: tile.top,
                        width: Math.ceil(tile.size) + 0.5,
                        height: Math.ceil(tile.size) + 0.5,
                      }}
                      onError={() => {
                        setFailedTiles((prev) => {
                          if (prev.has(tile.tileId)) return prev;
                          const next = new Set(prev);
                          next.add(tile.tileId);
                          return next;
                        });
                      }}
                    />
                  ),
                )}
              </div>
            )}

            {/* Layer 3: Route polyline */}
            {showRouteLine && routeSegments.length > 0 && (
              <svg
                aria-hidden="true"
                data-map-route-layer=""
                className="pointer-events-none absolute inset-0 h-full w-full"
                viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
              >
                {/* Halo for contrast over both street tiles and dark/light offline map */}
                <g stroke="var(--c-canvas)" strokeWidth="5" strokeLinecap="round" opacity="0.65">
                  {routeSegments.map((seg, i) => (
                    <line key={`halo-${i}`} x1={seg.x1} y1={seg.y1} x2={seg.x2} y2={seg.y2} />
                  ))}
                </g>
                <g
                  stroke="var(--c-info)"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeDasharray={routeMode === "directions" ? "6 5" : undefined}
                >
                  {routeSegments.map((seg, i) => (
                    <line key={`seg-${i}`} x1={seg.x1} y1={seg.y1} x2={seg.x2} y2={seg.y2} />
                  ))}
                </g>
              </svg>
            )}

            {/* Layer 4: Interactive pin markers */}
            <div data-map-pin-layer="" className="pointer-events-none absolute inset-0">
              {projectedPins.map(({ pin, index, point, color, icon }) => {
                const isSelected = selectedIndex === index;
                const ink = contrastInk(color);
                const offscreen =
                  point.x < -36 || point.x > stageSize.width + 36 || point.y < -36 || point.y > stageSize.height + 36;
                if (offscreen) return null;

                return (
                  <button
                    key={`${pin.lat}-${pin.lng}-${pin.label}-${index}`}
                    type="button"
                    data-map-pin={index}
                    data-pin-icon={icon}
                    data-pin-color={color}
                    aria-pressed={isSelected}
                    aria-label={`${pin.label}${pin.category ? ` (${pin.category})` : ""} at ${formatCoordinates(pin.lat, pin.lng)}`}
                    className={cx(
                      "pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 cursor-pointer transition-transform duration-100 focus-visible:z-30",
                      isSelected ? "z-20 scale-115" : "z-10 hover:z-20 hover:scale-110",
                    )}
                    style={{ left: point.x, top: point.y }}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleSelectPin(index, false);
                    }}
                  >
                    <span
                      className={cx(
                        "relative flex size-7 items-center justify-center rounded-full border-2 shadow-card",
                        isSelected ? "border-fg ring-2 ring-info/50" : "border-surface",
                      )}
                      style={{ backgroundColor: color, color: ink }}
                    >
                      <PinGlyph icon={icon} size={13} />
                      {showRouteLine && (
                        <span
                          aria-hidden="true"
                          className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full border border-surface bg-primary text-[9px] font-semibold text-primary-ink tnum"
                        >
                          {index + 1}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Empty state overlay (no mock pins ever) */}
            {visiblePins.length === 0 && (
              <div
                role="status"
                data-map-empty=""
                className="pointer-events-none absolute inset-0 flex items-center justify-center p-4"
              >
                <div className="pointer-events-auto flex max-w-[280px] flex-col items-center gap-1 rounded-lg border border-line bg-surface/92 px-4 py-3 text-center shadow-card backdrop-blur-xs">
                  <MapPin size={16} className="text-fg-3" aria-hidden="true" />
                  <p className="text-xs font-medium text-fg">
                    {effectiveCategory
                      ? `No pins in "${effectiveCategory}"`
                      : isLive
                        ? component.query
                          ? "No matching locations in the current results."
                          : "No locations to display."
                        : "No pins yet."}
                  </p>
                  {!isLive && !effectiveCategory && (
                    <p className="text-2xs text-fg-3">
                      Add manual pins or bind latitude and longitude fields.
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Map controls (top-right) */}
            <div className="absolute top-2.5 right-2.5 z-30 flex flex-col gap-1">
              <div className="flex flex-col overflow-hidden rounded-lg border border-line bg-surface/95 shadow-card backdrop-blur-xs">
                <button
                  type="button"
                  className="icon-btn size-7 rounded-none border-b border-line"
                  aria-label="Zoom in"
                  title="Zoom in (+)"
                  disabled={viewport.zoom >= 18}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleZoomBy(1);
                  }}
                >
                  <Plus size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-btn size-7 rounded-none border-b border-line"
                  aria-label="Zoom out"
                  title="Zoom out (-)"
                  disabled={viewport.zoom <= 1}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleZoomBy(-1);
                  }}
                >
                  <Minus size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-btn size-7 rounded-none"
                  aria-label={visiblePins.length > 0 ? "Fit all pins" : "Reset map view"}
                  title={visiblePins.length > 0 ? "Fit all pins (0)" : "Reset map view (0)"}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleFit();
                  }}
                >
                  <Maximize2 size={13} aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Tile unavailable notice in Live mode */}
            {allTilesFailed && (
              <div
                role="status"
                className="absolute top-2.5 left-2.5 z-30 inline-flex items-center gap-1.5 rounded-md border border-line bg-surface/92 px-2 py-1 text-2xs text-fg-2 shadow-card backdrop-blur-xs"
              >
                <WifiOff size={11} className="text-warn" aria-hidden="true" />
                <span>Offline basemap (tiles unavailable)</span>
              </div>
            )}

            {/* Scale bar (bottom-left) */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute bottom-2 left-2.5 z-30 flex flex-col gap-0.5 rounded bg-surface/85 px-1.5 py-0.5 text-2xs text-fg-2 shadow-card backdrop-blur-xs tnum"
              hidden={stageSize.width < scaleBar.widthPx + (isLive ? 214 : 154)}
            >
              <span>{scaleBar.label}</span>
              <span
                className="block h-1 border-x border-b border-fg-2"
                style={{ width: scaleBar.widthPx }}
              />
            </div>

            {/* Attribution / Offline badge (bottom-right) */}
            <div className="absolute right-2.5 bottom-2 z-30 flex items-center gap-1 rounded bg-surface/88 px-2 py-0.5 text-2xs text-fg-3 shadow-card backdrop-blur-xs">
              {isLive ? (
                <button
                  type="button"
                  className="cursor-pointer text-fg-2 underline decoration-line-2 underline-offset-2 hover:text-fg"
                  onClick={(event) => {
                    event.stopPropagation();
                    openSafeExternal(OSM_ATTRIBUTION_URL);
                  }}
                >
                  © OpenStreetMap contributors
                </button>
              ) : (
                <span className="text-fg-2">{showingSample ? "Illustrative sample" : "Offline preview"}</span>
              )}
            </div>
          </div>
        </div>

        {/* Accessible Selectable Pin List */}
        <div className="flex flex-col border-t border-line bg-surface @min-[640px]/map:border-t-0 @min-[640px]/map:border-l">
          <div className="flex items-center justify-between border-b border-line bg-field px-3 py-2">
            <span className="section-title">Locations</span>
            <span className="font-mono text-2xs text-fg-3 tnum">z{Math.round(viewport.zoom)}</span>
          </div>

          {visiblePins.length === 0 ? (
            <div className="flex flex-1 items-center justify-center px-3 py-6 text-center text-xs text-fg-3">
              {allPins.length === 0 ? "No valid coordinates to list." : "No pins match this category."}
            </div>
          ) : (
            <ul
              aria-label={`${component.label} locations`}
              className="flex max-h-[220px] flex-1 flex-col divide-y divide-line overflow-y-auto @min-[640px]/map:max-h-none"
              style={{ maxHeight: mapHeight - 33 }}
            >
              {visiblePins.map((pin, index) => {
                const isSelected = selectedIndex === index;
                const color = resolvePinColor(pin);
                const icon = resolvePinIcon(pin);
                return (
                  <li key={`list-${pin.lat}-${pin.lng}-${pin.label}-${index}`}>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      className={cx(
                        "flex w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left transition-colors",
                        isSelected ? "bg-active text-fg" : "hover:bg-hover",
                      )}
                      onClick={() => handleSelectPin(index, true)}
                    >
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full"
                        style={{ backgroundColor: color, color: contrastInk(color) }}
                      >
                        <PinGlyph icon={icon} size={11} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          {showRouteLine && (
                            <span className="font-mono text-2xs font-semibold text-fg-3 tnum">{index + 1}.</span>
                          )}
                          <span className="truncate text-xs font-medium text-fg">{pin.label}</span>
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {pin.category && <span className="text-2xs text-fg-2">{pin.category}</span>}
                          <span className="font-mono text-2xs text-fg-3 tnum">
                            {formatCoordinates(pin.lat, pin.lng)}
                          </span>
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {/* Selected Pin Details Footer */}
      {selectedPin && (
        <div
          data-map-pin-details=""
          className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-field px-3.5 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex size-6 shrink-0 items-center justify-center rounded-full"
              style={{
                backgroundColor: resolvePinColor(selectedPin),
                color: contrastInk(resolvePinColor(selectedPin)),
              }}
            >
              <PinGlyph icon={resolvePinIcon(selectedPin)} size={12} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-fg selectable">{selectedPin.label}</span>
                {selectedPin.category && <span className="pill">{selectedPin.category}</span>}
                {showRouteLine && (
                  <span className="pill">
                    Stop {selectedIndex + 1} of {visiblePins.length}
                  </span>
                )}
              </div>
              <p className="font-mono text-2xs text-fg-3 selectable tnum">
                {formatCoordinates(selectedPin.lat, selectedPin.lng)}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {selectedPin.row && component.link && (
              <button
                type="button"
                className={cx("btn h-7 px-2.5 text-xs", !canFollowRow && "opacity-60")}
                disabled={!canFollowRow}
                aria-disabled={!canFollowRow || undefined}
                title={mode === "edit" ? "Links open in Preview and Live" : "Open linked record"}
                onClick={() => {
                  if (canFollowRow && selectedPin.row) onRow?.(selectedPin.row);
                }}
              >
                <span>Open details</span>
                <ArrowUpRight size={12} className="text-fg-3" aria-hidden="true" />
              </button>
            )}

            {selectedDirections && (
              <button
                type="button"
                className={cx("btn h-7 px-2.5 text-xs", !isLive && "opacity-60")}
                disabled={!isLive}
                aria-disabled={!isLive || undefined}
                title={isLive ? "Open directions to this pin in Google Maps" : "Directions open in Live mode only"}
                onClick={() => openSafeExternal(selectedDirections.url)}
              >
                <Navigation size={11} aria-hidden="true" />
                <span>To pin</span>
              </button>
            )}

            <button
              type="button"
              className="icon-btn size-6"
              aria-label="Close pin details"
              onClick={() => setSelection(null)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Optional directions note or external error */}
      {(externalError || (directions && directions.omittedWaypoints > 0)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-3.5 py-1.5 text-2xs text-fg-3">
          {directions && directions.omittedWaypoints > 0 && (
            <span>
              {directions.transitOmittedWaypoints
                ? `Transit directions open start to finish (${directions.omittedWaypoints} intermediate ${directions.omittedWaypoints === 1 ? "stop" : "stops"} omitted by Google Maps transit).`
                : `Google Maps supports up to 9 waypoints (${directions.omittedWaypoints} extra ${directions.omittedWaypoints === 1 ? "stop" : "stops"} omitted).`}
            </span>
          )}
          {externalError && (
            <span role="alert" className="text-bad">
              {externalError}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
