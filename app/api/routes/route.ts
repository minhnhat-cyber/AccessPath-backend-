import { createHash, timingSafeEqual } from "node:crypto";
import { fetchValhallaRoutes } from "../../../lib/valhalla";

type Point = { lat: number; lng: number };
type Coordinates = [longitude: number, latitude: number];
type Step = { instruction: string; point: Point; distanceMeters: number; maneuver?: string };
const ORS_MANEUVERS: Record<number, string> = {
  0: "TURN_LEFT", 1: "TURN_RIGHT", 4: "TURN_SLIGHT_LEFT", 5: "TURN_SLIGHT_RIGHT", 10: "DESTINATION", 11: "DEPART"
};
type Candidate = {
  source: "google" | "ors" | "valhalla";
  distanceMeters: number;
  durationSeconds: number;
  path: Point[];
  instructions: string[];
  steps: Step[];
  warnings: string[];
};

type GoogleResponse = {
  routes?: {
    distanceMeters?: number;
    duration: string;
    polyline: { geoJsonLinestring: { coordinates: Coordinates[] } };
    legs?: { steps?: {
      navigationInstruction?: { instructions?: string; maneuver?: string };
      startLocation?: { latLng?: { latitude?: number; longitude?: number } };
      distanceMeters?: number;
    }[] }[];
    warnings?: string[];
  }[];
};

type OrsResponse = {
  features: {
    geometry: { coordinates: Coordinates[] };
    properties: {
      summary: { distance: number; duration: number };
      segments?: { steps: { instruction: string; distance: number; way_points: number[]; type: number }[] }[];
      warnings?: { message: string }[];
    };
  }[];
};

function isPoint(value: unknown): value is Point {
  if (typeof value !== "object" || value === null) return false;
  const { lat, lng } = value as Partial<Point>;
  return typeof lat === "number" && Number.isFinite(lat) && Math.abs(lat) <= 90
    && typeof lng === "number" && Number.isFinite(lng) && Math.abs(lng) <= 180;
}

function pathFromCoordinates(coordinates: Coordinates[]): Point[] {
  const path = coordinates.map(([lng, lat]) => ({ lat, lng }));
  if (path.length < 2 || !path.every(isPoint)) throw new Error("Invalid route coordinates");
  return path;
}

async function fetchGoogleRoutes(key: string, origin: Point, destination: Point, signal: AbortSignal): Promise<Candidate[]> {
  const waypoint = ({ lat, lng }: Point) => ({ location: { latLng: { latitude: lat, longitude: lng } } });
  const response = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "routes.distanceMeters,routes.duration,routes.polyline.geoJsonLinestring,routes.legs.steps.navigationInstruction,routes.legs.steps.startLocation,routes.legs.steps.distanceMeters,routes.warnings"
    },
    body: JSON.stringify({
      origin: waypoint(origin),
      destination: waypoint(destination),
      travelMode: "WALK",
      languageCode: "en",
      regionCode: "th",
      computeAlternativeRoutes: true,
      polylineQuality: "HIGH_QUALITY",
      polylineEncoding: "GEO_JSON_LINESTRING"
    }),
    signal
  });
  if (!response.ok) throw new Error(`Google Routes HTTP ${response.status}`);
  const data: GoogleResponse = await response.json();
  return (data.routes ?? []).map((route) => ({
    source: "google",
    distanceMeters: route.distanceMeters ?? 0,
    durationSeconds: Number(route.duration.replace(/s$/, "")),
    path: pathFromCoordinates(route.polyline.geoJsonLinestring.coordinates),
    instructions: (route.legs ?? []).flatMap((leg) =>
      (leg.steps ?? []).map((step) => step.navigationInstruction?.instructions ?? "").filter(Boolean)),
    steps: (route.legs ?? []).flatMap((leg) => (leg.steps ?? []).flatMap((step) => {
      const instruction = step.navigationInstruction?.instructions;
      const latLng = step.startLocation?.latLng;
      if (!instruction || !latLng) return [];
      const point = { lat: latLng.latitude ?? 0, lng: latLng.longitude ?? 0 };
      return isPoint(point) ? [{ instruction, point, distanceMeters: step.distanceMeters ?? 0,
        maneuver: step.navigationInstruction?.maneuver }] : [];
    })),
    warnings: route.warnings ?? []
  }));
}

async function fetchOrsRoutes(key: string, origin: Point, destination: Point, wheelchair: boolean, avoid: Point[], signal: AbortSignal): Promise<Candidate[]> {
  const profile = wheelchair ? "wheelchair" : "foot-walking";
  const polygons = avoid.map(({ lat, lng }) => {
    const latitudeDelta = 15 / 111_320;
    const longitudeDelta = latitudeDelta / Math.max(0.01, Math.cos(lat * Math.PI / 180));
    return [[
      [lng - longitudeDelta, lat - latitudeDelta], [lng + longitudeDelta, lat - latitudeDelta],
      [lng + longitudeDelta, lat + latitudeDelta], [lng - longitudeDelta, lat + latitudeDelta],
      [lng - longitudeDelta, lat - latitudeDelta]
    ]];
  });
  const response = await fetch(`https://api.heigit.org/openrouteservice/v2/directions/${profile}/geojson`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: key },
    body: JSON.stringify({
      coordinates: [[origin.lng, origin.lat], [destination.lng, destination.lat]],
      units: "m",
      instructions: true,
      ...(polygons.length ? { options: { avoid_polygons: { type: "MultiPolygon", coordinates: polygons } } } : {})
    }),
    signal
  });
  if (response.status === 404) {
    const data: { error?: { code?: number } } = await response.json();
    if (data.error?.code === 2009 || data.error?.code === 2010) return [];
  }
  if (!response.ok) throw new Error(`openrouteservice HTTP ${response.status}`);
  const data: OrsResponse = await response.json();
  return data.features.map(({ geometry, properties }) => {
    const path = pathFromCoordinates(geometry.coordinates);
    return {
      source: "ors",
      distanceMeters: properties.summary.distance,
      durationSeconds: properties.summary.duration,
      path,
      instructions: (properties.segments ?? []).flatMap((segment) => segment.steps.map((step) => step.instruction)),
      steps: (properties.segments ?? []).flatMap((segment) => segment.steps.flatMap((step) => {
        const point = path[step.way_points?.[0]];
        return point ? [{ instruction: step.instruction, point, distanceMeters: step.distance,
          maneuver: ORS_MANEUVERS[step.type] }] : [];
      })),
      warnings: (properties.warnings ?? []).map((warning) => warning.message)
    };
  });
}

export async function POST(request: Request) {
  const noStore = { "Cache-Control": "no-store" };
  const token = process.env.AI_ANALYZE_TOKEN?.trim();
  if (!token) return Response.json({ error: "Routing is unavailable" }, { status: 503, headers: noStore });

  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${token}`))) {
    return Response.json({ error: "Authentication required" }, {
      status: 401,
      headers: { ...noStore, "WWW-Authenticate": "Bearer" }
    });
  }

  let body: { origin?: unknown; destination?: unknown; wheelchair?: unknown; avoid?: unknown; comparison?: unknown } | null;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400, headers: noStore });
  }
  if (!isPoint(body?.origin) || !isPoint(body?.destination)
    || (body.wheelchair !== undefined && typeof body.wheelchair !== "boolean")) {
    return Response.json({ error: "Provide origin and destination coordinates and an optional wheelchair boolean" }, { status: 400, headers: noStore });
  }
  const avoid = body.avoid ?? [];
  if (!Array.isArray(avoid) || avoid.length > 30 || !avoid.every(isPoint)) {
    return Response.json({ error: "Provide up to 30 obstacle coordinates to avoid" }, { status: 400, headers: noStore });
  }
  const comparison = body.comparison;
  if (comparison !== undefined && comparison !== "foot" && comparison !== "blind" && comparison !== "wheelchair") {
    return Response.json({ error: "Invalid Valhalla comparison profile" }, { status: 400, headers: noStore });
  }
  const timeout = AbortSignal.timeout(12_000);
  const signal = AbortSignal.any([timeout, request.signal]);
  if (comparison) {
    const experimentalHeaders = { ...noStore, "X-AccessPath-Feature-Tier": "experimental" };
    try {
      const routes = await fetchValhallaRoutes(body.origin, body.destination, comparison, signal);
      return Response.json({ routes, unavailableProviders: [] }, { headers: experimentalHeaders });
    } catch {
      return Response.json({ routes: [], unavailableProviders: ["valhalla"] }, {
        status: timeout.aborted ? 504 : 502, headers: experimentalHeaders
      });
    }
  }

  const googleKey = avoid.length ? undefined : process.env.GOOGLE_MAPS_DEMO_API?.trim();
  const orsKey = process.env.OPEN_ROUTE_SERVICE?.trim();
  if (!googleKey && !orsKey) return Response.json({ error: "No routing providers configured" }, { status: 503, headers: noStore });

  const providers = [
    { name: "google", result: googleKey && fetchGoogleRoutes(googleKey, body.origin, body.destination, signal) },
    { name: "ors", result: orsKey && fetchOrsRoutes(orsKey, body.origin, body.destination, body.wheelchair === true, avoid, signal) }
  ];
  const results = await Promise.allSettled(providers.map(({ result }) => result || null));
  const routes: Candidate[] = [];
  const unavailableProviders: string[] = [];
  let successfulProviders = 0;
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      unavailableProviders.push(providers[index].name);
    } else if (result.value !== null) {
      successfulProviders++;
      routes.push(...result.value);
    }
  });

  const status = successfulProviders ? 200 : timeout.aborted ? 504 : 502;
  return Response.json({ routes, unavailableProviders }, { status, headers: noStore });
}
