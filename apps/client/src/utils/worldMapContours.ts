import { feature } from "topojson-client";
import countriesTopology from "world-atlas/countries-50m.json";

export type LonLatPoint = readonly [lon: number, lat: number];
export type GeoRing = readonly LonLatPoint[];

export interface CountryGeoFeature {
  id: string;
  iso2: string | null;
  name: string;
  rings: readonly GeoRing[];
  bbox: readonly [minLon: number, minLat: number, maxLon: number, maxLat: number];
  centroid: readonly [lon: number, lat: number];
}

interface RawCountryProps {
  name?: string;
}

interface GeoFeatureCollection {
  type: "FeatureCollection";
  features: Array<{
    id?: string | number;
    properties?: RawCountryProps | null;
    geometry: {
      type: "Polygon" | "MultiPolygon";
      coordinates: unknown;
    } | null;
  }>;
}

// ISO 3166-1 alpha-2 -> ISO 3166-1 numeric ID (matching world-atlas feature.id)
const ISO2_TO_NUMERIC: Readonly<Record<string, string>> = {
  AF: "004", AL: "008", DZ: "012", AO: "024", AR: "032", AM: "051", AU: "036",
  AT: "040", AZ: "031", BD: "050", BY: "112", BE: "056", BO: "068", BA: "070",
  BR: "076", BG: "100", KH: "116", CM: "120", CA: "124", CL: "152", CN: "156",
  CO: "170", CR: "188", HR: "191", CU: "192", CY: "196", CZ: "203", DK: "208",
  DO: "214", EC: "218", EG: "818", EE: "233", ET: "231", FI: "246", FR: "250",
  GE: "268", DE: "276", GH: "288", GR: "300", GT: "320", HK: "344", HU: "348",
  IS: "352", IN: "356", ID: "360", IR: "364", IQ: "368", IE: "372", IL: "376",
  IT: "380", JM: "388", JP: "392", JO: "400", KZ: "398", KE: "404", KR: "410",
  LV: "428", LB: "422", LT: "440", LU: "442", MY: "458", MX: "484", MD: "498",
  MN: "496", ME: "499", MA: "504", NP: "524", NL: "528", NZ: "554", NG: "566",
  MK: "807", NO: "578", PK: "586", PA: "591", PY: "600", PE: "604", PH: "608",
  PL: "616", PT: "620", PR: "630", RO: "642", RU: "643", SA: "682", RS: "688",
  SG: "702", SK: "703", SI: "705", ZA: "710", ES: "724", LK: "144", SE: "752",
  CH: "756", TW: "158", TH: "764", TN: "788", TR: "792", UA: "804", AE: "784",
  GB: "826", UK: "826", US: "840", UY: "858", UZ: "860", VE: "862", VN: "704",
  ZW: "716",
};

const NUMERIC_TO_ISO2: Readonly<Record<string, string>> = (() => {
  const rev: Record<string, string> = {};
  for (const [iso2, num] of Object.entries(ISO2_TO_NUMERIC)) {
    if (iso2 === "UK") continue; // Prefer GB over UK alias
    rev[num] = iso2;
  }
  return rev;
})();

// Override centroids for countries whose geometric mainland center is best placed near population/capital
const CENTROID_OVERRIDES: Readonly<Record<string, readonly [number, number]>> = {
  PL: [19.4, 52.1],
  FR: [2.4, 46.6],
  NL: [5.3, 52.2],
  US: [-98.5, 39.8],
  RU: [45.0, 56.5],
  GB: [-1.5, 52.8],
  UK: [-1.5, 52.8],
  NO: [10.0, 61.5],
  FI: [25.7, 62.5],
  DK: [10.0, 56.0],
  CA: [-95.0, 54.0],
  AU: [134.0, -25.0],
  BR: [-51.0, -14.2],
  JP: [138.2, 36.2],
  ES: [-3.7, 40.4],
  PT: [-8.2, 39.6],
  IT: [12.5, 42.8],
  DE: [10.4, 51.1],
  SE: [15.5, 60.5],
};

let cachedCountries: readonly CountryGeoFeature[] | null = null;
let cachedById: Map<string, CountryGeoFeature> | null = null;
let cachedByName: Map<string, CountryGeoFeature> | null = null;

function computeRingStats(ring: readonly LonLatPoint[]): {
  areaAbs: number;
  cx: number;
  cy: number;
} {
  if (ring.length < 3) {
    const p = ring[0] ?? [0, 0];
    return { areaAbs: 0, cx: p[0], cy: p[1] };
  }
  let area2 = 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < ring.length; i++) {
    const p1 = ring[i]!;
    const p2 = ring[(i + 1) % ring.length]!;
    if (Math.abs(p2[0] - p1[0]) > 180) continue;
    const cross = p1[0] * p2[1] - p2[0] * p1[1];
    area2 += cross;
    sumX += (p1[0] + p2[0]) * cross;
    sumY += (p1[1] + p2[1]) * cross;
  }
  if (Math.abs(area2) < 1e-6) {
    let avgX = 0;
    let avgY = 0;
    for (const p of ring) {
      avgX += p[0];
      avgY += p[1];
    }
    return { areaAbs: 0, cx: avgX / ring.length, cy: avgY / ring.length };
  }
  return {
    areaAbs: Math.abs(area2) * 0.5,
    cx: sumX / (3 * area2),
    cy: sumY / (3 * area2),
  };
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function buildWorldCountries(): readonly CountryGeoFeature[] {
  const rawTopo = countriesTopology as unknown as {
    objects: { countries: Parameters<typeof feature>[1] };
  } & Parameters<typeof feature>[0];
  const fc = feature(
    rawTopo,
    rawTopo.objects.countries,
  ) as unknown as GeoFeatureCollection;

  const result: CountryGeoFeature[] = [];
  const byId = new Map<string, CountryGeoFeature>();
  const byName = new Map<string, CountryGeoFeature>();

  for (const feat of fc.features) {
    if (!feat.geometry) continue;
    const id = feat.id != null ? String(feat.id).padStart(3, "0") : "";
    const name = feat.properties?.name?.trim() || "";
    const rings: GeoRing[] = [];

    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    let bestArea = -1;
    let bestCentroid: readonly [number, number] = [0, 0];

    const processPolygon = (polyCoords: unknown) => {
      if (!Array.isArray(polyCoords)) return;
      // Outer ring is index 0
      const outer = polyCoords[0];
      if (!Array.isArray(outer) || outer.length < 3) return;
      const pts: LonLatPoint[] = [];
      for (const pair of outer) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const lon = Number(pair[0]);
        const lat = Number(pair[1]);
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        pts.push([lon, lat]);
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      if (pts.length >= 3) {
        rings.push(pts);
        const stats = computeRingStats(pts);
        if (stats.areaAbs > bestArea) {
          bestArea = stats.areaAbs;
          bestCentroid = [stats.cx, stats.cy];
        }
      }
    };

    if (feat.geometry.type === "Polygon") {
      processPolygon(feat.geometry.coordinates);
    } else if (feat.geometry.type === "MultiPolygon" && Array.isArray(feat.geometry.coordinates)) {
      for (const poly of feat.geometry.coordinates) {
        processPolygon(poly);
      }
    }

    if (rings.length === 0 || !Number.isFinite(minLon)) continue;

    const entry: CountryGeoFeature = {
      id,
      iso2: id ? (NUMERIC_TO_ISO2[id] ?? null) : null,
      name,
      rings,
      bbox: [minLon, minLat, maxLon, maxLat],
      centroid: bestCentroid,
    };
    result.push(entry);
    if (id) byId.set(id, entry);
    if (name) byName.set(normalizeName(name), entry);
  }

  cachedCountries = result;
  cachedById = byId;
  cachedByName = byName;
  return result;
}

export function getWorldCountries(): readonly CountryGeoFeature[] {
  if (!cachedCountries) {
    return buildWorldCountries();
  }
  return cachedCountries;
}

export function getCountryCentroidByCode(
  iso2: string | null | undefined,
  countryName?: string | null,
): readonly [number, number] | null {
  getWorldCountries();
  const code = (iso2 ?? "").trim().toUpperCase();
  if (code) {
    const override = CENTROID_OVERRIDES[code];
    if (override) return override;
    const numericId = ISO2_TO_NUMERIC[code];
    if (numericId) {
      const match = cachedById?.get(numericId);
      if (match) return match.centroid;
    }
  }
  if (countryName) {
    const norm = normalizeName(countryName);
    const exact = cachedByName?.get(norm);
    if (exact) return exact.centroid;
    if (cachedByName && norm.length >= 4) {
      for (const [k, v] of cachedByName.entries()) {
        if (k.includes(norm) || norm.includes(k)) {
          return v.centroid;
        }
      }
    }
  }
  return null;
}

function pointInRing(lon: number, lat: number, ring: readonly LonLatPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i]!;
    const pj = ring[j]!;
    if (Math.abs(pi[0] - pj[0]) > 180) continue;
    const intersect =
      pi[1] > lat !== pj[1] > lat &&
      lon < ((pj[0] - pi[0]) * (lat - pi[1])) / (pj[1] - pi[1] + 1e-12) + pi[0];
    if (intersect) inside = !inside;
  }
  return inside;
}

export function findCountryFeatureAtLonLat(
  lon: number,
  lat: number,
): CountryGeoFeature | null {
  const countries = getWorldCountries();
  for (const c of countries) {
    if (!c.name) continue;
    const [minLon, minLat, maxLon, maxLat] = c.bbox;
    if (lon < minLon || lon > maxLon || lat < minLat || lat > maxLat) continue;
    for (const ring of c.rings) {
      if (pointInRing(lon, lat, ring)) {
        return c;
      }
    }
  }
  return null;
}

export function findCountryAtLonLat(lon: number, lat: number): string | null {
  return findCountryFeatureAtLonLat(lon, lat)?.name ?? null;
}
