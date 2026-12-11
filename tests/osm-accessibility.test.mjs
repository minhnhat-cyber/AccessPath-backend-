import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOsmLoader, normalizeOsm, osmQuery } from '../lib/osm-accessibility.ts'

test('OSM tags preserve limited/no, omit unrelated data and keep real way geometry', () => {
  const way = { type: 'way', id: 1, center: { lat: 13.75, lon: 100.62 },
    tags: { highway: 'steps', wheelchair: 'limited', 'ramp:wheelchair': 'no', name: '<script>text</script>', phone: 'private' },
    geometry: [{ lat: 13.75, lon: 100.62 }, { lat: 13.751, lon: 100.621 }] }
  const result = normalizeOsm({ elements: [way, way,
    { type: 'node', id: 2, lat: 13.75, lon: 100.62, tags: { tactile_paving: 'no' } },
    { type: 'node', id: 3, lat: 1000, lon: 0, tags: { wheelchair: 'yes' } },
    { type: 'node', id: 4, lat: 13.75, lon: 100.62, tags: { highway: 'footway' } },
  ] })
  assert.equal(result.features.length, 2)
  assert.equal(result.features[0].tags.wheelchair, 'limited')
  assert.equal(result.features[0].tags['ramp:wheelchair'], 'no')
  assert.equal(result.features[0].tags.phone, undefined)
  assert.equal(result.features[1].tags.wheelchair, undefined)
  assert.deepEqual(result.features[0].geometry, [[13.75, 100.62], [13.751, 100.621]])
  assert.equal(result.features[1].geometry, undefined)
})

test('empty coverage is distinct from failed or incomplete Overpass results', () => {
  assert.deepEqual(normalizeOsm({ elements: [] }).features, [])
  assert.throws(() => normalizeOsm({ elements: [], remark: 'runtime timeout' }))
  assert.throws(() => normalizeOsm({}))
  const elements = Array.from({ length: 301 }, (_, i) => ({ type: 'node', id: i + 1, lat: 13, lon: 100, tags: { wheelchair: 'yes' } }))
  const result = normalizeOsm({ elements })
  assert.equal(result.truncated, true)
  assert.equal(result.features.length, 300)
})

test('geom output locates ways and relations without a center field', () => {
  const result = normalizeOsm({ elements: [
    { type: 'way', id: 10, tags: { incline: '6%' }, geometry: [{ lat: 13, lon: 100 }, { lat: 13.01, lon: 100.01 }] },
    { type: 'relation', id: 11, tags: { wheelchair: 'limited' }, members: [{ geometry: [{ lat: 13.1, lon: 100.1 }] }] },
    { type: 'way', id: 12, tags: { wheelchair: 'no' }, center: { lat: 13, lon: 100 }, geometry: [{ lat: 13, lon: 100 }, {}] },
  ] })
  assert.equal(result.features.length, 3)
  assert.deepEqual(result.features[0].coords, [13.01, 100.01])
  assert.deepEqual(result.features[1].coords, [13.1, 100.1])
  assert.equal(result.features[1].geometry, undefined)
  assert.equal(result.features[2].geometry, undefined)
})

test('fixed campus queries and loader share in-flight requests and expire cached data', async () => {
  assert.match(osmQuery('huamak'), /nwr\["highway"="steps"\]/)
  assert.notEqual(osmQuery('huamak'), osmQuery('suvarnabhumi'))
  let clock = 1_000, calls = 0
  const load = createOsmLoader(async (_url, init) => {
    calls++
    assert.equal(init.method, 'POST')
    assert.match(init.body.get('data'), /timeout:15/)
    return Response.json({ elements: [] })
  }, () => clock)
  const first = load('huamak')
  assert.equal(load('huamak'), first)
  await first
  await load('huamak')
  assert.equal(calls, 1)
  await load('suvarnabhumi')
  assert.equal(calls, 2)
  clock += 30 * 60_000 + 1
  await load('huamak')
  assert.equal(calls, 3)
})

test('upstream failure has a cooldown and can recover without becoming empty coverage', async () => {
  let clock = 1_000, calls = 0
  const load = createOsmLoader(async () => {
    calls++
    return calls === 1 ? new Response('', { status: 429 }) : Response.json({ elements: [] })
  }, () => clock)
  await assert.rejects(load('huamak'))
  await assert.rejects(load('huamak'))
  assert.equal(calls, 1)
  clock += 60_001
  assert.deepEqual((await load('huamak')).features, [])
  assert.equal(calls, 2)
})
