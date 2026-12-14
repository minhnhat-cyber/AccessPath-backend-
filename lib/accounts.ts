import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Collection } from "mongodb";
import { getDatabase } from "./accesspath-db";
import type { Group } from "./obstacle-schema";

export const GROUP_CHANGE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const REGISTER_RATE_LIMIT_MAX = 5;
export const REGISTER_RATE_LIMIT_WINDOW_MS = 15 * 60_000;

export type Account = {
  _id: string;
  name: string;
  salt: string;
  passwordHash: string;
  role: "user" | "admin";
  accessibilityGroup?: Group;
  groupConfirmed?: boolean;
  groupUpdatedAt?: Date;
};
type Session = { _id: string; accountId: string; expiresAt: Date };
type UsageLimit = { _id: string; count: number; expiresAt: Date };
export const SESSION_COOKIE = "accesspath_session";
export const SESSION_SECONDS = 7 * 24 * 60 * 60;
const derive = promisify(scrypt);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function accountStores() {
  const database = await getDatabase();
  return {
    accounts: database.collection<Account>("accounts"),
    sessions: database.collection<Session>("sessions"),
    limits: database.collection<UsageLimit>("usage_limits")
  };
}

export async function consumeLimit(
  key: string,
  maximum: number,
  periodMs: number,
  count = 1,
  limitsCollection?: Collection<UsageLimit>
) {
  const limits = limitsCollection ?? (await accountStores()).limits;
  const bucket = Math.floor(Date.now() / periodMs);
  const counter = await limits.findOneAndUpdate({ _id: `${key}:${bucket}` }, {
    $inc: { count }, $setOnInsert: { expiresAt: new Date((bucket + 2) * periodMs) }
  }, { upsert: true, returnDocument: "after" });
  return (counter?.count ?? maximum + 1) <= maximum;
}

export function resolveAccountGroup(account: Pick<Account, "accessibilityGroup" | "groupConfirmed">) {
  // Legacy accounts were silently assigned wheelchair. Require one explicit choice.
  return account.groupConfirmed ? account.accessibilityGroup : undefined;
}

export function canUpdateAccessibilityGroup(
  account: Pick<Account, "groupUpdatedAt">,
  nowMs = Date.now()
) {
  if (!account.groupUpdatedAt) return { allowed: true as const, retryAfterSeconds: 0 };
  const lastMs = new Date(account.groupUpdatedAt).getTime();
  if (!Number.isFinite(lastMs)) return { allowed: true as const, retryAfterSeconds: 0 };
  const elapsed = nowMs - lastMs;
  if (elapsed >= GROUP_CHANGE_COOLDOWN_MS) return { allowed: true as const, retryAfterSeconds: 0 };
  return {
    allowed: false as const,
    retryAfterSeconds: Math.max(1, Math.ceil((GROUP_CHANGE_COOLDOWN_MS - elapsed) / 1000))
  };
}

export async function updateAccountAccessibilityGroup(
  accounts: Collection<Account>,
  accountId: string,
  nextGroup: Group,
  now = new Date()
) {
  const account = await accounts.findOne({ _id: accountId });
  if (!account) return { status: 404 as const, error: "Account not found" };
  if (resolveAccountGroup(account) === nextGroup) {
    return { status: 200 as const, account };
  }
  const check = canUpdateAccessibilityGroup(account.groupConfirmed ? account : {}, now.getTime());
  if (!check.allowed) {
    return {
      status: 429 as const,
      error: "Accessibility group can only be changed once every 7 days.",
      retryAfterSeconds: check.retryAfterSeconds
    };
  }
  const fields = { accessibilityGroup: nextGroup, groupConfirmed: true, groupUpdatedAt: now };
  const result = await accounts.updateOne(
    { _id: accountId, groupUpdatedAt: account.groupUpdatedAt ?? { $exists: false },
      groupConfirmed: account.groupConfirmed ? true : { $ne: true } },
    { $set: fields }
  );
  if (!result.matchedCount) return { status: 409 as const, error: "Profile changed. Reload your account." };
  return {
    status: 200 as const,
    account: { ...account, ...fields }
  };
}

export function extractClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  return realIp || "unknown";
}

export function createIpRateLimiter(
  maximum = REGISTER_RATE_LIMIT_MAX,
  windowMs = REGISTER_RATE_LIMIT_WINDOW_MS
) {
  const hits = new Map<string, number[]>();
  return {
    consume(ip: string, nowMs = Date.now()) {
      const cutoff = nowMs - windowMs;
      const recent = (hits.get(ip) ?? []).filter((timestamp) => timestamp > cutoff);
      if (recent.length >= maximum) {
        hits.set(ip, recent);
        const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + windowMs - nowMs) / 1000));
        return { allowed: false as const, remaining: 0, retryAfterSeconds };
      }
      recent.push(nowMs);
      hits.set(ip, recent);
      if (hits.size > 10_000) {
        for (const [key, timestamps] of hits) {
          const active = timestamps.filter((timestamp) => timestamp > cutoff);
          if (active.length) hits.set(key, active);
          else hits.delete(key);
        }
      }
      return { allowed: true as const, remaining: Math.max(0, maximum - recent.length), retryAfterSeconds: 0 };
    },
    reset() {
      hits.clear();
    }
  };
}

export const registrationRateLimiter = createIpRateLimiter();

export async function makeAccount(
  email: string,
  name: string,
  password: string,
  accessibilityGroup: Group,
  now = new Date()
): Promise<Account> {
  const salt = randomBytes(16).toString("hex");
  const passwordHash = (await derive(password, salt, 64) as Buffer).toString("hex");
  return {
    _id: email,
    name,
    salt,
    passwordHash,
    role: "user",
    accessibilityGroup,
    groupConfirmed: true,
    groupUpdatedAt: now
  };
}

export async function checkPassword(account: Account | null, password: string) {
  const computed = await derive(password, account?.salt ?? "accesspath-unused-account", 64) as Buffer;
  return timingSafeEqual(computed, Buffer.from(account?.passwordHash ?? "0".repeat(128), "hex")) && Boolean(account);
}

export function publicAccount(account: Account) {
  return {
    id: digest(account._id),
    name: account.name,
    role: account.role,
    accessibilityGroup: resolveAccountGroup(account),
    ...(account.groupUpdatedAt ? { groupUpdatedAt: new Date(account.groupUpdatedAt).toISOString() } : {})
  };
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
