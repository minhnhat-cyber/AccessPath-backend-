import { createHash, timingSafeEqual } from "node:crypto";
import { loadOsmAccessibility } from "@/lib/osm-accessibility";
import { quantify } from "@/lib/path-metrics";
import { parseThailandBbox, readPathFeaturesByBbox, readSnapshots } from "@/lib/path-snapshots";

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
  const params = new URL(request.url).searchParams;
  const campus = params.get("campus");
  const layer = params.get("layer") ?? "access";
  const bboxParam = params.get("bbox");

  if (layer === "local" && bboxParam !== null) {
    const bbox = parseThailandBbox(bboxParam);
    if (!bbox) {
      return respond({ error: "Invalid bbox. Expected south,west,north,east within Thailand (max span 0.5 deg)." }, 400);
    }
    const validCampus = campus === "huamak" || campus === "suvarnabhumi" ? campus : "thailand";
    try {
      return respond({ campus: validCampus, layer, bbox, ...await readPathFeaturesByBbox(bbox) });
    } catch {
      return respond({ error: "Path data unavailable." }, 503);
    }
  }

  if (campus !== "huamak" && campus !== "suvarnabhumi") return respond({ error: "Invalid campus." }, 400);
  if (layer === "local") {
    try {
      return respond({campus, layer, ...await readSnapshots(campus)});
    } catch {
      return respond({ error: "Campus data unavailable." }, 503);
    }
  }
  if (layer !== "access" && layer !== "paths") return respond({ error: "Invalid layer." }, 400);
  try {
    const feed = await loadOsmAccessibility(campus, layer);
    return respond({ campus, source: "OpenStreetMap", ...feed,
      features: feed.features.map(f => ({...f, source: "osm", ...quantify(f.tags, f.geometry)})) });
  } catch {
    return respond({ error: "OpenStreetMap data is unavailable. Try again later." }, 502);
  }
}
