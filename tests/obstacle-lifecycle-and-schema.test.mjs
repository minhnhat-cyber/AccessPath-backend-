import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith('./') &&
      !specifier.endsWith('.ts') &&
      (context.parentURL?.endsWith('/lib/obstacles.ts') ||
        context.parentURL?.endsWith('/lib/obstacle-lifecycle.ts'))
    ) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})

const { saveObstacle, changeObstacle, ObstacleSizeError, ObstacleWriteConflictError } = await import(
  '../lib/obstacles.ts'
)
const { withExpiry } = await import('../lib/obstacle-lifecycle.ts')
const { obstacleSchema } = await import('../lib/obstacle-schema.ts')

function memoryCollection() {
  const store = new Map()
  return {
    async findOne(filter) {
      const doc = store.get(filter._id)
      return doc ? structuredClone(doc) : null
    },
    async insertOne(doc) {
      store.set(doc._id, structuredClone(doc))
    },
    async replaceOne(filter, doc) {
      const current = store.get(filter._id)
      if (!current || filter.version !== current.version) return { matchedCount: 0 }
      store.set(filter._id, structuredClone(doc))
      return { matchedCount: 1 }
    },
    async updateOne(filter, update) {
      const current = store.get(filter._id)
      if (!current || filter.version !== current.version) return { matchedCount: 0 }
      store.set(filter._id, {
        ...current,
        ...structuredClone(update.$set),
        version: current.version + 1,
      })
      return { matchedCount: 1 }
    },
  }
}

function validPayload(overrides = {}) {
  const now = '2026-12-08T10:00:00.000Z'
  return {
    id: overrides.id ?? 'obs_huamak_01',
    campus: overrides.campus ?? 'huamak',
    title: overrides.title ?? 'Blocked sidewalk near gate',
    locationName: overrides.locationName ?? 'Hua Mak Gate 1',
    coords: overrides.coords ?? [13.7563, 100.6295],
    type: overrides.type ?? 'Sidewalk obstruction / vendor',
    duration: overrides.duration ?? 'temporary',
    tags: overrides.tags ?? ['narrow_sidewalk'],
    reports: overrides.reports ?? [
      {
        id: 'rep_01',
        reporterId: 'user_a',
        reporterName: 'Alice',
        reporterGroup: 'wheelchair',
        timestamp: now,
        impacts: { wheelchair: 'impassable', vision: 'difficult', mobility: 'difficult' },
        description: 'Vendor stall blocks ramp',
      },
    ],
    stillThereCount: overrides.stillThereCount ?? 0,
    clearedCount: overrides.clearedCount ?? 0,
    clearedByGroups: overrides.clearedByGroups ?? [],
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  }
}

test('withExpiry enforces 24h for vendor, 168h for construction, 72h default, and skips permanent/archived', () => {
  const baseMs = Date.parse('2026-12-08T00:00:00.000Z')
  const baseIso = new Date(baseMs).toISOString()

  const vendor = { ...validPayload({ type: 'Sidewalk obstruction / vendor', duration: 'temporary' }), observedAt: baseIso, adminVerified: false }
  assert.equal(withExpiry(vendor, baseMs + 23.9 * 3_600_000).expired, false)
  assert.equal(withExpiry(vendor, baseMs + 24 * 3_600_000).expired, true)

  const construction = { ...vendor, type: 'Construction / roadwork' }
  assert.equal(withExpiry(construction, baseMs + 167 * 3_600_000).expired, false)
  assert.equal(withExpiry(construction, baseMs + 168 * 3_600_000).expired, true)

  const other = { ...vendor, type: 'Other' }
  assert.equal(withExpiry(other, baseMs + 71 * 3_600_000).expired, false)
  assert.equal(withExpiry(other, baseMs + 72 * 3_600_000).expired, true)

  const permanent = { ...vendor, duration: 'permanent', expired: false }
  assert.equal(withExpiry(permanent, baseMs + 500 * 3_600_000).expired, false)

  const archived = { ...vendor, archived: true, expired: false }
  assert.equal(withExpiry(archived, baseMs + 500 * 3_600_000).expired, false)
})

test('obstacleSchema accepts valid payloads including pathContext and rejects invalid fields', () => {
  assert.equal(obstacleSchema.safeParse(validPayload()).success, true)
  for (const pathContext of [
    'ground_sidewalk',
    'stairs',
    'ramp',
    'overpass_bridge',
    'indoor_upper_floor',
    'crossing',
  ]) {
    assert.equal(obstacleSchema.safeParse(validPayload({ pathContext })).success, true)
  }
  assert.equal(obstacleSchema.safeParse(validPayload({ pathContext: 'rooftop_helipad' })).success, false)
  assert.equal(obstacleSchema.safeParse(validPayload({ coords: [95, 100] })).success, false)
  assert.equal(obstacleSchema.safeParse(validPayload({ campus: 'unknown_campus' })).success, false)
  assert.equal(obstacleSchema.safeParse(validPayload({ id: 'bad id with spaces!' })).success, false)
  assert.equal(obstacleSchema.safeParse(validPayload({ reports: [] })).success, false)

  const badPhoto = validPayload()
  badPhoto.reports[0].photo = 'https://evil.example/image.png'
  assert.equal(obstacleSchema.safeParse(badPhoto).success, false)
})

test('saveObstacle prevents a single regular user from creating a permanent obstacle, allowing admin or >=2 reporters', async () => {
  const db = memoryCollection()

  // Single regular user trying to create a permanent obstacle -> downgraded to temporary
  const userPerm = validPayload({ id: 'perm_user_attempt', duration: 'permanent', pathContext: 'stairs' })
  const createdByUser = await saveObstacle(db, userPerm, { id: 'user_a', name: 'Alice' }, 'user')
  assert.equal(createdByUser.duration, 'temporary')
  assert.equal(createdByUser.pathContext, 'stairs')

  // Same user editing again still has only 1 distinct reporter -> remains temporary
  const sameUserEdit = validPayload({
    id: 'perm_user_attempt',
    duration: 'permanent',
    reports: [{ ...userPerm.reports[0], id: 'rep_edit_1', reporterId: 'user_a' }],
  })
  const editedBySameUser = await saveObstacle(db, sameUserEdit, { id: 'user_a', name: 'Alice' }, 'user')
  assert.equal(editedBySameUser.duration, 'temporary')

  // Second distinct reporter confirming permanent -> promoted to permanent
  const secondReporter = validPayload({
    id: 'perm_user_attempt',
    duration: 'permanent',
    reports: [{ ...userPerm.reports[0], id: 'rep_second_user', reporterId: 'user_b', reporterName: 'Bob' }],
  })
  const promoted = await saveObstacle(db, secondReporter, { id: 'user_b', name: 'Bob' }, 'user')
  assert.equal(promoted.duration, 'permanent')

  // Admin creating a permanent obstacle directly -> allowed immediately
  const adminPerm = validPayload({ id: 'perm_admin_direct', duration: 'permanent' })
  const createdByAdmin = await saveObstacle(db, adminPerm, { id: 'user_a', name: 'Admin Alice' }, 'admin')
  assert.equal(createdByAdmin.duration, 'permanent')
})

test('changeObstacle enforces 404, admin-only verify/archive, clearedCount>=3 threshold, and still_there refresh', async () => {
  const db = memoryCollection()
  assert.equal((await changeObstacle(db, 'missing', 'verify', { id: 'adm', group: 'wheelchair', role: 'admin' })).status, 404)

  const input = validPayload({ id: 'perm_01', duration: 'permanent' })
  await saveObstacle(db, input, { id: 'user_a', name: 'Alice' }, 'admin')

  // Non-admin cannot verify or archive
  assert.equal((await changeObstacle(db, 'perm_01', 'verify', { id: 'u1', group: 'wheelchair', role: 'user' })).status, 403)
  assert.equal((await changeObstacle(db, 'perm_01', 'archive', { id: 'u1', group: 'wheelchair', role: 'user' })).status, 403)

  // Admin can verify, but cannot archive before 3 cleared confirmations
  const verified = await changeObstacle(db, 'perm_01', 'verify', { id: 'adm', group: 'wheelchair', role: 'admin' })
  assert.equal(verified.status, 200)
  assert.equal(verified.obstacle.adminVerified, true)

  const tooEarly = await changeObstacle(db, 'perm_01', 'archive', { id: 'adm', group: 'wheelchair', role: 'admin' })
  assert.equal(tooEarly.status, 409)

  // still_there increments count, resets expired, and blocks duplicate vote by same user
  const still = await changeObstacle(db, 'perm_01', 'still_there', { id: 'u2', group: 'vision', role: 'user' })
  assert.equal(still.status, 200)
  assert.equal(still.obstacle.stillThereCount, 1)
  assert.equal(still.obstacle.expired, false)
  assert.equal((await changeObstacle(db, 'perm_01', 'still_there', { id: 'u2', group: 'vision', role: 'user' })).status, 409)

  // Three distinct users confirm cleared -> admin can archive
  for (const uid of ['c1', 'c2', 'c3']) {
    assert.equal((await changeObstacle(db, 'perm_01', 'cleared', { id: uid, group: 'wheelchair', role: 'user' })).status, 200)
  }
  const archived = await changeObstacle(db, 'perm_01', 'archive', { id: 'adm', group: 'wheelchair', role: 'admin' })
  assert.equal(archived.status, 200)
  assert.equal(archived.obstacle.archived, true)

  // Confirmations on archived obstacle are rejected
  assert.equal((await changeObstacle(db, 'perm_01', 'still_there', { id: 'u9', group: 'mobility', role: 'user' })).status, 409)
})

test('saveObstacle preserves confirmation counts on active obstacles and only resets cycle on reopen or expiry', async () => {
  const db = memoryCollection()
  const input = validPayload({ id: 'temp_01', duration: 'temporary' })
  await saveObstacle(db, input, { id: 'user_a', name: 'Alice' })
  await changeObstacle(db, 'temp_01', 'still_there', { id: 'voter_1', group: 'wheelchair', role: 'user' })
  await changeObstacle(db, 'temp_01', 'cleared', { id: 'voter_2', group: 'vision', role: 'user' })

  // (a) Distinct second reporter adds a report while obstacle is ACTIVE -> must NOT wipe counts or confirmations
  const secondReport = {
    ...input,
    reports: [
      {
        ...input.reports[0],
        id: 'rep_02',
        reporterId: 'user_b',
        reporterName: 'Bob',
      },
    ],
  }
  const updated = await saveObstacle(db, secondReport, { id: 'user_b', name: 'Bob' })
  assert.equal(updated.stillThereCount, 1)
  assert.equal(updated.clearedCount, 1)
  assert.deepEqual(updated.clearedByGroups, ['vision'])
  const activeDoc = await db.findOne({ _id: 'temp_01' })
  assert.equal(activeDoc.confirmations.length, 2)
  assert.equal(activeDoc.confirmationHistory.length, 0)

  // (b1) When obstacle is EXPIRED, a new report starts a fresh cycle and archives previous votes in confirmationHistory
  await db.replaceOne(
    { _id: 'temp_01', version: activeDoc.version },
    { ...activeDoc, obstacle: { ...activeDoc.obstacle, expired: true } }
  )
  const reverifyReport = {
    ...input,
    reports: [
      {
        ...input.reports[0],
        id: 'rep_03',
        reporterId: 'user_c',
        reporterName: 'Carol',
      },
    ],
  }
  const reverified = await saveObstacle(db, reverifyReport, { id: 'user_c', name: 'Carol' })
  assert.equal(reverified.stillThereCount, 0)
  assert.equal(reverified.clearedCount, 0)
  assert.deepEqual(reverified.clearedByGroups, [])
  assert.equal(reverified.expired, false)
  const afterExpiryDoc = await db.findOne({ _id: 'temp_01' })
  assert.equal(afterExpiryDoc.confirmations.length, 0)
  assert.equal(afterExpiryDoc.confirmationHistory.length, 1)
  assert.equal(afterExpiryDoc.confirmationHistory[0].nextReportId, 'rep_03')
  assert.equal(afterExpiryDoc.confirmationHistory[0].votes.length, 2)

  // Exceeding 250 reports throws ObstacleSizeError
  const tooMany = validPayload({
    id: 'huge_01',
    reports: Array.from({ length: 251 }, (_, i) => ({
      ...input.reports[0],
      id: `rep_${i}`,
      reporterId: 'user_a',
    })),
  })
  await assert.rejects(() => saveObstacle(db, tooMany, { id: 'user_a', name: 'Alice' }), ObstacleSizeError)

  // (b2) Archive via cleared confirmations -> stale reopenFrom throws ObstacleWriteConflictError, matching reopenFrom resets cycle
  await changeObstacle(db, 'temp_01', 'cleared', { id: 'x1', group: 'wheelchair', role: 'user' })
  const archivedRes = await changeObstacle(db, 'temp_01', 'cleared', { id: 'x2', group: 'vision', role: 'user' })
  assert.equal(archivedRes.obstacle.archived, true)

  const badReopen = {
    ...input,
    reopenFrom: '2020-01-01T00:00:00.000Z',
    reports: [{ ...input.reports[0], id: 'rep_04', reporterId: 'user_a' }],
  }
  await assert.rejects(() => saveObstacle(db, badReopen, { id: 'user_a', name: 'Alice' }), ObstacleWriteConflictError)

  const goodReopen = {
    ...input,
    reopenFrom: archivedRes.obstacle.updatedAt,
    reports: [{ ...input.reports[0], id: 'rep_04', reporterId: 'user_a' }],
  }
  const reopened = await saveObstacle(db, goodReopen, { id: 'user_a', name: 'Alice' })
  assert.equal(reopened.archived, false)
  assert.equal(reopened.stillThereCount, 0)
  assert.equal(reopened.clearedCount, 0)
  assert.deepEqual(reopened.clearedByGroups, [])
  const reopenedDoc = await db.findOne({ _id: 'temp_01' })
  assert.equal(reopenedDoc.confirmationHistory.length, 2)
  assert.equal(reopenedDoc.confirmationHistory[1].nextReportId, 'rep_04')
  assert.equal(reopenedDoc.confirmationHistory[1].votes.length, 2)
})

for (const action of ['still_there','cleared','report']) {
  test('expiry rotates evidence once on '+action+' and keeps historical blockers as warnings',async()=>{
    const db=memoryCollection()
    const input=validPayload()
    await saveObstacle(db,input,{id:'user_a',name:'A',accessibilityGroup:'wheelchair'})
    await changeObstacle(db,input.id,'cleared',{id:'v1',role:'user',group:'wheelchair'})
    const filter={_id:input.id}
    const doc=await db.findOne(filter)
    doc.obstacle.observedAt=new Date(Date.now()-2*86400000).toISOString()
    doc.obstacle.adminVerified=true
    await db.replaceOne({...filter,version:doc.version},doc)
    const voter={id:'v1',role:'user',group:'vision'}
    if(action==='report'){
      await saveObstacle(db,{...input,reports:[{...input.reports[0],reporterId:'b',id:'new'}]},
        {id:'b',name:'Bob',accessibilityGroup:'vision'})
    } else {
      assert.equal((await changeObstacle(db,input.id,action,voter)).status,200)
    }
    const next=await db.findOne(filter)
    assert.equal(next.obstacle.adminVerified,false)
    assert.equal(next.obstacle.reports.at(-1).stale,true)
    assert.equal(next.obstacle.clearedCount,action==='cleared'?1:0)
    assert.equal(next.confirmationHistory.length,1)
    assert.equal(next.confirmationHistory[0].votes[0].group,'wheelchair')
    if(action==='cleared'){
      assert.equal((await changeObstacle(db,input.id,action,voter)).status,409)
      const result=await changeObstacle(db,input.id,action,{...voter,id:'v2',group:'wheelchair'})
      assert.equal(result.obstacle.archived,true)
      assert.equal((await db.findOne(filter)).confirmationHistory.length,1)
    }
  })
}

test('a pre-migration default wheelchair vote cannot certify clearance for that group',async()=>{
  const db=memoryCollection()
  const input=validPayload()
  await saveObstacle(db,input,{id:'user_a',name:'A'})
  const filter={_id:input.id}
  const doc=await db.findOne(filter)
  doc.obstacle.clearedCount=1
  doc.obstacle.clearedByGroups=['wheelchair']
  doc.confirmations=[{accountId:'legacy',group:'wheelchair',value:'cleared'}]
  await db.replaceOne({...filter,version:doc.version},doc)
  const result=await changeObstacle(db,input.id,'cleared',{id:'new',role:'user',group:'vision'})
  assert.equal(result.obstacle.archived,false)
  assert.deepEqual(result.obstacle.clearedByGroups,['vision'])
})
