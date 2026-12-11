import { createHash, timingSafeEqual } from "node:crypto";
import {
  buildGeminiDraftPayload,
  DEFAULT_GEMINI_DRAFT_MODEL,
  DRAFT_RATE_WINDOW_MS,
  extractGeminiDraftText,
  MAX_DRAFTS_PER_WINDOW,
  parseDraftBody,
} from "../../../../lib/ai-draft";

const CORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-AccessPath-Feature-Tier": "core",
};

let windowEndsAt = 0;
let requestsInWindow = 0;

export function resetDraftRateLimitForTests() {
  windowEndsAt = 0;
  requestsInWindow = 0;
}

export async function POST(request: Request) {
  const token = process.env.AI_ANALYZE_TOKEN?.trim();
  const key = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_DRAFT_MODEL?.trim() || DEFAULT_GEMINI_DRAFT_MODEL;
  const digest = (text: string) => createHash("sha256").update(text).digest();

  if (!token || !key) {
    return Response.json({ error: "Drafting is unavailable" }, { status: 503, headers: CORE_HEADERS });
  }
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${token}`))) {
    return Response.json(
      { error: "Authentication required" },
      { status: 401, headers: { ...CORE_HEADERS, "WWW-Authenticate": "Bearer" } }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORE_HEADERS });
  }

  const parsed = parseDraftBody(body);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: parsed.status, headers: CORE_HEADERS });
  }

  const now = Date.now();
  if (now >= windowEndsAt) {
    requestsInWindow = 0;
    windowEndsAt = now + DRAFT_RATE_WINDOW_MS;
  }
  if (requestsInWindow >= MAX_DRAFTS_PER_WINDOW) {
    return Response.json(
      { error: "Too many draft requests" },
      {
        status: 429,
        headers: {
          ...CORE_HEADERS,
          "Retry-After": String(Math.max(1, Math.ceil((windowEndsAt - now) / 1000))),
        },
      }
    );
  }
  requestsInWindow++;

  const timeoutMs = parsed.value.photo ? 20_000 : 12_000;
  const timeout = AbortSignal.timeout(timeoutMs);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        signal: AbortSignal.any([request.signal, timeout]),
        body: JSON.stringify(buildGeminiDraftPayload(parsed.value)),
      }
    );
    if (!response.ok) {
      const upstreamStatus = response.status === 402 || response.status === 429 ? 503 : 502;
      return Response.json({ error: "Drafting is unavailable" }, { status: upstreamStatus, headers: CORE_HEADERS });
    }
    const data: unknown = await response.json();
    const draft = extractGeminiDraftText(data);
    if (!draft) {
      return Response.json({ error: "No complete draft returned" }, { status: 502, headers: CORE_HEADERS });
    }
    return Response.json(
      { draft, usedPhoto: Boolean(parsed.value.photo), model },
      { headers: CORE_HEADERS }
    );
  } catch {
    return Response.json(
      { error: "Drafting is unavailable" },
      { status: timeout.aborted ? 504 : 502, headers: CORE_HEADERS }
    );
  }
}
