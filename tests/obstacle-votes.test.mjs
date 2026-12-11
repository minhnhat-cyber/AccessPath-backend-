import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// The application bundler resolves local TypeScript imports without extensions.
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('./') && !specifier.endsWith('.ts') && context.parentURL?.endsWith('/lib/obstacles.ts')) {
    return next(specifier + '.ts', context)
  }
  return next(specifier, context)
} })
const { saveObstacle, changeObstacle } = await import('../lib/obstacles.ts')

function memoryCollection() {
  let stored
  return {
    async findOne() { return structuredClone(stored) },
    async insertOne(doc) { stored = structuredClone(doc) },
    async replaceOne(filter, doc) {
      if (filter.version !== stored.version) return { matchedCount: 0 }
      stored = structuredClone(doc)
      return { matchedCount: 1 }
    },
    async updateOne(filter, update) {
      if (filter.version !== stored.version) return { matchedCount: 0 }
      stored = { ...stored, ...structuredClone(update.$set), version: stored.version + 1 }
      return { matchedCount: 1 }
    }
  }
}

test('report edits and simultaneous retries preserve confirmations and group-specific clearance', async () => {
  const db = memoryCollection()
  const actor = { id: 'first', name: 'First' }
  const report = { id: 'one', reporterId: actor.id, impacts: { wheelchair: 'impassable', vision: 'passable', mobility: 'passable' } }
  const input = { id: 'stairs', coords: [13, 100], tags: [], duration: 'temporary', reports: [report] }
  await saveObstacle(db, input, actor)
  const clear = (id, group) => changeObstacle(db, input.id, 'cleared', { id, group, role: 'user' })
  assert.equal((await clear('walker', 'vision')).status, 200)
  const edit = { ...input, reports: [{ ...report, id: 'two' }] }
  await Promise.all([saveObstacle(db, edit, actor), saveObstacle(db, edit, actor)])
  const doc = await db.findOne()
  assert.equal(doc.obstacle.reports.length, 2)
  assert.equal(doc.obstacle.clearedCount, 1)
  assert.equal((await clear('walker', 'vision')).status, 409)
  assert.equal((await clear('walker2', 'mobility')).obstacle.archived, false)
  assert.equal((await clear('wheelchair-user', 'wheelchair')).obstacle.archived, true)
  const archived = await saveObstacle(db, edit, actor)
  assert.equal(archived.archived, true)
  const observation = { ...input, reports: [{ ...report, id: 'three' }] }
  await assert.rejects(saveObstacle(db, observation, actor))
  const reopened = await saveObstacle(db, { ...observation, reopenFrom: archived.updatedAt }, actor)
  assert.equal(reopened.archived, false)
  assert.equal(reopened.clearedCount, 0)
  assert.equal((await db.findOne()).confirmationHistory[0].votes.length, 3)
  assert.equal(reopened.reports.filter(report => !report.inactive).length, 1)
})

test('both repositories apply identical current-vote rules when checked out together', async t => {
  const { readFile } = await import('node:fs/promises')
  const server = new URL('../lib/impactPolicy.ts', import.meta.url)
  const client = new URL('../../frontend/src/engine/impactPolicy.ts', import.meta.url)
  let clientPolicy
  try { clientPolicy = await readFile(client, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') { t.skip('Frontend repository is checked out separately'); return }
    throw error
  }
  assert.equal(clientPolicy.replaceAll('\r\n', '\n'), (await readFile(server, 'utf8')).replaceAll('\r\n', '\n'))
})
