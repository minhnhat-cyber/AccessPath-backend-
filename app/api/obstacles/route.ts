import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { consumeLimit, getAccount, publicAccount } from "../../../lib/accounts";
import { obstacleSchema } from "../../../lib/obstacle-schema";
import { changeObstacle, getObstacleCollection, ObstacleSizeError, ObstacleWriteConflictError, saveObstacle } from "../../../lib/obstacles";
import { withExpiry } from "../../../lib/obstacle-lifecycle";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const noStore = { "Cache-Control": "no-store" };

function getDatabaseConfig(request: Request) {
  const uri = process.env.MONGODB_URI?.trim();
  const token = process.env.AI_ANALYZE_TOKEN?.trim();
  if (!uri || !token) {
    return Response.json({ error: "Database is not configured" }, { status: 503, headers: noStore });
  }
  const hash = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${token}`))) {
    return Response.json({ error: "Authentication required" }, {
      status: 401,
      headers: { ...noStore, "WWW-Authenticate": "Bearer" }
    });
  }
  return uri;
}

function databaseError(error: unknown) {
  console.error("Obstacle database operation failed", error instanceof Error ? error.name : "UnknownError");
  return Response.json({ error: "Database is unavailable" }, { status: 503, headers: noStore });
}

export async function GET(request: Request) {
  const uri = getDatabaseConfig(request);
  if (typeof uri !== "string") return uri;
  try {
    const collection = await getObstacleCollection();
    const query = new URL(request.url).searchParams;
    if (query.get("near") === "1") {
      const lat = query.get("lat"), lng = query.get("lng");
      const parsed = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
        type: obstacleSchema.shape.type, campus: obstacleSchema.shape.campus }).safeParse({
        lat: lat === null ? NaN : Number(lat), lng: lng === null ? NaN : Number(lng),
        type: query.get("type"), campus: query.get("campus")
      });
      if (!parsed.success) return Response.json({ error: "Invalid location or category" }, { status: 400, headers: noStore });
      const point = parsed.data;
      const docs = await collection.find({
        "obstacle.campus": point.campus, "obstacle.type": point.type,
        location: { $near: { $geometry: { type: "Point", coordinates: [point.lng, point.lat] }, $maxDistance: 20 } },
        "obstacle.reports.timestamp": { $gte: new Date(Date.now() - 30 * 86_400_000).toISOString() }
      }).limit(5).toArray();
      return Response.json({ obstacles: docs.map(({ obstacle }) => withExpiry(obstacle)) }, { headers: noStore });
    }
    const docs = await collection.find({}, { projection: { obstacle: 1 } }).sort({ updatedAt: -1 }).toArray();
    return Response.json({ obstacles: docs.map(({ obstacle }) => withExpiry(obstacle)) }, { headers: noStore });
  } catch (error) {
    return databaseError(error);
  }
}

export async function PUT(request: Request) {
  const uri = getDatabaseConfig(request);
  if (typeof uri !== "string") return uri;

  let bytes = 0;
  if (!request.body) return Response.json({ error: "Missing obstacle" }, { status: 400, headers: noStore });
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new ObstacleSizeError();
      controller.enqueue(chunk);
    }
  }));
  let input: unknown;
  try {
    input = await new Response(body).json();
  } catch (error) {
    const status = error instanceof ObstacleSizeError ? 413 : 400;
    return Response.json({ error: status === 413 ? "Obstacle exceeds the upload limit" : "Invalid JSON" }, { status, headers: noStore });
  }
  const parsed = obstacleSchema.safeParse(input);
  if (!parsed.success) {
    return Response.json({ error: "Invalid obstacle", fields: parsed.error.issues.map((issue) => issue.path.join(".")) }, {
      status: 400, headers: noStore
    });
  }
  try {
    const account = await getAccount(request);
    if (!account) return Response.json({ error: "Sign in to report an obstacle" }, { status: 401, headers: noStore });
    const actor = publicAccount(account);
    const collection = await getObstacleCollection();
    const current = await collection.findOne({ _id: parsed.data.id });
    const known = new Set(current?.obstacle.reports.map(({ id }) => id));
    const fresh = parsed.data.reports.filter(({ id, reporterId }) => reporterId === actor.id && !known.has(id));
    if (fresh.length && !await consumeLimit(`report:${actor.id}`, 15, 86_400_000, fresh.length)) {
      return Response.json({ error: "Daily report limit reached" }, { status: 429, headers: noStore });
    }
    const obstacle = await saveObstacle(collection, parsed.data, actor, account.role);
    if (!obstacle) return Response.json({ error: "No report from this account" }, { status: 400, headers: noStore });
    return Response.json({ obstacle: withExpiry(obstacle) }, { headers: noStore });
  } catch (error) {
    if (error instanceof ObstacleSizeError) {
      return Response.json({ error: "Obstacle exceeds the storage limit" }, { status: 413, headers: noStore });
    }
    if (error instanceof ObstacleWriteConflictError) {
      return Response.json({ error: "Obstacle changed. Retry the update." }, { status: 409, headers: noStore });
    }
    return databaseError(error);
  }
}

export async function POST(request: Request) {
  const uri = getDatabaseConfig(request);
  if (typeof uri !== "string") return uri;
  if (request.headers.get("sec-fetch-site") === "cross-site") return Response.json({ error: "Invalid origin" }, { status: 403, headers: noStore });
  const body = await request.json().catch(() => null);
  const action = z.object({
    id: obstacleSchema.shape.id,
    action: z.enum(["still_there", "cleared", "verify", "archive"]),
    group: z.enum(["wheelchair", "vision", "mobility"]).optional()
  }).safeParse(body);
  if (!action.success) return Response.json({ error: "Invalid obstacle action" }, { status: 400, headers: noStore });
  try {
    const account = await getAccount(request);
    if (!account) return Response.json({ error: "Sign in required" }, { status: 401, headers: noStore });
    const { id, action: type } = action.data;
    const actor = publicAccount(account);
    const result = await changeObstacle(await getObstacleCollection(), id, type, {
      id: actor.id,
      role: actor.role,
      group: actor.accessibilityGroup
    });
    return Response.json(result.obstacle ? { obstacle: withExpiry(result.obstacle) } : { error: result.error }, {
      status: result.status, headers: noStore
    });
  } catch (error) {
    return databaseError(error);
  }
}
