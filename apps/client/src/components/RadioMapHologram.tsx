import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import type { RadioStation, RadioTagSummary } from "@media-share/shared";
import { apiClient, ApiClientError } from "../services/apiClient";
import {
  findCountryAtLonLat,
  findCountryFeatureAtLonLat,
  getCountryCentroidByCode,
  getWorldCountries,
} from "../utils/worldMapContours";
import type { CountryGeoFeature } from "../utils/worldMapContours";
import { PlayIcon, RadioSignalIcon, StopIcon } from "./hardware/RadioIcons";

export interface RadioMapHologramProps {
  serverBaseUrl: string;
  token: string;
  selectedStationUrl: string | null;
  previewUrl: string | null;
  previewStatus: string;
  dockSide?: "right" | "left" | "fullscreen";
  mode?: "picker" | "live-channel";
  initialCountryCode?: string | null;
  initialTag?: string | null;
  onSelectStation: (station: RadioStation) => void;
  onPreviewStation: (streamUrl: string) => void;
  onStopPreview: () => void;
  onClose: () => void;
}

const DEFAULT_QUICK_TAGS: readonly { label: string; tag: string }[] = [
  { label: "Wszystkie", tag: "" },
  { label: "Rock", tag: "rock" },
  { label: "Pop", tag: "pop" },
  { label: "Electronic", tag: "electronic" },
  { label: "Jazz", tag: "jazz" },
  { label: "News", tag: "news" },
  { label: "Lo-fi", tag: "lofi" },
];

const GEO_FETCH_LIMIT = 2500;
const MIN_MERC_LAT = -72;
const MAX_MERC_LAT = 80;

interface PlottedStation {
  station: RadioStation;
  lat: number;
  lon: number;
  isApprox: boolean;
}

interface WorldCluster {
  id: string;
  wx: number;
  wy: number;
  lat: number;
  lon: number;
  stations: RadioStation[];
  hasApprox: boolean;
}

interface StationCluster {
  id: string;
  x: number;
  y: number;
  lat: number;
  lon: number;
  stations: RadioStation[];
  hasSelected: boolean;
  hasPreview: boolean;
  hasApprox: boolean;
}

interface ViewState {
  centerLon: number;
  centerLat: number;
  zoom: number;
}

const EUROPE_VIEW: ViewState = {
  centerLon: 15,
  centerLat: 50,
  zoom: 4.1,
};

const WORLD_VIEW: ViewState = {
  centerLon: 10,
  centerLat: 26,
  zoom: 1.0,
};

function clampLat(lat: number): number {
  return Math.max(MIN_MERC_LAT, Math.min(MAX_MERC_LAT, lat));
}

function wrapLon(lon: number): number {
  return Math.max(-180, Math.min(180, lon));
}

function clampZoom(z: number): number {
  return Math.max(0.95, Math.min(140, z));
}

function latToMercY(latDeg: number): number {
  const clamped = Math.max(MIN_MERC_LAT, Math.min(MAX_MERC_LAT, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

function mercYToLat(y: number): number {
  return ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
}

function getMercatorScale(view: ViewState, width: number): number {
  return (width / (2 * Math.PI)) * view.zoom;
}

function projectPoint(
  lon: number,
  lat: number,
  view: ViewState,
  width: number,
  height: number,
): { x: number; y: number } {
  const scale = getMercatorScale(view, width);
  const x = width / 2 + (((lon - view.centerLon) * Math.PI) / 180) * scale;
  const y = height / 2 - (latToMercY(lat) - latToMercY(view.centerLat)) * scale;
  return { x, y };
}

function unprojectPoint(
  x: number,
  y: number,
  view: ViewState,
  width: number,
  height: number,
): { lon: number; lat: number } {
  const scale = getMercatorScale(view, width);
  const lon = view.centerLon + ((x - width / 2) / scale) * (180 / Math.PI);
  const mercY = latToMercY(view.centerLat) - (y - height / 2) / scale;
  return { lon, lat: mercYToLat(mercY) };
}

/** Deterministic small offset so stations sharing a country centroid don't stack identically. */
function hashJitter(seed: string, radiusDeg = 1.4): [number, number] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const angle = ((h >>> 0) % 360) * (Math.PI / 180);
  const mag = (((h >>> 8) & 0xff) / 255) * radiusDeg;
  return [Math.cos(angle) * mag, Math.sin(angle) * mag * 0.7];
}

export function RadioMapHologram({
  serverBaseUrl,
  token,
  selectedStationUrl,
  previewUrl,
  previewStatus,
  dockSide = "right",
  mode = "picker",
  initialTag = null,
  onSelectStation,
  onPreviewStation,
  onStopPreview,
  onClose,
}: RadioMapHologramProps) {
  const [activeTag, setActiveTag] = useState<string>(initialTag ?? "");
  const [selectedCountry, setSelectedCountry] = useState<{
    code: string;
    name: string;
  } | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [debouncedQuery, setDebouncedQuery] = useState<string>("");
  const [dynamicTags, setDynamicTags] = useState<RadioTagSummary[]>([]);
  const [genreMenuOpen, setGenreMenuOpen] = useState(false);
  const [genreFilter, setGenreFilter] = useState("");

  const [rawStations, setRawStations] = useState<RadioStation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [view, setView] = useState<ViewState>(EUROPE_VIEW);
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(null);
  const [hoveredClusterId, setHoveredClusterId] = useState<string | null>(null);
  const [hoveredCountry, setHoveredCountry] = useState<string | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ w: number; h: number }>({ w: 640, h: 420 });

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    distance: number;
    midX: number;
    midY: number;
    startZoom: number;
    startLon: number;
    startMercY: number;
  } | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startLon: number;
    startMercY: number;
    moved: boolean;
  } | null>(null);

  const worldCountries = useMemo(() => getWorldCountries(), []);

  // Debounce search input
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQuery(searchQuery.trim());
    }, 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // Fetch dynamic top genres from Radio Browser
  useEffect(() => {
    if (!serverBaseUrl || !token) return;
    let cancelled = false;
    apiClient
      .getRadioTags(serverBaseUrl, token)
      .then((res) => {
        if (!cancelled) setDynamicTags(res.tags);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [serverBaseUrl, token]);

  // Track canvas container dimensions
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        setCanvasSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fetch geo stations (up to 2500 globally, 400 for a clicked country including non-GPS, or search)
  useEffect(() => {
    if (!serverBaseUrl || !token) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiClient
      .getRadioGeoStations(serverBaseUrl, token, {
        q: debouncedQuery || undefined,
        countryCode: debouncedQuery ? undefined : selectedCountry?.code,
        tag: activeTag || undefined,
        limit: debouncedQuery ? 120 : selectedCountry ? 400 : GEO_FETCH_LIMIT,
      })
      .then((res) => {
        if (cancelled) return;
        setRawStations(res.stations);
        setSelectedClusterId(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          err instanceof ApiClientError
            ? err.message
            : "Nie udało się pobrać współrzędnych stacji.",
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [serverBaseUrl, token, activeTag, debouncedQuery, selectedCountry?.code]);

  // Plot stations using exact GPS coords when present, or country centroid fallback
  const plottedStations = useMemo<PlottedStation[]>(() => {
    const list: PlottedStation[] = [];
    for (const st of rawStations) {
      if (st.geoLat != null && st.geoLong != null) {
        list.push({ station: st, lat: st.geoLat, lon: st.geoLong, isApprox: false });
        continue;
      }
      const centroid = getCountryCentroidByCode(st.countryCode, st.country);
      if (centroid) {
        const spread = selectedCountry ? 2.2 : 1.3;
        const [dx, dy] = hashJitter(st.stationUuid ?? st.streamUrl, spread);
        list.push({
          station: st,
          lon: wrapLon(centroid[0] + dx),
          lat: clampLat(centroid[1] + dy),
          isApprox: true,
        });
      }
    }
    return list;
  }, [rawStations, selectedCountry]);

  // Auto-focus first matching station when searching by name
  useEffect(() => {
    if (!debouncedQuery || plottedStations.length === 0) return;
    const first = plottedStations[0]!;
    setView((prev) => ({
      centerLon: first.lon,
      centerLat: first.lat,
      zoom: Math.max(prev.zoom, 3.6),
    }));
  }, [debouncedQuery, plottedStations]);

  // Quantized zoom tier & width bucket keep clustering strictly in world space
  // so panning NEVER triggers re-clustering or stutter, and bubbles never overlap at any zoom.
  const zoomTier = Math.round(Math.log2(Math.max(0.95, view.zoom)) * 3);
  const canvasWidthBucket = Math.max(320, Math.round(canvasSize.w / 40) * 40);

  const worldClusters = useMemo<WorldCluster[]>(() => {
    const tierMinZoom = Math.max(0.95, Math.pow(2, (zoomTier - 0.5) / 3));
    const pxPerRad = (canvasWidthBucket / (2 * Math.PI)) * tierMinZoom;
    const cellRad = 24 / pxPerRad;
    const radiusFor = (count: number) =>
      count > 1 ? Math.min(11.5, 6 + Math.log2(count) * 1.45) : 4.0;

    // Pass 1: O(N) world-space Mercator grid bucketing
    const grid = new Map<string, WorldCluster>();
    for (const p of plottedStations) {
      const wx = (p.lon * Math.PI) / 180;
      const wy = latToMercY(p.lat);
      const gx = Math.floor(wx / cellRad);
      const gy = Math.floor(wy / cellRad);
      const key = `${gx}:${gy}`;
      const existing = grid.get(key);
      if (existing) {
        const n = existing.stations.length;
        existing.wx = (existing.wx * n + wx) / (n + 1);
        existing.wy = (existing.wy * n + wy) / (n + 1);
        existing.lat = (existing.lat * n + p.lat) / (n + 1);
        existing.lon = (existing.lon * n + p.lon) / (n + 1);
        existing.stations.push(p.station);
        if (p.isApprox) existing.hasApprox = true;
      } else {
        grid.set(key, {
          id: p.station.stationUuid ?? p.station.streamUrl,
          wx,
          wy,
          lat: p.lat,
          lon: p.lon,
          stations: [p.station],
          hasApprox: p.isApprox,
        });
      }
    }

    // Pass 2: Iterative greedy radius-merge in world-space radians (ALL zoom levels, up to 4 passes)
    let list = Array.from(grid.values());
    for (let pass = 0; pass < 4; pass++) {
      list.sort((a, b) => b.stations.length - a.stations.length);
      const merged: WorldCluster[] = [];
      let mergedAny = false;

      for (const c of list) {
        const rc = radiusFor(c.stations.length);
        let absorbed = false;
        for (const m of merged) {
          const rm = radiusFor(m.stations.length);
          const minDistRad = (rm + rc + 12) / pxPerRad;
          const dx = c.wx - m.wx;
          const dy = c.wy - m.wy;
          if (dx * dx + dy * dy < minDistRad * minDistRad) {
            const nm = m.stations.length;
            const nc = c.stations.length;
            const total = nm + nc;
            m.wx = (m.wx * nm + c.wx * nc) / total;
            m.wy = (m.wy * nm + c.wy * nc) / total;
            m.lat = (m.lat * nm + c.lat * nc) / total;
            m.lon = (m.lon * nm + c.lon * nc) / total;
            m.stations.push(...c.stations);
            if (c.hasApprox) m.hasApprox = true;
            absorbed = true;
            mergedAny = true;
            break;
          }
        }
        if (!absorbed) {
          merged.push(c);
        }
      }

      list = merged;
      if (!mergedAny) break;
    }

    return list;
  }, [plottedStations, zoomTier, canvasWidthBucket]);

  // Cheap projection & viewport culling on every pan frame (no re-clustering!)
  const { clusters, viewportStations } = useMemo(() => {
    const visibleClusters: StationCluster[] = [];
    const visibleStations: RadioStation[] = [];

    for (const wc of worldClusters) {
      const pt = projectPoint(wc.lon, wc.lat, view, canvasSize.w, canvasSize.h);
      if (pt.x < -24 || pt.x > canvasSize.w + 24 || pt.y < -24 || pt.y > canvasSize.h + 24) {
        continue;
      }
      let hasSelected = false;
      let hasPreview = false;
      for (const st of wc.stations) {
        visibleStations.push(st);
        if (selectedStationUrl && st.streamUrl === selectedStationUrl) hasSelected = true;
        if (previewUrl && st.streamUrl === previewUrl) hasPreview = true;
      }
      visibleClusters.push({
        id: wc.id,
        x: pt.x,
        y: pt.y,
        lat: wc.lat,
        lon: wc.lon,
        stations: wc.stations,
        hasSelected,
        hasPreview,
        hasApprox: wc.hasApprox,
      });
    }

    return {
      clusters: visibleClusters,
      viewportStations: visibleStations,
    };
  }, [worldClusters, view, canvasSize.w, canvasSize.h, selectedStationUrl, previewUrl]);

  const activeCluster = useMemo(() => {
    if (!selectedClusterId) return null;
    return clusters.find((c) => c.id === selectedClusterId) ?? null;
  }, [clusters, selectedClusterId]);

  // Draw crisp world-atlas map + clusters onto DPR-scaled canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(canvasSize.w * dpr);
    canvas.height = Math.round(canvasSize.h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const w = canvasSize.w;
    const h = canvasSize.h;
    ctx.clearRect(0, 0, w, h);

    // Subtle ocean radial backdrop
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.45, 24, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    grad.addColorStop(0, "rgba(16, 48, 42, 0.52)");
    grad.addColorStop(1, "rgba(4, 12, 11, 0.78)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Compute visible lon/lat bounds for culling
    const topLeft = unprojectPoint(-10, -10, view, w, h);
    const botRight = unprojectPoint(w + 10, h + 10, view, w, h);
    const viewMinLon = topLeft.lon;
    const viewMaxLon = botRight.lon;
    const viewMinLat = Math.max(-90, botRight.lat);
    const viewMaxLat = Math.min(90, topLeft.lat);

    // Tactical graticule
    const step = view.zoom >= 6 ? 5 : view.zoom >= 2.5 ? 10 : 30;
    ctx.strokeStyle = "rgba(56, 217, 150, 0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let lon = -180; lon <= 180; lon += step) {
      if (lon < viewMinLon - step || lon > viewMaxLon + step) continue;
      const p1 = projectPoint(lon, MIN_MERC_LAT, view, w, h);
      const p2 = projectPoint(lon, MAX_MERC_LAT, view, w, h);
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
    }
    for (let lat = -60; lat <= 75; lat += step) {
      if (lat < viewMinLat - step || lat > viewMaxLat + step) continue;
      const p1 = projectPoint(-180, lat, view, w, h);
      const p2 = projectPoint(180, lat, view, w, h);
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
    }
    ctx.stroke();

    // Draw real 50m world-atlas countries
    ctx.fillStyle = "rgba(28, 102, 82, 0.28)";
    ctx.strokeStyle = "rgba(96, 232, 182, 0.42)";
    ctx.lineWidth = view.zoom >= 4 ? 0.95 : 0.7;

    for (const country of worldCountries) {
      const [cMinLon, cMinLat, cMaxLon, cMaxLat] = country.bbox;
      if (
        cMaxLon < viewMinLon ||
        cMinLon > viewMaxLon ||
        cMaxLat < viewMinLat ||
        cMinLat > viewMaxLat
      ) {
        continue;
      }

      const isSelectedCountryFeature =
        selectedCountry !== null && country.name === selectedCountry.name;
      const isHoveredCountry = hoveredCountry !== null && country.name === hoveredCountry;
      ctx.beginPath();
      for (const ring of country.rings) {
        let prevLon = ring[0]![0];
        for (let i = 0; i < ring.length; i++) {
          const [lon, lat] = ring[i]!;
          const pt = projectPoint(lon, lat, view, w, h);
          if (i === 0 || Math.abs(lon - prevLon) > 180) {
            ctx.moveTo(pt.x, pt.y);
          } else {
            ctx.lineTo(pt.x, pt.y);
          }
          prevLon = lon;
        }
        ctx.closePath();
      }
      if (isSelectedCountryFeature) {
        ctx.fillStyle = "rgba(56, 217, 150, 0.42)";
        ctx.fill();
        ctx.strokeStyle = "rgba(107, 228, 255, 0.85)";
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.fillStyle = "rgba(28, 102, 82, 0.28)";
        ctx.strokeStyle = "rgba(96, 232, 182, 0.42)";
        ctx.lineWidth = view.zoom >= 4 ? 0.95 : 0.7;
      } else if (isHoveredCountry) {
        ctx.fillStyle = "rgba(56, 217, 150, 0.34)";
        ctx.fill();
        ctx.fillStyle = "rgba(28, 102, 82, 0.28)";
        ctx.stroke();
      } else {
        ctx.fill();
        ctx.stroke();
      }
    }

    // Draw station clusters / dots
    for (const c of clusters) {
      const isActive = c.id === selectedClusterId;
      const isHovered = c.id === hoveredClusterId;
      const count = c.stations.length;
      const baseR = count > 1 ? Math.min(11.5, 6 + Math.log2(count) * 1.45) : 4.0;

      const coreColor = c.hasPreview
        ? "#f5a623"
        : c.hasSelected
          ? "#6be4ff"
          : c.hasApprox && count === 1
            ? "#84cc16"
            : "#38d977";
      const glowColor = c.hasPreview
        ? "rgba(245, 166, 35, 0.48)"
        : c.hasSelected
          ? "rgba(107, 228, 255, 0.48)"
          : "rgba(56, 217, 119, 0.28)";

      if (isActive || isHovered || c.hasPreview) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, baseR + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = c.hasPreview
          ? "rgba(245, 166, 35, 0.9)"
          : "rgba(107, 228, 255, 0.85)";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(c.x, c.y, baseR + 2, 0, Math.PI * 2);
      ctx.fillStyle = glowColor;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(c.x, c.y, baseR, 0, Math.PI * 2);
      ctx.fillStyle = count > 1 ? "rgba(7, 24, 19, 0.9)" : coreColor;
      ctx.fill();
      ctx.strokeStyle = coreColor;
      ctx.lineWidth = 1.25;
      ctx.stroke();

      if (count > 1) {
        ctx.fillStyle = "#e4fff2";
        ctx.font = "700 8.5px monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(count > 999 ? "999+" : count), c.x, c.y + 0.5);
      }
    }

    // Crosshair reticle for active cluster
    if (activeCluster) {
      ctx.strokeStyle = "rgba(107, 228, 255, 0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(activeCluster.x - 22, activeCluster.y);
      ctx.lineTo(activeCluster.x - 10, activeCluster.y);
      ctx.moveTo(activeCluster.x + 10, activeCluster.y);
      ctx.lineTo(activeCluster.x + 22, activeCluster.y);
      ctx.moveTo(activeCluster.x, activeCluster.y - 22);
      ctx.lineTo(activeCluster.x, activeCluster.y - 10);
      ctx.moveTo(activeCluster.x, activeCluster.y + 10);
      ctx.lineTo(activeCluster.x, activeCluster.y + 22);
      ctx.stroke();
    }
  }, [worldCountries, canvasSize, view, clusters, selectedClusterId, hoveredClusterId, hoveredCountry, selectedCountry, activeCluster]);

  const findClusterAt = useCallback(
    (x: number, y: number): StationCluster | null => {
      let best: StationCluster | null = null;
      let bestDistSq = 18 * 18;
      for (const c of clusters) {
        const dx = c.x - x;
        const dy = c.y - y;
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
          best = c;
          bestDistSq = dSq;
        }
      }
      return best;
    },
    [clusters],
  );

  const handleWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.32 : 0.76;

    setView((prev) => {
      const before = unprojectPoint(mx, my, prev, canvasSize.w, canvasSize.h);
      const nextZoom = clampZoom(prev.zoom * factor);
      const scale = (canvasSize.w / (2 * Math.PI)) * nextZoom;
      const nextLon = wrapLon(before.lon - ((mx - canvasSize.w / 2) / scale) * (180 / Math.PI));
      const nextMercY = latToMercY(before.lat) + (my - canvasSize.h / 2) / scale;
      return {
        centerLon: nextLon,
        centerLat: clampLat(mercYToLat(nextMercY)),
        zoom: nextZoom,
      };
    });
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2) {
      const [p0, p1] = Array.from(activePointersRef.current.values());
      if (p0 && p1) {
        const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        const midX = (p0.x + p1.x) / 2;
        const midY = (p0.y + p1.y) / 2;
        dragRef.current = null;
        pinchRef.current = {
          distance: Math.max(dist, 1),
          midX,
          midY,
          startZoom: view.zoom,
          startLon: view.centerLon,
          startMercY: latToMercY(view.centerLat),
        };
      }
      return;
    }

    if (activePointersRef.current.size === 1) {
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startLon: view.centerLon,
        startMercY: latToMercY(view.centerLat),
        moved: false,
      };
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (pinchRef.current && activePointersRef.current.size >= 2) {
      const [p0, p1] = Array.from(activePointersRef.current.values());
      if (!p0 || !p1) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const dist = Math.max(Math.hypot(p1.x - p0.x, p1.y - p0.y), 1);
      const midX = (p0.x + p1.x) / 2;
      const midY = (p0.y + p1.y) / 2;
      const pinch = pinchRef.current;

      const scaleFactor = dist / pinch.distance;
      const nextZoom = clampZoom(pinch.startZoom * scaleFactor);

      const startView: ViewState = {
        centerLon: pinch.startLon,
        centerLat: clampLat(mercYToLat(pinch.startMercY)),
        zoom: pinch.startZoom,
      };
      const anchorGeo = unprojectPoint(
        pinch.midX - rect.left,
        pinch.midY - rect.top,
        startView,
        canvasSize.w,
        canvasSize.h,
      );
      const nextScale = getMercatorScale(
        { centerLon: 0, centerLat: 0, zoom: nextZoom },
        canvasSize.w,
      );
      const dxMid = midX - rect.left - canvasSize.w / 2;
      const dyMid = midY - rect.top - canvasSize.h / 2;
      const nextLon = wrapLon(anchorGeo.lon - (dxMid / nextScale) * (180 / Math.PI));
      const nextMercY = latToMercY(anchorGeo.lat) + dyMid / nextScale;

      setView({
        centerLon: nextLon,
        centerLat: clampLat(mercYToLat(nextMercY)),
        zoom: nextZoom,
      });
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        dragRef.current.moved = true;
      }
      if (dragRef.current.moved) {
        const scale = getMercatorScale(view, canvasSize.w);
        const nextLon = wrapLon(dragRef.current.startLon - (dx / scale) * (180 / Math.PI));
        const nextMercY = dragRef.current.startMercY + dy / scale;
        setView((prev) => ({
          ...prev,
          centerLon: nextLon,
          centerLat: clampLat(mercYToLat(nextMercY)),
        }));
      }
      return;
    }

    const hit = findClusterAt(mx, my);
    setHoveredClusterId(hit?.id ?? null);

    if (hoverRafRef.current === null) {
      hoverRafRef.current = requestAnimationFrame(() => {
        hoverRafRef.current = null;
        const geo = unprojectPoint(mx, my, view, canvasSize.w, canvasSize.h);
        const cName = findCountryAtLonLat(geo.lon, geo.lat);
        setHoveredCountry((prev) => (prev === cName ? prev : cName));
      });
    }
  };

  const focusCountryFeature = useCallback(
    (feat: CountryGeoFeature) => {
      if (!feat.iso2) return;
      const [minLon, minLat, maxLon, maxLat] = feat.bbox;
      const override = getCountryCentroidByCode(feat.iso2, feat.name);
      const centerLon = override ? override[0] : (minLon + maxLon) / 2;
      const centerLat = override ? override[1] : (minLat + maxLat) / 2;
      const lonSpan = Math.max(4, Math.min(90, maxLon - minLon));
      const idealZoom = Math.max(3.2, Math.min(7.0, 220 / lonSpan));
      setSelectedCountry({ code: feat.iso2, name: feat.name });
      setSearchQuery("");
      setDebouncedQuery("");
      setSelectedClusterId(null);
      setView({ centerLon, centerLat: clampLat(centerLat), zoom: idealZoom });
    },
    [],
  );

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (pinchRef.current) {
      if (activePointersRef.current.size < 2) {
        pinchRef.current = null;
      }
      dragRef.current = null;
      return;
    }
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag || drag.moved) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const hit = findClusterAt(mx, my);
    if (hit) {
      setSelectedClusterId(hit.id);
      return;
    }

    const geo = unprojectPoint(mx, my, view, canvasSize.w, canvasSize.h);
    const country = findCountryFeatureAtLonLat(geo.lon, geo.lat);
    if (country && country.iso2 && country.iso2 !== selectedCountry?.code) {
      focusCountryFeature(country);
      return;
    }
    setSelectedClusterId(null);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const hit = findClusterAt(mx, my);
    if (hit && hit.stations.length > 1) {
      setView((prev) => ({
        centerLon: hit.lon,
        centerLat: clampLat(hit.lat),
        zoom: clampZoom(prev.zoom * 1.8),
      }));
      setSelectedClusterId(null);
      return;
    }
    handleZoomBy(1.6);
  };

  const handleZoomBy = (factor: number) => {
    setView((prev) => ({ ...prev, zoom: clampZoom(prev.zoom * factor) }));
  };

  const handlePickRandomPoint = () => {
    if (plottedStations.length === 0) return;
    const picked = plottedStations[Math.floor(Math.random() * plottedStations.length)];
    if (!picked) return;
    setView({
      centerLon: picked.lon,
      centerLat: picked.lat,
      zoom: Math.max(view.zoom, 4.2),
    });
    onPreviewStation(picked.station.streamUrl);
    onSelectStation(picked.station);
  };

  const handleTogglePreview = (url: string) => {
    if (previewUrl === url) {
      onStopPreview();
    } else {
      onPreviewStation(url);
    }
  };

  const handlePickGenre = (tag: string) => {
    setActiveTag(tag);
    setGenreMenuOpen(false);
    setGenreFilter("");
  };

  const filteredDynamicTags = useMemo(() => {
    const needle = genreFilter.trim().toLowerCase();
    if (!needle) return dynamicTags;
    return dynamicTags.filter((t) => t.name.toLowerCase().includes(needle));
  }, [dynamicTags, genreFilter]);

  const drawerStations = useMemo(() => {
    if (activeCluster) return activeCluster.stations;
    if (debouncedQuery) return rawStations.slice(0, 60);
    return viewportStations.slice(0, 40);
  }, [activeCluster, debouncedQuery, rawStations, viewportStations]);

  return (
    <div
      className={`holo-radio-map-shell holo-radio-map-shell--${dockSide}`}
      role="dialog"
      aria-label="Hologramowa mapa stacji radiowych"
    >
      {dockSide !== "fullscreen" && (
        <div
          className={`holo-radio-map-beam holo-radio-map-beam--${dockSide}`}
          aria-hidden="true"
        />
      )}

      <div className="holo-radio-map-panel">
        <span className="hud-vox-holo-corner hud-vox-holo-corner--tl" aria-hidden="true" />
        <span className="hud-vox-holo-corner hud-vox-holo-corner--tr" aria-hidden="true" />
        <span className="hud-vox-holo-corner hud-vox-holo-corner--bl" aria-hidden="true" />
        <span className="hud-vox-holo-corner hud-vox-holo-corner--br" aria-hidden="true" />
        <div className="holo-radio-map-scanlines" aria-hidden="true" />

        {/* Header */}
        <div className="holo-radio-map-header">
          <div className="holo-radio-map-title">
            <RadioSignalIcon size={12} />
            <span>
              {mode === "live-channel"
                ? `RADIO-MAPA // LIVE · ${plottedStations.length} STACJI`
                : `RADIO-MAPA // ${plottedStations.length} STACJI`}
            </span>
            {hoveredCountry && (
              <span className="holo-radio-map-sector">· {hoveredCountry}</span>
            )}
          </div>
          <div className="holo-radio-map-actions">
            <button
              type="button"
              className="holo-radio-map-btn"
              onClick={handlePickRandomPoint}
              disabled={plottedStations.length === 0}
              title="Wylosuj stację na mapie i włącz odsłuch"
            >
              ⟳ Losuj
            </button>
            <button
              type="button"
              className="holo-radio-map-btn holo-radio-map-btn--close"
              onClick={onClose}
              aria-label="Zamknij mapę hologramową"
            >
              ×
            </button>
          </div>
        </div>

        {/* Search + Dynamic Genre selector */}
        <div className="holo-radio-map-controls">
          <div className="holo-radio-map-search-wrap">
            <input
              type="text"
              className="holo-radio-map-search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Szukaj stacji na mapie (np. Kaszëbë, Kaaos, jazz)..."
            />
            {searchQuery && (
              <button
                type="button"
                className="holo-radio-map-search-clear"
                onClick={() => setSearchQuery("")}
                aria-label="Wyczyść"
              >
                ×
              </button>
            )}
          </div>

          <div className="holo-radio-map-genre-dropdown-wrap">
            <button
              type="button"
              className={`holo-radio-map-btn${activeTag ? " is-live" : ""}`}
              onClick={() => setGenreMenuOpen((v) => !v)}
              aria-expanded={genreMenuOpen}
            >
              Gatunek: {activeTag || "Wszystkie"} ▾
            </button>

            {genreMenuOpen && (
              <div className="holo-radio-map-popover">
                <input
                  type="text"
                  className="holo-radio-map-search"
                  value={genreFilter}
                  onChange={(e) => setGenreFilter(e.target.value)}
                  placeholder="Filtruj gatunki..."
                  autoFocus
                />
                <div className="holo-radio-map-popover-list hw-lcd-scroll">
                  <button
                    type="button"
                    className={`holo-radio-map-popover-item${!activeTag ? " is-active" : ""}`}
                    onClick={() => handlePickGenre("")}
                  >
                    <span>Wszystkie</span>
                  </button>
                  {filteredDynamicTags.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      className={`holo-radio-map-popover-item${activeTag === t.name ? " is-active" : ""}`}
                      onClick={() => handlePickGenre(t.name)}
                    >
                      <span>{t.name}</span>
                      <span className="holo-radio-map-popover-count">{t.stationCount}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Clean quick genre pills (fit neatly without horizontal scrollbar) */}
        <div className="holo-radio-map-tags">
          {selectedCountry && (
            <button
              type="button"
              className="holo-radio-map-tag is-country"
              onClick={() => setSelectedCountry(null)}
              title="Wróć do mapy świata"
            >
              Kraj: {selectedCountry.name} ({selectedCountry.code}) ×
            </button>
          )}
          {DEFAULT_QUICK_TAGS.map((item) => {
            const isActive = activeTag === item.tag;
            return (
              <button
                key={item.tag || "all"}
                type="button"
                className={`holo-radio-map-tag${isActive ? " is-active" : ""}`}
                onClick={() => handlePickGenre(item.tag)}
              >
                {item.label}
              </button>
            );
          })}
          {activeTag && !DEFAULT_QUICK_TAGS.some((t) => t.tag === activeTag) && (
            <button
              type="button"
              className="holo-radio-map-tag is-active"
              onClick={() => handlePickGenre("")}
              title="Usuń filtr gatunku"
            >
              {activeTag} ×
            </button>
          )}
        </div>

        {/* Interactive Mercator canvas map */}
        <div ref={containerRef} className="holo-radio-map-canvas-wrap">
          <canvas
            ref={canvasRef}
            className="holo-radio-map-canvas"
            style={{
              width: canvasSize.w,
              height: canvasSize.h,
              cursor: hoveredClusterId ? "pointer" : "grab",
              touchAction: "none",
            }}
            onWheel={handleWheel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
          />

          <div className="holo-radio-map-zoom">
            <button type="button" onClick={() => handleZoomBy(1.45)} aria-label="Przybliż">
              +
            </button>
            <button type="button" onClick={() => handleZoomBy(0.68)} aria-label="Oddal">
              −
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedCountry(null);
                setView(EUROPE_VIEW);
              }}
              title="Wycentruj Europę (wszystkie kraje)"
            >
              EU
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedCountry(null);
                setView(WORLD_VIEW);
              }}
              title="Pokaż cały świat"
            >
              🌐
            </button>
          </div>

          {loading && (
            <div className="holo-radio-map-status">
              {debouncedQuery
                ? `Szukam "${debouncedQuery}"...`
                : selectedCountry
                  ? `Ładuję stacje: ${selectedCountry.name}...`
                  : `Skanowanie eteru (do ${GEO_FETCH_LIMIT} stacji)...`}
            </div>
          )}
          {!loading && error && (
            <div className="holo-radio-map-status is-error">{error}</div>
          )}
        </div>

        {/* Taller bottom station tray */}
        <div className="holo-radio-map-tray">
          <div className="holo-radio-map-tray-head">
            <span>
              {activeCluster
                ? `PUNKT: ${activeCluster.lat.toFixed(2)}°, ${activeCluster.lon.toFixed(2)}° (${activeCluster.stations.length} stacji)`
                : debouncedQuery
                  ? `WYNIKI DLA "${debouncedQuery.toUpperCase()}" (${rawStations.length})`
                  : selectedCountry
                    ? `${selectedCountry.name.toUpperCase()} (${rawStations.length} STACJI · Z GRUPĄ BEZ GPS)`
                    : `WIDOCZNE NA MAPIE (${viewportStations.length} · POKAZANO ${drawerStations.length})`}
            </span>
            {activeCluster && (
              <button
                type="button"
                className="holo-radio-map-link"
                onClick={() => setSelectedClusterId(null)}
              >
                Pokaż widoczne
              </button>
            )}
          </div>
          <div className="holo-radio-map-list hw-lcd-scroll">
            {drawerStations.length === 0 ? (
              <div className="holo-radio-map-empty">
                {loading
                  ? "Ładowanie stacji..."
                  : "Brak stacji w tym obszarze lub dla podanego filtra."}
              </div>
            ) : (
              drawerStations.map((st) => {
                const isSelected = selectedStationUrl === st.streamUrl;
                const isPreviewing = previewUrl === st.streamUrl;
                return (
                  <div
                    key={`${st.stationUuid ?? st.streamUrl}-${st.name}`}
                    className={`holo-radio-map-row${isSelected ? " is-selected" : ""}`}
                  >
                    <div className="holo-radio-map-row-meta">
                      <div className="holo-radio-map-row-name">{st.name}</div>
                      <div className="holo-radio-map-row-sub">
                        {[
                          st.countryCode,
                          st.codec,
                          st.bitrate ? `${st.bitrate}k` : null,
                          st.tags.slice(0, 3).join(", "),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <div className="holo-radio-map-row-actions">
                      <button
                        type="button"
                        className={`holo-radio-map-btn${isPreviewing ? " is-live" : ""}`}
                        onClick={() => handleTogglePreview(st.streamUrl)}
                        aria-label={isPreviewing ? "Zatrzymaj podgląd" : "Odsłuchaj stację"}
                      >
                        {isPreviewing ? (
                          previewStatus === "connecting" || previewStatus === "buffering" ? (
                            "..."
                          ) : (
                            <StopIcon size={8} />
                          )
                        ) : (
                          <PlayIcon size={8} />
                        )}
                      </button>
                      <button
                        type="button"
                        className="holo-radio-map-btn holo-radio-map-btn--select"
                        onClick={() => onSelectStation(st)}
                      >
                        {mode === "live-channel"
                          ? isSelected
                            ? "Gra teraz"
                            : "Graj"
                          : isSelected
                            ? "Wybrano"
                            : "Wybierz"}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
