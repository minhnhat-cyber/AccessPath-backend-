import { createHash, timingSafeEqual } from "node:crypto";

const root = "https://publicapi.traffy.in.th/exchange-api";
const campusCenters = { huamak: [13.7556, 100.6258], suvarnabhumi: [13.6122, 100.8371] } as const;
const categories = new Map([
  ["ทางเท้า", "Sidewalk"], ["sidewalk", "Sidewalk"],
  ["สิ่งกีดขวาง", "Obstruction"], ["obstruction", "Obstruction"],
  ["น้ำท่วม", "Flooding"], ["flood", "Flooding"],
  ["ก่อสร้าง", "Construction"], ["construction", "Construction"]
]);
type Issue = { type?: string; type_reporter?: string; latitude?: number; longitude?: number;
  status?: string; status_latest?: string; timestamp_finished?: string | null };
type Area = { id: string; coords: [number, number]; label: string; count: number };

let auth: Promise<{ token: string; expiresAt: number }> | undefined;
let expiresAt = 0;
let feed: { expiresAt: number; result: Promise<Issue[]> } | undefined;

function getTraffyToken(user: string, pass: string) {
  if (!auth || Date.now() >= expiresAt) {
    expiresAt = Date.now() + 10_000;
    auth = (async () => {
      const response = await fetch(`${root}/get-auth/v1`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user, pass }), signal: AbortSignal.timeout(8000)
      });
      const data: { status?: string; results?: { token?: string; expire_timestamp?: string } } = await response.json();
      if (!response.ok || data.status !== "success" || !data.results?.token) throw new Error("Traffy authentication failed");
      const rawExpiry = data.results.expire_timestamp;
      const parsed = rawExpiry ? Date.parse(rawExpiry.replace(" ", "T") + "+07:00") : NaN;
      expiresAt = Number.isFinite(parsed) ? Math.max(Date.now(), parsed - 30_000) : Date.now() + 5 * 60_000;
      return { token: data.results.token, expiresAt };
    })().catch((error) => { auth = undefined; throw error; });
  }
  return auth;
}

function getIssues(user: string, pass: string) {
  if (feed && feed.expiresAt > Date.now()) return feed.result;
  const result = (async () => {
    const { token } = await getTraffyToken(user, pass);
    const query = new URLSearchParams({ duration: "3days" });
    const org = process.env.TRAFFY_ORG_ID?.trim();
    if (org) query.set("org_id", org);
    const response = await fetch(`${root}/get-issues/v2?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000)
    });
    if (response.status === 401) auth = undefined;
    const data: { status?: string; results?: Issue[] } = await response.json();
    if (!response.ok || data.status !== "success" || !Array.isArray(data.results)) throw new Error("Traffy feed unavailable");
    return data.results.map(({ type, type_reporter, latitude, longitude, status, status_latest, timestamp_finished }) =>
      ({ type, type_reporter, latitude, longitude, status, status_latest, timestamp_finished }));
  })();
  feed = { result, expiresAt: Date.now() + 10 * 60_000 };
  // Allow a recovery after a short delay without repeatedly charging the upstream request quota.
  void result.catch(() => { if (feed?.result === result) feed.expiresAt = Date.now() + 30_000; });
  return result;
}

function aggregateAreas(issues: Issue[], campus: keyof typeof campusCenters) {
  const [centerLat, centerLng] = campusCenters[campus];
  const grid = 0.002;
  const areas = new Map<string, Area>();
  for (const issue of issues) {
    const status = (issue.status_latest || issue.status || "").trim();
    if (!status || issue.timestamp_finished || /เสร็จสิ้น|ยกเลิก|ไม่เกี่ยวข้อง|closed|resolved|finished|rejected|cancelled/i.test(status)) continue;
    const label = categories.get(issue.type?.trim().toLowerCase() ?? "") ?? categories.get(issue.type_reporter?.trim().toLowerCase() ?? "");
    const { latitude: lat, longitude: lng } = issue;
    if (!label || typeof lat !== "number" || typeof lng !== "number"
      || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.hypot((lat - centerLat) * 111_320, (lng - centerLng) * 108_000) > 1500) continue;
    const row = Math.floor(lat / grid), column = Math.floor(lng / grid);
    const id = `${row}:${column}:${label}`;
    const area = areas.get(id) ?? {
      id, coords: [(row + 0.5) * grid, (column + 0.5) * grid], label, count: 0
    };
    area.count++;
    areas.set(id, area);
  }
  return [...areas.values()];
}

export async function GET(request: Request) {
  const key = process.env.AI_ANALYZE_TOKEN?.trim();
  const headers = { "Cache-Control": "no-store", "X-AccessPath-Feature-Tier": "experimental" };
  const respond = (data: unknown, status = 200) => Response.json(data, { status, headers });
  if (!key) return respond({ error: "Traffy layer unavailable" }, 503);
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${key}`))) {
    return respond({ error: "Authentication required" }, 401);
  }
  const campus = new URL(request.url).searchParams.get("campus");
  if (campus !== "huamak" && campus !== "suvarnabhumi") return respond({ error: "Invalid campus" }, 400);
  const user = process.env.TRAFFY_USERNAME?.trim();
  const pass = process.env.TRAFFY_PASSWORD;
  if (!user || !pass) return respond({ configured: false, areas: [] });
  try {
    return respond({ configured: true, areas: aggregateAreas(await getIssues(user, pass), campus) });
  } catch {
    return respond({ error: "Traffy feed unavailable" }, 502);
  }
}
