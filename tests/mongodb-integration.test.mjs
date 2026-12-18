import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { MongoClient, MongoServerError } from 'mongodb'

registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith('./') &&
      !specifier.endsWith('.ts') &&
      (context.parentURL?.endsWith('/lib/obstacles.ts') ||
        context.parentURL?.endsWith('/lib/obstacle-lifecycle.ts') ||
        context.parentURL?.endsWith('/lib/accounts.ts'))
    ) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})

const { saveObstacle, changeObstacle, ObstacleWriteConflictError } = await import('../lib/obstacles.ts')
const {
  consumeLimit,
  makeAccount,
  updateAccountAccessibilityGroup,
} = await import('../lib/accounts.ts')

// A unique test DB keeps concurrent runs and existing test data isolated (<= 38 bytes for Atlas).
const TEST_DB_NAME = 'accesspath_test_' + crypto.randomUUID().replaceAll('-', '').slice(0, 12)

function loadMongoUri() {
  const fromEnv = process.env.MONGODB_TEST_URI?.trim() || process.env.MONGODB_URI?.trim()
  if (fromEnv) return fromEnv
  try {
    const raw = readFileSync(new URL('../.env', import.meta.url), 'utf8')
    const vars = new Map()
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const key = trimmed.slice(0, eq).trim()
      let val = trimmed.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      vars.set(key, val)
    }
    return vars.get('MONGODB_TEST_URI') || vars.get('MONGODB_URI') || ''
  } catch {
    return ''
  }
}

function makeObstacleInput(overrides = {}) {
  const now = new Date().toISOString()
  return {
    id: overrides.id ?? 'int_obs_01',
    campus: overrides.campus ?? 'huamak',
    title: overrides.title ?? 'Integration test obstacle',
    locationName: overrides.locationName ?? 'Hua Mak Walkway',
    coords: overrides.coords ?? [13.7563, 100.6295],
    type: overrides.type ?? 'Sidewalk obstruction / vendor',
    duration: overrides.duration ?? 'temporary',
    ...(overrides.pathContext ? { pathContext: overrides.pathContext } : {}),
    tags: overrides.tags ?? ['narrow_sidewalk'],
    reports: overrides.reports ?? [
      {
        id: 'rep_int_01',
        reporterId: 'user_int_a',
        reporterName: 'Alice Int',
        reporterGroup: 'wheelchair',
        timestamp: now,
        impacts: { wheelchair: 'impassable', vision: 'difficult', mobility: 'difficult' },
        description: 'Blocked walkway in integration test',
      },
    ],
    stillThereCount: 0,
    clearedCount: 0,
    clearedByGroups: [],
    updatedAt: now,
    ...overrides,
  }
}

async function cleanupCollections(db) {
  for (const name of ['obstacles', 'accounts', 'sessions', 'usage_limits']) {
    await db.collection(name).drop().catch(error => { if (error.code !== 26) throw error })
  }
}

test('Real MongoDB integration suite on a unique per-run database', async (t) => {
  const uri = loadMongoUri()
  if (!uri) {
    t.skip('Neither MONGODB_TEST_URI nor MONGODB_URI is configured')
    return
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8_000, maxPoolSize: 10 })
  let db

  try {
    await client.connect()
    db = client.db(TEST_DB_NAME)
    assert.equal(db.databaseName, TEST_DB_NAME)
    const obstacles = db.collection('obstacles')
    const accounts = db.collection('accounts')
    const usageLimits = db.collection('usage_limits')

    await obstacles.createIndexes([
      { key: { location: '2dsphere' } },
      { key: { 'obstacle.campus': 1, updatedAt: -1 } },
    ])

    await t.test('(1) 2dsphere index & $near query within 20 m distinguishes 10 m match vs 35 m non-match', async () => {
      const originLat = 13.7563
      const originLng = 100.6295
      const tenMetersNorth = originLat + 10 / 111_320
      const thirtyFiveMetersNorth = originLat + 35 / 111_320

      await saveObstacle(
        obstacles,
        makeObstacleInput({
          id: 'geo_near_10m',
          coords: [tenMetersNorth, originLng],
          pathContext: 'ground_sidewalk',
          reports: [{
            id: 'rep_geo_10',
            reporterId: 'user_geo',
            reporterName: 'Geo User',
            timestamp: new Date().toISOString(),
            impacts: { wheelchair: 'impassable', vision: 'passable', mobility: 'difficult' },
            description: '10m away',
          }],
        }),
        { id: 'user_geo', name: 'Geo User' }
      )

      await saveObstacle(
        obstacles,
        makeObstacleInput({
          id: 'geo_far_35m',
          coords: [thirtyFiveMetersNorth, originLng],
          reports: [{
            id: 'rep_geo_35',
            reporterId: 'user_geo',
            reporterName: 'Geo User',
            timestamp: new Date().toISOString(),
            impacts: { wheelchair: 'impassable', vision: 'passable', mobility: 'difficult' },
            description: '35m away',
          }],
        }),
        { id: 'user_geo', name: 'Geo User' }
      )

      const nearDocs = await obstacles.find({
        'obstacle.campus': 'huamak',
        'obstacle.type': 'Sidewalk obstruction / vendor',
        location: {
          $near: {
            $geometry: { type: 'Point', coordinates: [originLng, originLat] },
            $maxDistance: 20,
          },
        },
        'obstacle.reports.timestamp': { $gte: new Date(Date.now() - 30 * 86_400_000).toISOString() },
      }).limit(5).toArray()

      const ids = nearDocs.map((doc) => doc._id)
      assert.deepEqual(ids, ['geo_near_10m'])
      assert.equal(nearDocs[0].obstacle.pathContext, 'ground_sidewalk')
    })

    await t.test('(2) Optimistic locking (version) handles concurrent updates without losing reports or confirmations', async () => {
      const base = makeObstacleInput({
        id: 'occ_concurrent_01',
        reports: [{
          id: 'rep_occ_init',
          reporterId: 'user_init',
          reporterName: 'Init User',
          timestamp: new Date().toISOString(),
          impacts: { wheelchair: 'impassable', vision: 'difficult', mobility: 'difficult' },
          description: 'Initial report',
        }],
      })
      await saveObstacle(obstacles, base, { id: 'user_init', name: 'Init User' })

      // Fire two concurrent saveObstacle writes from distinct reporters
      const writeA = saveObstacle(
        obstacles,
        makeObstacleInput({
          id: 'occ_concurrent_01',
          reports: [{ ...base.reports[0], id: 'rep_occ_a', reporterId: 'user_occ_a', reporterName: 'Concurrent A' }],
        }),
        { id: 'user_occ_a', name: 'Concurrent A' }
      )
      const writeB = saveObstacle(
        obstacles,
        makeObstacleInput({
          id: 'occ_concurrent_01',
          reports: [{ ...base.reports[0], id: 'rep_occ_b', reporterId: 'user_occ_b', reporterName: 'Concurrent B' }],
        }),
        { id: 'user_occ_b', name: 'Concurrent B' }
      )
      await Promise.all([writeA, writeB])

      const afterReports = await obstacles.findOne({ _id: 'occ_concurrent_01' })
      assert.equal(afterReports.obstacle.reports.length, 3)
      assert.equal(afterReports.version, 3)

      // Fire two concurrent changeObstacle confirmations simultaneously
      const [vote1, vote2] = await Promise.all([
        changeObstacle(obstacles, 'occ_concurrent_01', 'still_there', { id: 'v1', group: 'wheelchair', role: 'user' }),
        changeObstacle(obstacles, 'occ_concurrent_01', 'cleared', { id: 'v2', group: 'vision', role: 'user' }),
      ])
      assert.equal(vote1.status, 200)
      assert.equal(vote2.status, 200)

      const afterVotes = await obstacles.findOne({ _id: 'occ_concurrent_01' })
      assert.equal(afterVotes.version, 5)
      assert.equal(afterVotes.obstacle.stillThereCount, 1)
      assert.equal(afterVotes.obstacle.clearedCount, 1)
      assert.deepEqual(afterVotes.obstacle.clearedByGroups, ['vision'])
      assert.equal(afterVotes.confirmations.length, 2)
    })

    await t.test('(3) Real MongoDB E11000 duplicate key error on accounts email unique index & 7-day group cooldown', async () => {
      const acc1 = await makeAccount('dup-test@example.com', 'First User', 'StrongPassword1234!', 'vision')
      await accounts.insertOne(acc1)

      const acc2 = await makeAccount('dup-test@example.com', 'Second User', 'AnotherPassword1234!', 'wheelchair')
      await assert.rejects(
        () => accounts.insertOne(acc2),
        (err) => err instanceof MongoServerError && err.code === 11000
      )

      // Immediate group change fails with 429
      const blocked = await updateAccountAccessibilityGroup(accounts, 'dup-test@example.com', 'mobility')
      assert.equal(blocked.status, 429)

      // Backdating groupUpdatedAt by 8 days allows group update
      const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000)
      await accounts.updateOne({ _id: 'dup-test@example.com' }, { $set: { groupUpdatedAt: eightDaysAgo } })
      const updated = await updateAccountAccessibilityGroup(accounts, 'dup-test@example.com', 'mobility')
      assert.equal(updated.status, 200)
      assert.equal((await accounts.findOne({ _id: 'dup-test@example.com' })).accessibilityGroup, 'mobility')
    })

    await t.test('(4) Archived -> reopenFrom rejects stale timestamp and reopens on match with confirmationHistory', async () => {
      const base = makeObstacleInput({
        id: 'reopen_int_01',
        duration: 'temporary',
        reports: [{
          id: 'rep_reopen_1',
          reporterId: 'user_r1',
          reporterName: 'Reporter 1',
          timestamp: new Date().toISOString(),
          impacts: { wheelchair: 'impassable', vision: 'passable', mobility: 'passable' },
          description: 'Temporary barrier',
        }],
      })
      await saveObstacle(obstacles, base, { id: 'user_r1', name: 'Reporter 1' })

      // Confirm once, then second reporter adds report while active -> must NOT wipe counts
      assert.equal(
        (await changeObstacle(obstacles, 'reopen_int_01', 'cleared', { id: 'c_vis', group: 'vision', role: 'user' })).status,
        200
      )
      const activeUpdate = await saveObstacle(
        obstacles,
        makeObstacleInput({
          id: 'reopen_int_01',
          reports: [{ ...base.reports[0], id: 'rep_reopen_active_2', reporterId: 'user_r2', reporterName: 'Reporter 2' }],
        }),
        { id: 'user_r2', name: 'Reporter 2' }
      )
      assert.equal(activeUpdate.clearedCount, 1)
      assert.deepEqual(activeUpdate.clearedByGroups, ['vision'])

      // Second cleared confirmation from affected group ('wheelchair') archives the obstacle
      const archivedRes = await changeObstacle(obstacles, 'reopen_int_01', 'cleared', {
        id: 'c_wc',
        group: 'wheelchair',
        role: 'user',
      })
      assert.equal(archivedRes.status, 200)
      assert.equal(archivedRes.obstacle.archived, true)

      // Stale reopenFrom timestamp must throw ObstacleWriteConflictError
      await assert.rejects(
        () => saveObstacle(
          obstacles,
          makeObstacleInput({
            id: 'reopen_int_01',
            reopenFrom: '2020-01-01T00:00:00.000Z',
            reports: [{ ...base.reports[0], id: 'rep_reopen_bad', reporterId: 'user_r3', reporterName: 'Reporter 3' }],
          }),
          { id: 'user_r3', name: 'Reporter 3' }
        ),
        ObstacleWriteConflictError
      )

      // Matching reopenFrom timestamp reopens cleanly and records confirmationHistory
      const reopened = await saveObstacle(
        obstacles,
        makeObstacleInput({
          id: 'reopen_int_01',
          reopenFrom: archivedRes.obstacle.updatedAt,
          reports: [{ ...base.reports[0], id: 'rep_reopen_ok', reporterId: 'user_r3', reporterName: 'Reporter 3' }],
        }),
        { id: 'user_r3', name: 'Reporter 3' }
      )
      assert.equal(reopened.archived, false)
      assert.equal(reopened.clearedCount, 0)
      assert.equal(reopened.stillThereCount, 0)
      assert.deepEqual(reopened.clearedByGroups, [])

      const reopenedDoc = await obstacles.findOne({ _id: 'reopen_int_01' })
      assert.equal(reopenedDoc.confirmationHistory.length, 1)
      assert.equal(reopenedDoc.confirmationHistory[0].nextReportId, 'rep_reopen_ok')
      assert.equal(reopenedDoc.confirmationHistory[0].votes.length, 2)
      assert.equal(reopenedDoc.obstacle.reports.filter((r) => !r.inactive).length, 1)
    })

    await t.test('(5) Daily 15-report limit via consumeLimit allows 15 reports and rejects the 16th on real MongoDB', async () => {
      const limitKey = 'report:daily_cap_integration_user'
      for (let i = 1; i <= 15; i++) {
        const ok = await consumeLimit(limitKey, 15, 86_400_000, 1, usageLimits)
        assert.equal(ok, true, `Report ${i} of 15 should be allowed`)
      }
      const sixteenth = await consumeLimit(limitKey, 15, 86_400_000, 1, usageLimits)
      assert.equal(sixteenth, false, 'Report 16 should exceed the 15/day limit')
    })
  } finally {
    try {
      if (db) await cleanupCollections(db)
    } finally {
      await client.close()
    }
  }
})
