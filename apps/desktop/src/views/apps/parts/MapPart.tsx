import { useMemo, useRef, useState, type PointerEvent } from "react";
import {
  ArrowUpRight,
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
  X,
} from "lucide-react";
import {
  studioMapLocations,
  type ComponentId,
  type StudioMapWidget,
  type StudioPinIcon,
  type StudioRow,
} from "@helm/protocol";
import { cx } from "../../../components/ui";
import { PartErrorCard, RefreshHairline, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Self-contained interactive Map part:
 * - Web Mercator projection with zoom/pan/fit controls
 * - Crisp OSM tiles when online with clean vector graticule fallback offline
 * - Category-colored pins with lucide icons, keyboard-focusable pin markers, detail card + record open
 * - Optional route polyline and Google Maps directions link
 */

const TILE_SIZE = 256;
const DEFAULT_COLORS = ["#38bdf8", "#34d399", "#fbbf24", "#fb7185", "#a78bfa", "#2dd4bf"];

interface ResolvedPin {
  lat: number;
  lng: number;
  label: string;
  category?: string;
  color: string;
  icon: StudioPinIcon;
  row?: StudioRow;
}

function latToY(lat: number, z: number): number {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  const n = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  return n * TILE_SIZE * 2 ** z;
}

function lngToX(lng: number, z: number): number {
  return ((lng + 180) / 360) * TILE_SIZE * 2 ** z;
}

function yToLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / (TILE_SIZE * 2 ** z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function xToLng(x: number, z: number): number {
  return (x / (TILE_SIZE * 2 ** z)) * 360 - 180;
}

function fitBounds(pins: readonly ResolvedPin[], width: number, height: number): { lat: number; lng: number; zoom: number } {
  if (pins.length === 0) return { lat: 37.7749, lng: -122.4194, zoom: 11 };
  if (pins.length === 1) return { lat: pins[0]!.lat, lng: pins[0]!.lng, zoom: 13 };
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of pins) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const lat = (minLat + maxLat) / 2;
  const lng = (minLng + maxLng) / 2;
  const padW = Math.max(120, width - 96);
  const padH = Math.max(100, height - 96);
  let zoom = 14;
  for (let z = 15; z >= 2; z--) {
    const dx = Math.abs(lngToX(maxLng, z) - lngToX(minLng, z));
    const dy = Math.abs(latToY(minLat, z) - latToY(maxLat, z));
    if (dx <= padW && dy <= padH) {
      zoom = z;
      break;
    }
  }
  return { lat, lng, zoom };
}

function PinGlyph({ icon }: { icon: StudioPinIcon }) {
  const props = { size: 11, strokeWidth: 2.2, "aria-hidden": true as const };
  switch (icon) {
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
    case "star":
      return <Star {...props} />;
    case "dot":
      return <span className="size-1.5 rounded-full bg-current" />;
    case "pin":
    default:
      return <MapPin {...props} />;
  }
}

export function MapPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioMapWidget;
}) {
  const source = component.query ? ctx.getSource(component.query) : undefined;
  const query = component.query ? ctx.doc.queries[component.query] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const rows = source?.rows ?? [];
  const height = component.height ?? 340;
  const width = Math.max(320, Math.min(960, ctx.containerWidth > 0 ? ctx.containerWidth - 48 : 680));

  const pins = useMemo<ResolvedPin[]>(() => {
    const locs = studioMapLocations(component, rows as StudioRow[]);
    const styleByCategory = new Map((component.styles ?? []).map((s) => [s.category.toLowerCase(), s]));
    const autoCategoryColors = new Map<string, string>();
    return locs.pins.map((p) => {
      const catKey = p.category?.toLowerCase();
      const matchedStyle = catKey ? styleByCategory.get(catKey) : undefined;
      let color = p.color ?? matchedStyle?.color;
      if (!color && catKey) {
        color = autoCategoryColors.get(catKey);
        if (!color) {
          color = DEFAULT_COLORS[autoCategoryColors.size % DEFAULT_COLORS.length]!;
          autoCategoryColors.set(catKey, color);
        }
      }
      return {
        lat: p.lat,
        lng: p.lng,
        label: p.label,
        ...(p.category ? { category: p.category } : {}),
        color: color ?? DEFAULT_COLORS[0]!,
        icon: p.icon ?? matchedStyle?.icon ?? "pin",
        ...(p.row ? { row: p.row } : {}),
      };
    });
  }, [component, rows]);

  const initialView = useMemo(
    () =>
      component.center
        ? { lat: component.center.lat, lng: component.center.lng, zoom: component.zoom ?? 12 }
        : fitBounds(pins, width, height),
    [component.center, component.zoom, pins, width, height],
  );

  const [view, setView] = useState(initialView);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [tileErrors, setTileErrors] = useState(0);
  const dragRef = useRef<{ x: number; y: number; lat: number; lng: number } | null>(null);

  if (source?.firstLoading) {
    return (
      <section aria-label={component.label} className="flex flex-col gap-2" aria-busy="true">
        <SkeletonBar w={120} h={10} />
        <div className="overflow-hidden rounded-xl border border-line bg-field" style={{ height }}>
          <SkeletonBar w="100%" h={height} />
        </div>
      </section>
    );
  }

  if (source?.error && rows.length === 0 && (!component.pins || component.pins.length === 0)) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={component.label}
      />
    );
  }

  const centerX = lngToX(view.lng, view.zoom);
  const centerY = latToY(view.lat, view.zoom);
  const project = (lat: number, lng: number) => ({
    x: width / 2 + (lngToX(lng, view.zoom) - centerX),
    y: height / 2 + (latToY(lat, view.zoom) - centerY),
  });

  // Compute OSM tile coordinates when online.
  const tileZ = Math.max(1, Math.min(18, Math.round(view.zoom)));
  const tileCenterX = lngToX(view.lng, tileZ);
  const tileCenterY = latToY(view.lat, tileZ);
  const maxTile = 2 ** tileZ;
  const minTx = Math.floor((tileCenterX - width / 2) / TILE_SIZE);
  const maxTx = Math.floor((tileCenterX + width / 2) / TILE_SIZE);
  const minTy = Math.max(0, Math.floor((tileCenterY - height / 2) / TILE_SIZE));
  const maxTy = Math.min(maxTile - 1, Math.floor((tileCenterY + height / 2) / TILE_SIZE));
  const tiles: { tx: number; ty: number; left: number; top: number; url: string }[] = [];
  if (!ctx.offline && tileErrors < 6) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        const wrappedX = ((tx % maxTile) + maxTile) % maxTile;
        tiles.push({
          tx,
          ty,
          left: width / 2 + tx * TILE_SIZE - tileCenterX,
          top: height / 2 + ty * TILE_SIZE - tileCenterY,
          url: `https://tile.openstreetmap.org/${tileZ}/${wrappedX}/${ty}.png`,
        });
      }
    }
  }

  const projectedPins = pins.map((pin, idx) => ({ pin, idx, ...project(pin.lat, pin.lng) }));
  const selected = selectedIdx !== null ? pins[selectedIdx] : undefined;
  const showRoute = component.route && component.route !== "none" && projectedPins.length >= 2;
  const routePoints = showRoute ? projectedPins.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") : "";

  const directionsUrl =
    component.route === "directions" && pins.length >= 2
      ? `https://www.google.com/maps/dir/?api=1&origin=${pins[0]!.lat},${pins[0]!.lng}&destination=${pins[pins.length - 1]!.lat},${pins[pins.length - 1]!.lng}&travelmode=${component.travelMode ?? "driving"}`
      : undefined;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, a")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, lat: view.lat, lng: view.lng };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const startX = lngToX(start.lng, view.zoom);
    const startY = latToY(start.lat, view.zoom);
    setView((v) => ({
      ...v,
      lng: xToLng(startX - dx, v.zoom),
      lat: Math.max(-84, Math.min(84, yToLat(startY - dy, v.zoom))),
    }));
  };

  const onPointerUp = () => {
    dragRef.current = null;
  };

  return (
    <section
      aria-label={component.label}
      data-app-part="map"
      data-part-id={componentId}
      className="flex min-w-0 flex-col gap-2"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h3 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{component.label}</h3>
          <span className="text-xs text-fg-3 tnum">
            {pins.length} {pins.length === 1 ? "location" : "locations"}
          </span>
        </div>
        {directionsUrl && (
          <a href={directionsUrl} target="_blank" rel="noreferrer" className="btn h-6 px-2 text-2xs">
            <Navigation size={11} aria-hidden />
            Directions
            <ArrowUpRight size={11} aria-hidden />
          </a>
        )}
      </header>

      {source?.error && rows.length > 0 && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={component.label}
        />
      )}

      <div
        className={cx(
          "relative overflow-hidden rounded-xl border border-line bg-field select-none shadow-card transition-opacity",
          source?.refreshing && "opacity-65",
        )}
        style={{ height }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <RefreshHairline active={Boolean(source?.refreshing)} />

        {/* Subtle vector grid base (always crisp even before tiles load or offline) */}
        <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden>
          <defs>
            <pattern id={`grid-${componentId}`} width="48" height="48" patternUnits="userSpaceOnUse">
              <path d="M 48 0 L 0 0 0 48" fill="none" stroke="var(--c-line)" strokeWidth="1" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#grid-${componentId})`} />
        </svg>

        {/* OSM map tiles (when online) */}
        {tiles.length > 0 && (
          <div className="pointer-events-none absolute inset-0 overflow-hidden opacity-85 dark:brightness-[0.78] dark:contrast-[1.08] dark:saturate-[0.8]">
            {tiles.map((t) => (
              <img
                key={`${tileZ}-${t.tx}-${t.ty}`}
                src={t.url}
                alt=""
                draggable={false}
                onError={() => setTileErrors((n) => n + 1)}
                className="absolute size-[256px] max-w-none"
                style={{ left: t.left, top: t.top }}
              />
            ))}
          </div>
        )}

        {/* Route polyline */}
        {showRoute && (
          <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox={`0 0 ${width} ${height}`}>
            <polyline
              points={routePoints}
              fill="none"
              stroke="var(--c-info)"
              strokeWidth={2.5}
              strokeDasharray="6 4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}

        {/* Pin markers */}
        {projectedPins.map(({ pin, idx, x, y }) => {
          if (x < -40 || x > width + 40 || y < -40 || y > height + 40) return null;
          const active = selectedIdx === idx;
          return (
            <button
              key={`${pin.lat}-${pin.lng}-${idx}`}
              type="button"
              data-map-pin={idx}
              aria-label={`${pin.label}${pin.category ? `, ${pin.category}` : ""}`}
              onClick={() => setSelectedIdx(active ? null : idx)}
              style={{
                left: `${(x / width) * 100}%`,
                top: `${(y / height) * 100}%`,
                backgroundColor: pin.color,
              }}
              className={cx(
                "absolute -translate-x-1/2 -translate-y-1/2 grid size-7 place-items-center rounded-full border-2 border-white text-[#0b0c10] shadow-md transition-transform hover:scale-110 focus-visible:scale-110",
                active && "z-20 scale-115 ring-2 ring-fg/60",
              )}
            >
              <PinGlyph icon={pin.icon} />
            </button>
          );
        })}

        {/* Empty state overlay */}
        {pins.length === 0 && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <span className="rounded-lg border border-line bg-raised/90 px-3 py-1.5 text-xs text-fg-2 shadow-card backdrop-blur-sm">
              No locations to show.
            </span>
          </div>
        )}

        {/* Zoom & Fit controls */}
        <div className="absolute top-2.5 right-2.5 z-20 flex flex-col gap-1 rounded-lg border border-line-2 bg-raised/90 p-1 shadow-card backdrop-blur-sm">
          <button
            type="button"
            className="icon-btn size-6"
            aria-label="Zoom in"
            onClick={() => setView((v) => ({ ...v, zoom: Math.min(18, v.zoom + 1) }))}
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            className="icon-btn size-6"
            aria-label="Zoom out"
            onClick={() => setView((v) => ({ ...v, zoom: Math.max(2, v.zoom - 1) }))}
          >
            <Minus size={13} />
          </button>
          <button
            type="button"
            className="icon-btn size-6"
            aria-label="Fit all pins"
            title="Fit all pins"
            onClick={() => setView(fitBounds(pins, width, height))}
          >
            <Maximize2 size={12} />
          </button>
        </div>

        {/* Selected pin inspector card */}
        {selected && (
          <div
            role="status"
            className="absolute right-3 bottom-3 left-3 z-20 flex items-center gap-3 rounded-xl border border-line-2 bg-raised/95 px-3.5 py-2.5 text-xs shadow-pop backdrop-blur-md sm:left-auto sm:min-w-[260px] sm:max-w-[340px]"
          >
            <span
              className="grid size-7 shrink-0 place-items-center rounded-full text-[#0b0c10]"
              style={{ backgroundColor: selected.color }}
              aria-hidden
            >
              <PinGlyph icon={selected.icon} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold text-fg">{selected.label}</p>
              <p className="truncate text-2xs text-fg-3 tnum">
                {selected.category ? `${selected.category} · ` : ""}
                {selected.lat.toFixed(4)}, {selected.lng.toFixed(4)}
              </p>
            </div>
            {component.link && selected.row && (
              <button
                type="button"
                className="btn h-6 px-2 text-2xs"
                onClick={() => ctx.followLink(component.link!, { row: selected.row })}
              >
                Open
              </button>
            )}
            <button
              type="button"
              className="icon-btn size-6"
              aria-label="Close pin details"
              onClick={() => setSelectedIdx(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {/* Quiet map attribution */}
        <div className="pointer-events-none absolute bottom-1.5 left-2 z-10 flex items-center gap-1 rounded bg-raised/75 px-1.5 py-0.5 text-[10px] text-fg-3 backdrop-blur-xs">
          {showRoute && <Route size={10} aria-hidden />}
          <span>{ctx.offline || tileErrors >= 6 ? "Offline map" : "© OpenStreetMap"}</span>
        </div>
      </div>
    </section>
  );
}
