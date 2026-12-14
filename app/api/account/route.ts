import { NextResponse } from "next/server";
import { MongoServerError } from "mongodb";
import { z } from "zod";
import {
  accountStores,
  checkPassword,
  closeSession,
  consumeLimit,
  createSession,
  extractClientIp,
  getAccount,
  makeAccount,
  publicAccount,
  registrationRateLimiter,
  SESSION_COOKIE,
  SESSION_SECONDS,
  updateAccountAccessibilityGroup
} from "../../../lib/accounts";

const groupSchema = z.enum(["wheelchair", "vision", "mobility"]);
const loginSchema = z.object({
  action: z.enum(["login", "register"]),
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(12).max(128),
  name: z.string().trim().min(1).max(80).optional(),
  accessibilityGroup: groupSchema.optional()
});
const updateGroupSchema = z.object({
  accessibilityGroup: groupSchema
});
const headers = { "Cache-Control": "no-store" };
const accountResponse = (value: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  NextResponse.json(value, { status, headers: extraHeaders ? { ...headers, ...extraHeaders } : headers });
const trustedOrigin = (request: Request) => {
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin || origin === process.env.ACCESSPATH_PUBLIC_ORIGIN
    || /^http:\/\/(?:127\.0\.0\.1|localhost):(?:5173|4173)$/.test(origin);
};

export async function GET(request: Request) {
  try {
    const account = await getAccount(request);
    return accountResponse({ account: account ? publicAccount(account) : null });
  } catch {
    return accountResponse({ error: "Account service unavailable" }, 503);
  }
}

export async function POST(request: Request) {
  if (!trustedOrigin(request)) return accountResponse({ error: "Invalid origin" }, 403);
  const text = await request.text();
  if (text.length > 4096) return accountResponse({ error: "Request too large" }, 413);
  let json: unknown;
  try { json = JSON.parse(text); } catch { return accountResponse({ error: "Invalid JSON" }, 400); }
  const parsed = loginSchema.safeParse(json);
  if (!parsed.success || (parsed.data.action === "register" && !parsed.data.name)) {
    return accountResponse({ error: "Enter a valid email and a password with 12 to 128 characters." }, 400);
  }
  const { email, password, action, name, accessibilityGroup } = parsed.data;
  if (action === "register" && !accessibilityGroup) {
    return accountResponse({ error: "Select your confirmation profile." }, 400);
  }
  if (action === "register") {
    const ipLimit = registrationRateLimiter.consume(extractClientIp(request));
    if (!ipLimit.allowed) {
      return accountResponse(
        { error: "Too many registration attempts from this IP. Try again later." },
        429,
        { "Retry-After": String(ipLimit.retryAfterSeconds) }
      );
    }
  }
  try {
    if (!await consumeLimit(`account:${email}`, 8, 15 * 60_000)) {
      return accountResponse({ error: "Too many attempts. Try again later." }, 429);
    }
    const { accounts } = await accountStores();
    let account = await accounts.findOne({ _id: email });
    if (action === "register") {
      if (account) return accountResponse({ error: "Account could not be created." }, 409);
      account = await makeAccount(email, name!, password, accessibilityGroup!);
      await accounts.insertOne(account);
    } else if (!await checkPassword(account, password)) {
      return accountResponse({ error: "Invalid email or password." }, 401);
    }
    if (!account) return accountResponse({ error: "Invalid email or password." }, 401);
    const response = accountResponse({ account: publicAccount(account) });
    response.cookies.set(SESSION_COOKIE, await createSession(account._id), {
      path: "/", httpOnly: true, sameSite: "strict", maxAge: SESSION_SECONDS,
      secure: new URL(request.url).protocol === "https:"
    });
    return response;
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      return accountResponse({ error: "Account could not be created." }, 409);
    }
    return accountResponse({ error: "Account service unavailable" }, 503);
  }
}

export async function PATCH(request: Request) {
  if (!trustedOrigin(request)) return accountResponse({ error: "Invalid origin" }, 403);
  const text = await request.text();
  if (text.length > 4096) return accountResponse({ error: "Request too large" }, 413);
  let json: unknown;
  try { json = JSON.parse(text); } catch { return accountResponse({ error: "Invalid JSON" }, 400); }
  const parsed = updateGroupSchema.safeParse(json);
  if (!parsed.success) {
    return accountResponse({ error: "Invalid accessibility group." }, 400);
  }
  try {
    const account = await getAccount(request);
    if (!account) return accountResponse({ error: "Sign in required." }, 401);
    const { accounts } = await accountStores();
    const result = await updateAccountAccessibilityGroup(accounts, account._id, parsed.data.accessibilityGroup);
    if (result.status !== 200) {
      return accountResponse(
        { error: result.error },
        result.status,
        "retryAfterSeconds" in result && result.retryAfterSeconds
          ? { "Retry-After": String(result.retryAfterSeconds) }
          : undefined
      );
    }
    return accountResponse({ account: publicAccount(result.account) });
  } catch {
    return accountResponse({ error: "Account service unavailable" }, 503);
  }
}

export async function DELETE(request: Request) {
  if (!trustedOrigin(request)) return accountResponse({ error: "Invalid origin" }, 403);
  try {
    await closeSession(request);
    const response = accountResponse({ account: null });
    response.cookies.delete(SESSION_COOKIE);
    return response;
  } catch {
    return accountResponse({ error: "Account service unavailable" }, 503);
  }
}
