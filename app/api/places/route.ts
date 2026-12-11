import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const session = z.uuid();
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("suggest"), query: z.string().trim().min(3).max(200), session }),
  z.object({ action: z.literal("select"), id: z.string().regex(/^[\w-]{1,250}$/), session })
]);
const headers = { "Cache-Control": "no-store" };
const response = (body: unknown, status = 200) => Response.json(body, { status, headers });

export async function POST(request: Request) {
  const token = process.env.AI_ANALYZE_TOKEN?.trim();
  const key = process.env.GOOGLE_MAPS_DEMO_API?.trim();
  if (!token || !key) return response({ error: "Google address search is unavailable." }, 503);
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${token}`))) {
    return response({ error: "Authentication required." }, 401);
  }
  const input = requestSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return response({ error: "Invalid address search request." }, 400);
  const data = input.data;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(7000)]);

  try {
    if (data.action === "suggest") {
      const result = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text"
        },
        body: JSON.stringify({
          input: data.query, includedRegionCodes: ["th"], languageCode: "en", sessionToken: data.session
        }),
        signal
      });
      if (!result.ok) return response({ error: "Google address search is unavailable.", providerStatus: result.status }, 502);
      const body: { suggestions?: { placePrediction?: { placeId: string; text: { text: string } } }[] } = await result.json();
      const places = (body.suggestions ?? []).flatMap(({ placePrediction }) =>
        placePrediction?.placeId && placePrediction.text?.text
          ? [{ id: placePrediction.placeId, name: placePrediction.text.text }] : []);
      return response({ places });
    }

    const params = new URLSearchParams({ sessionToken: data.session, languageCode: "en", regionCode: "TH" });
    const result = await fetch(`https://places.googleapis.com/v1/places/${data.id}?${params}`, {
      headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "location,accessibilityOptions" },
      signal
    });
    if (!result.ok) return response({ error: "Could not locate that address.", providerStatus: result.status }, 502);
    const body: {
      location?: { latitude: number; longitude: number };
      accessibilityOptions?: Record<string, unknown>;
    } = await result.json();
    if (!body.location || !Number.isFinite(body.location.latitude) || !Number.isFinite(body.location.longitude)) {
      return response({ error: "Coordinates are unavailable for that address." }, 404);
    }
    // Missing values mean unknown, including when Google omits the entire object.
    const accessibility = Object.fromEntries([
      "wheelchairAccessibleEntrance", "wheelchairAccessibleParking",
      "wheelchairAccessibleRestroom", "wheelchairAccessibleSeating"
    ].map((field) => {
      const value = body.accessibilityOptions?.[field];
      return [field, typeof value === "boolean" ? value : null];
    }));
    return response({ coords: [body.location.latitude, body.location.longitude], accessibility });
  } catch {
    return response({ error: "Google address search is unavailable." }, 502);
  }
}
