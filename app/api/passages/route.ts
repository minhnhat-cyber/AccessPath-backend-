import { createHash } from "node:crypto";
import { z } from "zod";
import { consumeLimit, getAccount, resolveAccountGroup } from "../../../lib/accounts";
import { getDatabaseConfig } from "../../../lib/database-request";
import { getDatabase } from "../../../lib/accesspath-db";

const campuses = { huamak: [13.7556, 100.6258], suvarnabhumi: [13.6122, 100.8371] } as const;
const campus = z.enum(["huamak", "suvarnabhumi"]);
const point = z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)]);
const schema = z.object({ campus, start: point, end: point, group: z.enum(["wheelchair", "vision", "mobility"]) }).strict();
type Passage = z.infer<typeof schema> & { _id: string; observedAt: Date; expiresAt: Date };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const meters = (a: readonly number[], b: readonly number[]) =>
  111195 * Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos(a[0] * Math.PI / 180));

let store: ReturnType<typeof openStore> | undefined;
function passages() {
  return store ??= openStore().catch(error => { store = undefined; throw error; });
}

async function openStore() {
  const collection = (await getDatabase()).collection<Passage>("passages");
  await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collection.createIndex({ campus: 1, observedAt: -1 });
  return collection;
}

export async function GET(request: Request) {
  const config = getDatabaseConfig(request);
  if (typeof config !== "string") return config;
  const parsed = campus.safeParse(new URL(request.url).searchParams.get("campus"));
  if (!parsed.success) return json({ error: "Choose a campus." }, 400);
  try {
    const rows = await (await passages()).find({ campus: parsed.data, expiresAt: { $gt: new Date() } },
      { projection: { _id: 0, expiresAt: 0 } }).sort({ observedAt: -1 }).limit(501).toArray();
    return json({ passages: rows.slice(0, 500), truncated: rows.length > 500 });
  } catch { return json({ error: "Passage data unavailable." }, 503); }
}

export async function POST(request: Request) {
  const config = getDatabaseConfig(request);
  if (typeof config !== "string") return config;
  if (request.headers.get("sec-fetch-site") === "cross-site") return json({ error: "Invalid origin." }, 403);
  const body = await request.text();
  if (body.length > 1024) return json({ error: "Section too large." }, 413);
  let data: unknown;
  try { data = JSON.parse(body); } catch { return json({ error: "Invalid section." }, 400); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) return json({ error: "Choose two points and a profile." }, 400);
  const section = parsed.data;
  const center = campuses[section.campus];
  const length = meters(section.start, section.end);
  if (length < 10 || length > 100 || [section.start, section.end].some(p => meters(center, p) > 2000)) {
    return json({ error: "Choose a straight section 10–100 m long within 2 km of campus." }, 400);
  }
  try {
    const account = await getAccount(request);
    if (!account) return json({ error: "Sign in to confirm a section." }, 401);
    if (resolveAccountGroup(account) !== section.group) return json({ error: "Check your confirmation profile." }, 409);
    if (!await consumeLimit("passage:" + createHash("sha256").update(account._id).digest("hex"), 15, 86_400_000)) return json({ error: "Daily limit reached." }, 429);
    // One observation per undirected section/profile. Never retain a reporter ID or GPS trace.
    const endpoints = [section.start, section.end].map(p => p.map(n => n.toFixed(5)).join(",")).sort();
    const _id = createHash("sha256").update([section.campus, section.group, ...endpoints].join("|")).digest("hex");
    const observedAt = new Date();
    const expiresAt = new Date(observedAt.getTime() + 7 * 86_400_000);
    await (await passages()).updateOne({ _id }, { $set: { ...section, observedAt, expiresAt } }, { upsert: true });
    return json({ passage: { ...section, observedAt } });
  } catch { return json({ error: "Could not save this section." }, 503); }
}
