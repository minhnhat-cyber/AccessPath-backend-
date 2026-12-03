import { NextResponse } from "next/server";
import { MongoServerError } from "mongodb";
import { z } from "zod";
import { accountStores, checkPassword, closeSession, consumeLimit, createSession, getAccount, makeAccount, publicAccount, SESSION_COOKIE, SESSION_SECONDS } from "../../../lib/accounts";

const loginSchema = z.object({
  action: z.enum(["login", "register"]),
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(12).max(128),
  name: z.string().trim().min(1).max(80).optional()
});
const headers = { "Cache-Control": "no-store" };
const accountResponse = (value: unknown, status = 200) => NextResponse.json(value, { status, headers });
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
  const { email, password, action, name } = parsed.data;
  try {
    if (!await consumeLimit(`account:${email}`, 8, 15 * 60_000)) {
      return accountResponse({ error: "Too many attempts. Try again later." }, 429);
    }
    const { accounts } = await accountStores();
    let account = await accounts.findOne({ _id: email });
    if (action === "register") {
      if (account) return accountResponse({ error: "Account could not be created." }, 409);
      account = await makeAccount(email, name!, password);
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
