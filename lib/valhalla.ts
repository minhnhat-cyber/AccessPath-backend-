type Point = { lat: number; lng: number };
type Maneuver = { instruction?: string; begin_shape_index?: number; length?: number; type?: number };
const TURN_TYPES: Record<number, string> = {
  1: "DEPART", 2: "DEPART", 3: "DEPART", 4: "DESTINATION", 5: "DESTINATION", 6: "DESTINATION",
  9: "TURN_SLIGHT_RIGHT", 10: "TURN_RIGHT", 14: "TURN_SHARP_LEFT", 15: "TURN_LEFT", 16: "TURN_SLIGHT_LEFT"
};
let lastDemoRequest = 0;

function decodeShape(shape: string): Point[] {
  const path: Point[] = [];
  let cursor = 0, lat = 0, lng = 0;
  const delta = () => {
    let value = 0, shift = 0;
    while (cursor < shape.length && shift <= 30) {
      const chunk = shape.charCodeAt(cursor++) - 63;
      if (chunk < 0 || chunk > 63) break;
      value |= (chunk & 31) << shift;
      if (chunk < 32) return value & 1 ? ~(value >>> 1) : value >>> 1;
      shift += 5;
    }
    throw new Error("Invalid Valhalla geometry");
  };
  while (cursor < shape.length) {
    lat += delta();
    lng += delta();
    if (Math.abs(lat) > 90_000_000 || Math.abs(lng) > 180_000_000) throw new Error("Invalid Valhalla coordinates");
    path.push({ lat: lat / 1_000_000, lng: lng / 1_000_000 });
  }
  return path;
}

export async function fetchValhallaRoutes(origin: Point, destination: Point, profile: "foot" | "blind" | "wheelchair", signal: AbortSignal) {
  const publicDemo = "https://valhalla1.openstreetmap.de/route";
  const endpoint = process.env.VALHALLA_ROUTE_URL?.trim() || publicDemo;
  if (endpoint === publicDemo) {
    if (Date.now() - lastDemoRequest < 1000) throw new Error("Valhalla demo rate limited");
    lastDemoRequest = Date.now();
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Id": "AccessPath-local-demo" },
    body: JSON.stringify({
      locations: [origin, destination].map(({ lat, lng }) => ({ lat, lon: lng })),
      costing: "pedestrian", costing_options: { pedestrian: { type: profile } },
      units: "kilometers", language: "en-US"
    }),
    signal
  });
  if (!response.ok) throw new Error(`Valhalla HTTP ${response.status}`);
  const { trip }: { trip?: { summary: { length: number; time: number };
    legs: { shape: string; maneuvers?: Maneuver[] }[] } } = await response.json();
  if (!trip || !Number.isFinite(trip.summary.length) || !Number.isFinite(trip.summary.time)) throw new Error("Invalid Valhalla response");
  const legs = trip.legs.map((leg) => ({ ...leg, path: decodeShape(leg.shape) }));
  const path = legs.flatMap((leg, index) => index === 0 ? leg.path : leg.path.slice(1));
  if (path.length < 2) return [];
  const steps = legs.flatMap(({ path, maneuvers }) => (maneuvers ?? []).flatMap((step) => {
    const point = path[step.begin_shape_index ?? -1];
    return step.instruction && point ? [{
      instruction: step.instruction, point, distanceMeters: (step.length ?? 0) * 1000,
      maneuver: TURN_TYPES[step.type ?? -1]
    }] : [];
  }));
  return [{
    source: "valhalla" as const,
    distanceMeters: trip.summary.length * 1000, durationSeconds: trip.summary.time,
    path, steps, instructions: steps.map(({ instruction }) => instruction), warnings: []
  }];
}
