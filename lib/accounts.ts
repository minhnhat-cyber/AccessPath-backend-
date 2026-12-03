import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { getDatabase } from "./accesspath-db";

type Account = { _id: string; name: string; salt: string; passwordHash: string; role: "user" | "admin" };
type Session = { _id: string; accountId: string; expiresAt: Date };
export const SESSION_COOKIE = "accesspath_session";
export const SESSION_SECONDS = 7 * 24 * 60 * 60;
const derive = promisify(scrypt);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function accountStores() {
  const database = await getDatabase();
  return {
    accounts: database.collection<Account>("accounts"),
    sessions: database.collection<Session>("sessions"),
    limits: database.collection<{ _id: string; count: number; expiresAt: Date }>("usage_limits")
  };
}

export async function consumeLimit(key: string, maximum: number, periodMs: number, count = 1) {
  const { limits } = await accountStores();
  const bucket = Math.floor(Date.now() / periodMs);
  const counter = await limits.findOneAndUpdate({ _id: `${key}:${bucket}` }, {
    $inc: { count }, $setOnInsert: { expiresAt: new Date((bucket + 2) * periodMs) }
  }, { upsert: true, returnDocument: "after" });
  return (counter?.count ?? maximum + 1) <= maximum;
}

export async function makeAccount(email: string, name: string, password: string): Promise<Account> {
  const salt = randomBytes(16).toString("hex");
  const passwordHash = (await derive(password, salt, 64) as Buffer).toString("hex");
  return { _id: email, name, salt, passwordHash, role: "user" };
}

export async function checkPassword(account: Account | null, password: string) {
  const computed = await derive(password, account?.salt ?? "accesspath-unused-account", 64) as Buffer;
  return timingSafeEqual(computed, Buffer.from(account?.passwordHash ?? "0".repeat(128), "hex")) && Boolean(account);
}

export function publicAccount(account: Account) {
  return { id: digest(account._id), name: account.name, role: account.role };
}

export async function createSession(accountId: string) {
  const { sessions, limits } = await accountStores();
  await Promise.all([
    sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    limits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
  ]);
  const token = randomBytes(32).toString("hex");
  await sessions.insertOne({ _id: digest(token), accountId, expiresAt: new Date(Date.now() + SESSION_SECONDS * 1000) });
  return token;
}

function readToken(request: Request) {
  return request.headers.get("cookie")?.match(/(?:^|;\s*)accesspath_session=([a-f0-9]{64})(?:;|$)/)?.[1];
}

export async function getAccount(request: Request) {
  const token = readToken(request);
  if (!token) return null;
  const { accounts, sessions } = await accountStores();
  const session = await sessions.findOne({ _id: digest(token), expiresAt: { $gt: new Date() } });
  return session ? accounts.findOne({ _id: session.accountId }) : null;
}

export async function closeSession(request: Request) {
  const token = readToken(request);
  if (token) await (await accountStores()).sessions.deleteOne({ _id: digest(token) });
}
