import assert from 'node:assert/strict'
import { test } from 'node:test'
import { POST } from '../app/api/places/route.ts'

test('selected places preserve yes/no/unknown and request accessibility fields', async (t) => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.GOOGLE_MAPS_DEMO_API
  const originalToken = process.env.AI_ANALYZE_TOKEN
  process.env.GOOGLE_MAPS_DEMO_API = 'test-key'
  process.env.AI_ANALYZE_TOKEN = 'test-token'
  t.after(() => {
    globalThis.fetch = originalFetch
    for (const [key, value] of [['GOOGLE_MAPS_DEMO_API', originalKey], ['AI_ANALYZE_TOKEN', originalToken]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  for (const options of [
    { wheelchairAccessibleEntrance: true, wheelchairAccessibleParking: false, wheelchairAccessibleSeating: 'false' },
    undefined,
  ]) {
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls++
      assert.equal(init.headers['X-Goog-FieldMask'], 'location,accessibilityOptions')
      assert.equal(new URL(url).searchParams.get('sessionToken'), '123e4567-e89b-42d3-a456-426614174000')
      return Response.json({ location: { latitude: 13.75, longitude: 100.55 }, accessibilityOptions: options })
    }
    const result = await POST(new Request('http://localhost/api/places', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'select', id: 'test-place', session: '123e4567-e89b-42d3-a456-426614174000' }),
    }))
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('Cache-Control'), 'no-store')
    assert.equal(calls, 1)
    assert.deepEqual(await result.json(), {
      coords: [13.75, 100.55],
      accessibility: {
        wheelchairAccessibleEntrance: options ? true : null,
        wheelchairAccessibleParking: options ? false : null,
        wheelchairAccessibleRestroom: null,
        wheelchairAccessibleSeating: null,
      },
    })
  }
})
