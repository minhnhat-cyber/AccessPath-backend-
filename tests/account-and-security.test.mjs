import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const memoryCollections = new Map()

function createMockCollection(name) {
  const docs = new Map()
  return {
    name,
    docs,
    async createIndexes() {
      return []
    },
    async createIndex() {
      return 'idx'
    },
    async findOne(filter) {
      if (filter && '_id' in filter) {
        const doc = docs.get(filter._id)
        if (!doc) return null
        if (filter.expiresAt?.$gt && !(doc.expiresAt > filter.expiresAt.$gt)) return null
        return structuredClone(doc)
      }
      return null
    },
    async insertOne(doc) {
      if (docs.has(doc._id)) {
        const err = new Error('E11000 duplicate key error')
        err.code = 11000
        throw err
      }
      docs.set(doc._id, structuredClone(doc))
      return { insertedId: doc._id }
    },
    async replaceOne(filter, doc) {
      const current = docs.get(filter._id)
      if (!current) return { matchedCount: 0 }
      if ('version' in filter && filter.version !== current.version) return { matchedCount: 0 }
      docs.set(filter._id, structuredClone(doc))
      return { matchedCount: 1 }
    },
    find(filter) {
      let rows = [...docs.values()].filter(d => d.campus === filter.campus && d.expiresAt > filter.expiresAt.$gt)
      return {
        sort() { rows.sort((a,b)=>b.observedAt-a.observedAt); return this },
        limit(limit) { rows=rows.slice(0,limit); return this },
        async toArray() { return rows.map(({campus,start,end,group,observedAt})=>({campus,start,end,group,observedAt})) }
      }
    },
    async updateOne(filter, update, options) {
      const current = docs.get(filter._id) ?? (options?.upsert ? {_id:filter._id} : null)
      if (!current) return { matchedCount: 0 }
      if ('version' in filter && filter.version !== current.version) return { matchedCount: 0 }
      const next = structuredClone(current)
      if (update.$set) Object.assign(next, structuredClone(update.$set))
      if (update.$inc) {
        for (const [key, delta] of Object.entries(update.$inc)) {
          next[key] = (next[key] ?? 0) + delta
        }
      }
      docs.set(filter._id, next)
      return { matchedCount: 1 }
    },
    async findOneAndUpdate(filter, update, options) {
      let current = docs.get(filter._id)
      if (!current && options?.upsert) {
        current = { _id: filter._id, ...(update.$setOnInsert ?? {}), count: 0 }
      }
      if (!current) return null
      const next = structuredClone(current)
      if (update.$inc) {
        for (const [key, delta] of Object.entries(update.$inc)) {
          next[key] = (next[key] ?? 0) + delta
        }
      }
      docs.set(filter._id, next)
      return structuredClone(next)
    },
    async deleteOne(filter) {
      docs.delete(filter._id)
      return { deletedCount: 1 }
    },
  }
}

globalThis.__ACCESSPATH_MOCK_DB__ = {
  collection(name) {
    if (!memoryCollections.has(name)) memoryCollections.set(name, createMockCollection(name))
    return memoryCollections.get(name)
  },
  reset() {
    for (const col of memoryCollections.values()) col.docs.clear()
  },
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'next/server') {
      return next('next/server.js', context)
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !specifier.endsWith('.ts') &&
      !specifier.endsWith('.mjs') &&
      !specifier.endsWith('.js') &&
      context.parentURL?.includes('/App/accesspath-backend/') &&
      !context.parentURL.includes('/node_modules/')
    ) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith('file:') && fileURLToPath(url).replaceAll('\\', '/').endsWith('/lib/accesspath-db.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export async function getDatabase() { return globalThis.__ACCESSPATH_MOCK_DB__; }',
      }
    }
    return next(url, context)
  },
})

const {
  GROUP_CHANGE_COOLDOWN_MS,
  canUpdateAccessibilityGroup,
  createIpRateLimiter,
  extractClientIp,
  makeAccount,
  publicAccount,
  registrationRateLimiter,
  updateAccountAccessibilityGroup,
} = await import('../lib/accounts.ts')

const { POST: accountPost, PATCH: accountPatch } = await import('../app/api/account/route.ts')
const { POST: obstaclePost, PUT: obstaclePut } = await import('../app/api/obstacles/route.ts')
const { POST: passagePost, GET: passageGet } = await import('../app/api/passages/route.ts')
const { POST: routesPost } = await import('../app/api/routes/route.ts')

test('makeAccount saves an explicit choice with groupUpdatedAt and enforces 7-day group change cooldown', async () => {
  const t0 = new Date('2026-12-01T00:00:00.000Z')
  const defaultAcc = await makeAccount('alice@example.com', 'Alice', 'StrongPass1234!', 'wheelchair', t0)
  assert.equal(defaultAcc.groupConfirmed, true)
  assert.equal(defaultAcc.accessibilityGroup, 'wheelchair')
  assert.equal(defaultAcc.groupUpdatedAt.toISOString(), t0.toISOString())
  assert.equal(publicAccount(defaultAcc).accessibilityGroup, 'wheelchair')

  const accountsCol = createMockCollection('accounts_unit')
  await accountsCol.insertOne(defaultAcc)

  // Changing group 3 days later -> rejected with 429
  const day3 = new Date(t0.getTime() + 3 * 86_400_000)
  const blocked = await updateAccountAccessibilityGroup(accountsCol, 'alice@example.com', 'vision', day3)
  assert.equal(blocked.status, 429)
  assert.ok(blocked.retryAfterSeconds > 0)
  assert.equal((await accountsCol.findOne({ _id: 'alice@example.com' })).accessibilityGroup, 'wheelchair')

  // No-op setting the same group succeeds without error
  const same = await updateAccountAccessibilityGroup(accountsCol, 'alice@example.com', 'wheelchair', day3)
  assert.equal(same.status, 200)

  // Changing group after 7 days -> allowed and updates groupUpdatedAt
  const day7 = new Date(t0.getTime() + GROUP_CHANGE_COOLDOWN_MS)
  assert.equal(canUpdateAccessibilityGroup(defaultAcc, day7.getTime()).allowed, true)
  const allowed = await updateAccountAccessibilityGroup(accountsCol, 'alice@example.com', 'vision', day7)
  assert.equal(allowed.status, 200)
  assert.equal(allowed.account.accessibilityGroup, 'vision')
  assert.equal((await accountsCol.findOne({ _id: 'alice@example.com' })).accessibilityGroup, 'vision')
})

test('registration IP rate limiter caps at 5 attempts per 15 minutes per IP and resets after window', () => {
  const limiter = createIpRateLimiter(5, 15 * 60_000)
  const start = 1_700_000_000_000

  for (let i = 0; i < 5; i++) {
    const res = limiter.consume('203.0.113.10', start + i * 1_000)
    assert.equal(res.allowed, true)
  }
  const sixth = limiter.consume('203.0.113.10', start + 10_000)
  assert.equal(sixth.allowed, false)
  assert.ok(sixth.retryAfterSeconds > 0)

  // Different IP is unaffected
  assert.equal(limiter.consume('198.51.100.7', start + 10_000).allowed, true)

  // After 15 minutes pass, original IP is allowed again
  assert.equal(limiter.consume('203.0.113.10', start + 15 * 60_000 + 1).allowed, true)

  // extractClientIp parses forwarded headers cleanly
  assert.equal(
    extractClientIp(new Request('http://localhost/api/account', { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' } })),
    '203.0.113.9'
  )
  assert.equal(
    extractClientIp(new Request('http://localhost/api/account', { headers: { 'x-real-ip': '198.51.100.4' } })),
    '198.51.100.4'
  )
  assert.equal(extractClientIp(new Request('http://localhost/api/account')), 'unknown')
})

test('POST /api/obstacles ignores client-spoofed group and uses server-side account.accessibilityGroup', async (t) => {
  globalThis.__ACCESSPATH_MOCK_DB__.reset()
  registrationRateLimiter.reset()

  const prevUri = process.env.MONGODB_URI
  const prevToken = process.env.AI_ANALYZE_TOKEN
  process.env.MONGODB_URI = 'mongodb://mock-in-memory'
  process.env.AI_ANALYZE_TOKEN = 'test-secret-token'
  t.after(() => {
    if (prevUri === undefined) delete process.env.MONGODB_URI
    else process.env.MONGODB_URI = prevUri
    if (prevToken === undefined) delete process.env.AI_ANALYZE_TOKEN
    else process.env.AI_ANALYZE_TOKEN = prevToken
  })

  // Register a 'vision' user via real POST /api/account
  const regRes = await accountPost(new Request('http://localhost/api/account', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '192.0.2.50' },
    body: JSON.stringify({
      action: 'register',
      name: 'Vision User',
      email: 'vision-user@example.com',
      password: 'VerySecurePassword123!',
      accessibilityGroup: 'vision',
    }),
  }))
  assert.equal(regRes.status, 200)
  const regBody = await regRes.json()
  assert.equal(regBody.account.accessibilityGroup, 'vision')
  const setCookie = regRes.headers.get('set-cookie')
  assert.ok(setCookie?.includes('accesspath_session='))
  const sessionCookie = setCookie.split(';')[0]

  // Immediate PATCH to switch group from vision -> wheelchair is rejected with 429
  const patchEarly = await accountPatch(new Request('http://localhost/api/account', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({ accessibilityGroup: 'wheelchair' }),
  }))
  assert.equal(patchEarly.status, 429)

  // User creates an obstacle via PUT /api/obstacles attempting duration='permanent' -> server downgrades to 'temporary'
  const putRes = await obstaclePut(new Request('http://localhost/api/obstacles', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      authorization: 'Bearer test-secret-token',
      cookie: sessionCookie,
    },
    body: JSON.stringify({
      id: 'obs_spoof_test',
      campus: 'huamak',
      title: 'Blocked tactile ramp',
      locationName: 'Gate 2',
      coords: [13.7563, 100.6295],
      type: 'Blocked tactile paving',
      duration: 'permanent',
      pathContext: 'ramp',
      tags: ['tactile_blocked'],
      reports: [
        {
          id: 'rep_spoof_1',
          reporterId: regBody.account.id,
          reporterName: 'Vision User',
          reporterGroup: 'vision',
          timestamp: '2026-12-11T10:00:00.000Z',
          impacts: { wheelchair: 'impassable', vision: 'impassable', mobility: 'difficult' },
          description: 'Blocked entrance',
        },
      ],
      stillThereCount: 0,
      clearedCount: 0,
      clearedByGroups: [],
      updatedAt: '2026-12-11T10:00:00.000Z',
    }),
  }))
  assert.equal(putRes.status, 200)
  const putBody = await putRes.json()
  assert.equal(putBody.obstacle.duration, 'temporary')
  assert.equal(putBody.obstacle.pathContext, 'ramp')

  // Client tries to spoof group: 'wheelchair' when voting cleared on POST /api/obstacles
  const voteRes = await obstaclePost(new Request('http://localhost/api/obstacles', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      authorization: 'Bearer test-secret-token',
      cookie: sessionCookie,
    },
    body: JSON.stringify({
      id: 'obs_spoof_test',
      action: 'cleared',
      group: 'wheelchair',
    }),
  }))
  assert.equal(voteRes.status, 200)
  const voteBody = await voteRes.json()
  // Server must ignore client's 'wheelchair' and record server-stored 'vision'
  assert.deepEqual(voteBody.obstacle.clearedByGroups, ['vision'])
  const storedDoc = await globalThis.__ACCESSPATH_MOCK_DB__.collection('obstacles').findOne({ _id: 'obs_spoof_test' })
  assert.equal(storedDoc.confirmations[0].group, 'vision')

  // 5 more registrations from the same IP -> 4 succeed (total 5), 6th returns 429
  for (let i = 1; i <= 4; i++) {
    const r = await accountPost(new Request('http://localhost/api/account', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '192.0.2.50' },
      body: JSON.stringify({
        action: 'register',
        accessibilityGroup: 'vision',
        name: `User ${i}`,
        email: `user-${i}@example.com`,
        password: 'VerySecurePassword123!',
      }),
    }))
    assert.equal(r.status, 200)
  }
  const sixthReg = await accountPost(new Request('http://localhost/api/account', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '192.0.2.50' },
    body: JSON.stringify({
      action: 'register',
      accessibilityGroup: 'vision',
      name: 'Sybil 6',
      email: 'sybil-6@example.com',
      password: 'VerySecurePassword123!',
    }),
  }))
  assert.equal(sixthReg.status, 429)
  assert.equal(sixthReg.headers.get('Cache-Control'), 'no-store')
  assert.ok(Number(sixthReg.headers.get('Retry-After')) > 0)
})

test('POST /api/routes enforces Cache-Control: no-store on all responses and marks Valhalla comparison experimental', async (t) => {
  const originalFetch = globalThis.fetch
  const prevToken = process.env.AI_ANALYZE_TOKEN
  const prevGoogle = process.env.GOOGLE_MAPS_DEMO_API
  const prevOrs = process.env.OPEN_ROUTE_SERVICE
  process.env.AI_ANALYZE_TOKEN = 'route-test-token'
  process.env.GOOGLE_MAPS_DEMO_API = 'google-test-key'
  delete process.env.OPEN_ROUTE_SERVICE

  t.after(() => {
    globalThis.fetch = originalFetch
    for (const [k, v] of [
      ['AI_ANALYZE_TOKEN', prevToken],
      ['GOOGLE_MAPS_DEMO_API', prevGoogle],
      ['OPEN_ROUTE_SERVICE', prevOrs],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  // Unauthenticated error response still has Cache-Control: no-store
  const unauth = await routesPost(new Request('http://localhost/api/routes', { method: 'POST', body: '{}' }))
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get('Cache-Control'), 'no-store')

  // Mock Google Routes response
  globalThis.fetch = async (url) => {
    if (String(url).includes('routes.googleapis.com')) {
      return Response.json({
        routes: [{
          distanceMeters: 420,
          duration: '360s',
          polyline: { geoJsonLinestring: { coordinates: [[100.6295, 13.7563], [100.6310, 13.7575]] } },
          legs: [{ steps: [] }],
          warnings: [],
        }],
      })
    }
    return Response.json({
      trip: {
        summary: { length: 0.45, time: 380 },
        legs: [{ shape: 'g}gsA_~wdR??', maneuvers: [] }],
      },
    })
  }

  const okRes = await routesPost(new Request('http://localhost/api/routes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer route-test-token' },
    body: JSON.stringify({
      origin: { lat: 13.7563, lng: 100.6295 },
      destination: { lat: 13.7575, lng: 100.6310 },
      wheelchair: true,
    }),
  }))
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get('Cache-Control'), 'no-store')

  // Valhalla comparison branch includes no-store and experimental header
  const valhallaRes = await routesPost(new Request('http://localhost/api/routes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer route-test-token' },
    body: JSON.stringify({
      origin: { lat: 13.7563, lng: 100.6295 },
      destination: { lat: 13.7575, lng: 100.6310 },
      comparison: 'wheelchair',
    }),
  }))
  assert.equal(valhallaRes.headers.get('Cache-Control'), 'no-store')
  assert.equal(valhallaRes.headers.get('X-AccessPath-Feature-Tier'), 'experimental')
})

test('explicit groups, legacy confirmation, section scope and expiry, then cross-profile clearance', async t => {
  globalThis.__ACCESSPATH_MOCK_DB__.reset()
  registrationRateLimiter.reset()
  const old = { MONGODB_URI: process.env.MONGODB_URI, AI_ANALYZE_TOKEN: process.env.AI_ANALYZE_TOKEN }
  process.env.MONGODB_URI='mongodb://mock-in-memory'
  process.env.AI_ANALYZE_TOKEN='test'
  t.after(()=>{ for (const [k,v] of Object.entries(old)) {
    if (v === undefined) delete process.env[k]
    else process.env[k]=v
  } })
  const request = (payload, cookie='', method='POST')=>new Request('http://localhost/api/test?campus=huamak',{
    headers:{ authorization:'Bearer test',cookie,'Content-Type':'application/json' },
    method, body: payload && JSON.stringify(payload)
  })
  const register = (id,accessibilityGroup)=>accountPost(request({
    action:'register', name:id, email:id+'@example.test',password:'MockProfileOnly123!',accessibilityGroup
  }))
  assert.equal((await register('missing')).status,400)
  const cookies = []
  for(const group of ['vision','mobility','wheelchair']){
    const response=await register(group,group)
    assert.equal(response.status,200)
    cookies.push(response.headers.get('set-cookie').split(';')[0])
  }
  const db = globalThis.__ACCESSPATH_MOCK_DB__
  const accounts = db.collection('accounts')
  const legacy = accounts.docs.get('vision@example.test')
  legacy.accessibilityGroup='wheelchair'
  delete legacy.groupConfirmed
  const vote={id:'wall',action:'cleared',group:'wheelchair'}
  assert.equal(publicAccount(legacy).accessibilityGroup,undefined)
  assert.equal((await obstaclePost(request(vote,cookies[0]))).status,409)
  assert.equal((await accountPatch(request({accessibilityGroup:'vision'},cookies[0],'PATCH'))).status,200)
  const section = {campus:'huamak',group:'vision',start:[13.7556,100.6258],end:[13.7556,100.6263]}
  assert.equal((await passagePost(request(section))).status,401)
  assert.equal((await passagePost(request(section,cookies[1]))).status,409)
  assert.equal((await passagePost(request({...section,end:section.start},cookies[0]))).status,400)
  assert.equal((await passagePost(request({...section,campus:'suvarnabhumi'},cookies[0]))).status,400)
  assert.equal((await passagePost(request(section,cookies[0]))).status,200)
  assert.equal((await passagePost(request({...section,start:section.end,end:section.start},cookies[0]))).status,200)
  const read=async()=> (await (await passageGet(request(undefined,'','GET'))).json()).passages
  const rows=await read()
  assert.equal(rows.length,1)
  assert.deepEqual(Object.keys(rows[0]).sort(),['campus','end','group','observedAt','start'])
  const stored = [...db.collection('passages').docs.values()][0]
  assert.deepEqual(Object.keys(stored).sort(),['_id','campus','end','expiresAt','group','observedAt','start'])
  stored.expiresAt=new Date(0)
  assert.equal((await read()).length,0)
  db.collection('obstacles').docs.set('wall',{_id:'wall',version:1, confirmations:[],obstacle:{
    id:'wall',type:'Other',duration:'temporary',observedAt:new Date().toISOString(),archived:false,
    reports:[{reporterId:'r',impacts:{wheelchair:'impassable',vision:'passable',mobility:'passable'}}],
    clearedCount:0,stillThereCount:0,clearedByGroups:[]
  }})
  for(const [i,cookie] of cookies.entries()){
    const result = await obstaclePost(request(vote,cookie))
    assert.equal(result.status,200)
    assert.equal((await result.json()).obstacle.archived,i===2)
  }
})
