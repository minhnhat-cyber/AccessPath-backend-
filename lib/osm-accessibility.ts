export const OSM_CAMPUSES = {
  huamak: [13.7556, 100.6258],
  suvarnabhumi: [13.6122, 100.8371],
} as const;
export type OsmCampus = keyof typeof OSM_CAMPUSES;
export type Bbox = [number, number, number, number]; // [south, west, north, east]
const MAX_BBOX_SPAN_DEG = 0.5;

export function parseThailandBbox(raw: string | null): Bbox | null {
  if (!raw) return null;
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [south, west, north, east] = parts;
  if (south < 5 || north > 21 || west < 97 || east > 106) return null;
  if (south >= north || west >= east) return null;
  if (north - south > MAX_BBOX_SPAN_DEG || east - west > MAX_BBOX_SPAN_DEG) return null;
  return [south, west, north, east];
}
type Layer = "access" | "paths";
const accessKeys = ["wheelchair", "ramp:wheelchair", "ramp", "kerb", "kerb:height", "incline", "tactile_paving", "traffic_signals:sound"];
const tagKeys = ["highway", ...accessKeys, "width", "surface", "smoothness", "lit", "covered", "sidewalk", "footway", "crossing", "step_count", "foot", "access", "bridge", "tunnel", "layer", "area"];
const pathTypes = new Set(["steps", "footway", "path", "pedestrian", "crossing"]);
type Point = [number, number];
export type OsmFeature = {
  id: string; name: string; coords: Point; geometry?: Point[]; tags: Record<string, string>;
};
type Element = {
  type?: string; id?: number; lat?: number; lon?: number; center?: { lat: number; lon: number };
  tags?: Record<string, unknown>; geometry?: { lat?: number; lon?: number }[];
  members?: { lat?: number; lon?: number; geometry?: { lat?: number; lon?: number }[] }[];
};
type Feed = { elements?: Element[]; remark?: string; osm3s?: { timestamp_osm_base?: string } };

export function osmQuery(campus: OsmCampus, layer: Layer = "access") {
  const [lat, lon] = OSM_CAMPUSES[campus];
  // Fixed campus areas only: no arbitrary user queries or device coordinates.
  const box = [lat - 0.01, lon - 0.01, lat + 0.01, lon + 0.01].join(",");
  if (layer === "paths") return `[out:json][timeout:15][maxsize:16777216];(
    way["highway"~"^(footway|path|pedestrian|steps)$"]["area"!="yes"](${box});
    node["highway"="crossing"](${box});
    way["highway"]["sidewalk"](${box});
  );out body geom(${box}) 301;`;
  return `[out:json][timeout:15][maxsize:16777216];(\n${[
    '["highway"="steps"]', ...accessKeys.map((key) => `["${key}"]`)
  ].map((filter) => `nwr${filter}(${box});`).join("\n")}\n);out body geom(${box}) 301;`;
}

function point(lat: unknown, lon: unknown): Point | undefined {
  return typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon)
    && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : undefined;
}

export function normalizeOsm(feed: Feed, layer: Layer = "access") {
  if (feed.remark || !Array.isArray(feed.elements)) throw new Error("Incomplete Overpass response");
  const seen = new Set<string>();
  const features: OsmFeature[] = [];
  for (const item of feed.elements.slice(0, 300)) {
    if (!["node", "way", "relation"].includes(item.type ?? "") || !Number.isSafeInteger(item.id) || item.id! <= 0) continue;
    const id = `${item.type}/${item.id}`;
    if (seen.has(id)) continue;
    const rawGeometry = item.type === "way" && Array.isArray(item.geometry) ? item.geometry : [];
    const middle = rawGeometry[Math.floor(rawGeometry.length / 2)];
    const representative = point(middle?.lat, middle?.lon)
      ?? rawGeometry.map((p) => point(p.lat, p.lon)).find((p) => p !== undefined);
    const memberPoint = item.type === "relation" ? item.members?.map((m) => {
      const p = m.geometry?.find((p) => point(p.lat, p.lon));
      return point(m.lat, m.lon) ?? point(p?.lat, p?.lon);
    }).find((p) => p !== undefined) : undefined;
    // A point on the way/member is a marker location, not an accessible entrance.
    const coords = point(item.lat, item.lon) ?? point(item.center?.lat, item.center?.lon)
      ?? representative ?? memberPoint;
    if (!coords) continue;
    const tags: Record<string, string> = {};
    for (const key of tagKeys) {
      const value = item.tags?.[key];
      if (typeof value === "string" && value.trim()) tags[key] = value.slice(0, 200);
    }
    if (layer === "access" && tags.highway !== "steps" && !accessKeys.some(key => tags[key])) continue;
    if (layer === "paths" && (tags.area === "yes" || (!pathTypes.has(tags.highway) && !tags.sidewalk))) continue;
    const geometry = rawGeometry.length <= 1000 ? rawGeometry.map((p) => point(p.lat, p.lon)) : [];
    const name = item.tags?.["name:en"] ?? item.tags?.name;
    features.push({ id, coords, tags,
      name: typeof name === "string" ? name.slice(0, 200) : tags.highway === "steps" ? "Steps"
        : tags.highway || "Mapped accessibility information",
      ...(geometry.length > 1 && geometry.every((p) => p !== undefined) ? { geometry: geometry as Point[] } : {}),
    });
    seen.add(id);
  }
  return { features, truncated: feed.elements.length > 300,
    dataTimestamp: typeof feed.osm3s?.timestamp_osm_base === "string" ? feed.osm3s.timestamp_osm_base : null };
}

// Two campuses x two layers, shared in-flight requests and failure cooldown.
export function createOsmLoader(fetcher: typeof fetch = fetch, now = Date.now) {
  const cache = new Map<string, { until: number; result: Promise<ReturnType<typeof normalizeOsm> & { fetchedAt: string }> }>();
  return (campus: OsmCampus, layer: Layer = "access") => {
    const key = campus + "/" + layer;
    const existing = cache.get(key);
    if (existing && existing.until > now()) return existing.result;
    const result = (async () => {
      const response = await fetcher("https://overpass-api.de/api/interpreter", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body: new URLSearchParams({ data: osmQuery(campus, layer) }),
        signal: AbortSignal.timeout(20_000), cache: "no-store",
      });
      if (!response.ok) throw new Error("Overpass unavailable");
      return { ...normalizeOsm(await response.json(), layer), layer, fetchedAt: new Date(now()).toISOString() };
    })();
    const entry = { until: now() + 30 * 60_000, result };
    cache.set(key, entry);
    void result.catch(() => { entry.until = now() + 60_000; });
    return result;
  };
}

export const loadOsmAccessibility = createOsmLoader();
