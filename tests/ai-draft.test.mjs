import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('../../../../lib/') && !specifier.endsWith('.ts') && context.parentURL?.endsWith('/api/ai/draft/route.ts')) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})

const { POST } = await import('../app/api/ai/draft/route.ts')
const { parseDraftBody, buildGeminiDraftPayload, resetDraftRateLimitForTests } = await import('../lib/ai-draft.ts')

// Minimal valid 1x1 PNG data URI
const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function makeRequest(body, token = 'test-token') {
  return new Request('http://127.0.0.1:3000/api/ai/draft', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const VALID_FACTS = {
  locationName: 'Hua Mak Gate 1 walkway',
  title: 'Stairs at east entrance',
  type: 'Stairs without ramp',
  duration: 'temporary',
  pathContext: 'stairs',
  impacts: { wheelchair: 'impassable', vision: 'difficult', mobility: 'impassable' },
  tags: ['stairs_no_ramp'],
  userNotes: 'Three concrete steps blocking the side entrance.',
}

test('POST /api/ai/draft requires valid bearer token and env config', async () => {
  const prevToken = process.env.AI_ANALYZE_TOKEN
  const prevKey = process.env.GEMINI_API_KEY
  try {
    resetDraftRateLimitForTests()
    delete process.env.GEMINI_API_KEY
    process.env.AI_ANALYZE_TOKEN = 'test-token'
    const noKeyRes = await POST(makeRequest({ facts: VALID_FACTS }))
    assert.equal(noKeyRes.status, 503)
    assert.equal(noKeyRes.headers.get('X-AccessPath-Feature-Tier'), 'core')
    assert.equal(noKeyRes.headers.get('Cache-Control'), 'no-store')

    process.env.GEMINI_API_KEY = 'fake-key'
    const badAuthRes = await POST(makeRequest({ facts: VALID_FACTS }, 'wrong-token'))
    assert.equal(badAuthRes.status, 401)
  } finally {
    if (prevToken === undefined) delete process.env.AI_ANALYZE_TOKEN
    else process.env.AI_ANALYZE_TOKEN = prevToken
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = prevKey
  }
})

test('parseDraftBody validates structured facts, rejects spoofed photo magic bytes and external URLs', () => {
  const okWithPhoto = parseDraftBody({ facts: VALID_FACTS, photo: TINY_PNG_DATA_URI })
  assert.equal(okWithPhoto.ok, true)
  assert.equal(okWithPhoto.value.photo?.mimeType, 'image/png')

  const badUrl = parseDraftBody({ facts: VALID_FACTS, photo: 'https://example.com/photo.png' })
  assert.equal(badUrl.ok, false)
  assert.equal(badUrl.status, 415)

  const spoofedPng = parseDraftBody({
    facts: VALID_FACTS,
    photo: `data:image/png;base64,${Buffer.from('not-a-png').toString('base64')}`,
  })
  assert.equal(spoofedPng.ok, false)
  assert.equal(spoofedPng.status, 415)

  const payload = buildGeminiDraftPayload(okWithPhoto.value)
  assert.equal(payload.contents[0].parts.length, 2)
  assert.equal(payload.contents[0].parts[1].inlineData.mimeType, 'image/png')
  assert.match(payload.systemInstruction.parts[0].text, /never invent measurements/i)
  assert.match(payload.systemInstruction.parts[0].text, /never claim.*safe/i)
})

test('POST /api/ai/draft calls Gemini with form details and optional photo inlineData, ignoring thought parts', async () => {
  const prevToken = process.env.AI_ANALYZE_TOKEN
  const prevKey = process.env.GEMINI_API_KEY
  const prevFetch = globalThis.fetch
  const capturedBodies = []

  globalThis.fetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init.body)))
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Internal reasoning should be stripped' },
                {
                  text: 'Temporary stairs without a ramp are reported on the stairs near Hua Mak Gate 1 walkway, blocking wheelchair and limited-mobility access.',
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  try {
    resetDraftRateLimitForTests()
    process.env.AI_ANALYZE_TOKEN = 'test-token'
    process.env.GEMINI_API_KEY = 'fake-key'

    // 1. Form-only request
    const resText = await POST(makeRequest({ facts: VALID_FACTS }))
    assert.equal(resText.status, 200)
    assert.equal(resText.headers.get('X-AccessPath-Feature-Tier'), 'core')
    assert.equal(resText.headers.get('Cache-Control'), 'no-store')
    const dataText = await resText.json()
    assert.equal(dataText.usedPhoto, false)
    assert.match(dataText.draft, /Hua Mak Gate 1 walkway/)
    assert.doesNotMatch(dataText.draft, /Internal reasoning/)
    assert.equal(capturedBodies[0].contents[0].parts.length, 1)
    assert.match(capturedBodies[0].contents[0].parts[0].text, /Three concrete steps/)

    // 2. Multimodal request with photo
    const resPhoto = await POST(makeRequest({ facts: VALID_FACTS, photo: TINY_PNG_DATA_URI }))
    assert.equal(resPhoto.status, 200)
    const dataPhoto = await resPhoto.json()
    assert.equal(dataPhoto.usedPhoto, true)
    assert.equal(capturedBodies[1].contents[0].parts.length, 2)
    assert.equal(capturedBodies[1].contents[0].parts[1].inlineData.mimeType, 'image/png')
  } finally {
    globalThis.fetch = prevFetch
    if (prevToken === undefined) delete process.env.AI_ANALYZE_TOKEN
    else process.env.AI_ANALYZE_TOKEN = prevToken
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = prevKey
  }
})

test('POST /api/ai/draft maps upstream 402/500 cleanly and enforces rate limit 429', async () => {
  const prevToken = process.env.AI_ANALYZE_TOKEN
  const prevKey = process.env.GEMINI_API_KEY
  const prevFetch = globalThis.fetch

  try {
    resetDraftRateLimitForTests()
    process.env.AI_ANALYZE_TOKEN = 'test-token'
    process.env.GEMINI_API_KEY = 'fake-key'

    globalThis.fetch = async () => new Response('{"error":"depleted"}', { status: 402 })
    const res402 = await POST(makeRequest({ facts: VALID_FACTS }))
    assert.equal(res402.status, 503)

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Short draft.' }] } }] }),
        { status: 200 }
      )
    // Already used 1 request above; 9 more should succeed, 11th should hit 429
    for (let i = 0; i < 9; i++) {
      const r = await POST(makeRequest({ facts: VALID_FACTS }))
      assert.equal(r.status, 200)
    }
    const limited = await POST(makeRequest({ facts: VALID_FACTS }))
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get('Retry-After')) >= 1)
  } finally {
    globalThis.fetch = prevFetch
    resetDraftRateLimitForTests()
    if (prevToken === undefined) delete process.env.AI_ANALYZE_TOKEN
    else process.env.AI_ANALYZE_TOKEN = prevToken
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = prevKey
  }
})

test('AI and report limits agree, including escaped input',()=>{
  for(const length of [1000,1001,4000,4001]){
    const parsed=parseDraftBody({facts:{...VALID_FACTS,userNotes:'\n'.repeat(length)}})
    assert.equal(parsed.ok,length<=4000)
    if(parsed.ok) assert.equal(JSON.parse(parsed.value.factsText).userNotes.length,length)
  }
})
