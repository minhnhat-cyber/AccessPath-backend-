import { createHash, timingSafeEqual } from "node:crypto";

const noStore = { "Cache-Control": "no-store" };
export function getDatabaseConfig(request: Request) {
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
