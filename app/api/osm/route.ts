import { createHash, timingSafeEqual } from "node:crypto";
import { loadOsmAccessibility } from "@/lib/osm-accessibility";

export async function GET(request: Request) {
  const respond = (body: unknown, status = 200) => Response.json(body, {
    status, headers: { "Cache-Control": "no-store", "X-AccessPath-Feature-Tier": "experimental" }
  });
  const token = process.env.AI_ANALYZE_TOKEN?.trim();
  if (!token) return respond({ error: "OpenStreetMap layer is unavailable." }, 503);
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${token}`))) {
    return respond({ error: "Authentication required." }, 401);
  }
  const campus = new URL(request.url).searchParams.get("campus");
  if (campus !== "huamak" && campus !== "suvarnabhumi") return respond({ error: "Invalid campus." }, 400);
  try {
    return respond({ campus, source: "OpenStreetMap", ...await loadOsmAccessibility(campus) });
  } catch {
    return respond({ error: "OpenStreetMap data is unavailable. Try again later." }, 502);
  }
}
