import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { MongoClient } from 'mongodb'
import { scanOsmPbf } from '../lib/osm-pbf-reader.mjs'
import { quantify } from '../lib/path-metrics.ts'
import { parseCsv } from '../lib/path-import.mjs'
import { convertThaiDataset } from '../lib/thai-data-converter.mjs'

const ACCESS_KEYS = [
  'wheelchair', 'ramp:wheelchair', 'ramp', 'kerb', 'kerb:height',
  'incline', 'tactile_paving', 'traffic_signals:sound', 'step_count',
]
const KEEP_KEYS = [
  'highway', ...ACCESS_KEYS,
  'width', 'surface', 'smoothness', 'lit', 'covered', 'sidewalk',
  'footway', 'crossing', 'foot', 'access', 'bridge', 'tunnel', 'layer',
]
const WALK_HIGHWAYS = new Set(['footway', 'pedestrian', 'path', 'steps'])
const ROUGH_SMOOTHNESS = new Set(['bad', 'very_bad', 'horrible', 'very_horrible', 'impassable'])

function loadEnv() {
  if (!existsSync('.env')) return
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
  }
}

function inThailand(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= 5 && lat <= 21 && lon >= 97 && lon <= 106
}

function pickTags(raw) {
  if (!raw) return null
  const out = {}
  let count = 0
  for (const k of KEEP_KEYS) {
    const v = raw[k]
    if (typeof v === 'string' && v.trim()) {
      out[k] = v.trim().toLowerCase().slice(0, 120)
      count++
    }
  }
  return count > 0 ? out : null
}

function isInterestingOsm(rawTags, isWay) {
  if (!rawTags) return false
  if (rawTags.area === 'yes') return false
  if (rawTags.highway === 'steps') return true
  if (ACCESS_KEYS.some(k => rawTags[k])) return true
  if (!isWay && rawTags.highway === 'crossing') return true
  if (isWay && WALK_HIGHWAYS.has(rawTags.highway)) {
    if (rawTags.width || rawTags.lit || rawTags.covered || ROUGH_SMOOTHNESS.has(rawTags.smoothness)) return true
  }
  return false
}

function toFeatureDoc({ id, source, region, name, coords, geometry, tags, importedAt }) {
  const [lat, lon] = coords
  const q = quantify(tags, geometry)
  const doc = {
    _id: id,
    id,
    source,
    region,
    name: String(name || tags.highway || source).slice(0, 150),
    location: { type: 'Point', coordinates: [lon, lat] },
    coords: [lat, lon],
    tags,
    ...q,
    importedAt,
  }
  if (geometry && geometry.length > 1) doc.geometry = geometry
  return doc
}

async function extractOsmThailand(pbfPath, importedAt) {
  console.log('Pass 1: scanning OSM PBF nodes & accessibility ways...')
  const docs = []
  const keptWays = []
  const neededNodes = new Set()

  await scanOsmPbf(pbfPath, {
    onNode(id, lat, lon, rawTags) {
      if (!rawTags || !inThailand(lat, lon)) return
      if (!isInterestingOsm(rawTags, false)) return
      const tags = pickTags(rawTags)
      if (!tags) return
      const name = rawTags['name:en'] || rawTags.name || (tags.highway === 'steps' ? 'Steps' : tags.highway || 'OSM Accessibility')
      docs.push(toFeatureDoc({
        id: `osm/node/${id}`,
        source: 'osm',
        region: 'thailand',
        name,
        coords: [lat, lon],
        tags,
        importedAt,
      }))
    },
    onWay({ id, tags: rawTags, refs }) {
      if (!rawTags || !refs.length || !isInterestingOsm(rawTags, true)) return
      const tags = pickTags(rawTags)
      if (!tags) return
      // Cap geometry points per way to 200 to keep MongoDB docs compact
      const sampledRefs = refs.length <= 200 ? refs : refs.filter((_, i) => i === 0 || i === refs.length - 1 || i % Math.ceil(refs.length / 200) === 0)
      for (const ref of sampledRefs) neededNodes.add(ref)
      const name = rawTags['name:en'] || rawTags.name || (tags.highway === 'steps' ? 'Steps' : tags.highway || 'OSM Path')
      keptWays.push({ id, name, tags, refs: sampledRefs })
    },
  })

  console.log(`Pass 1 done: ${docs.length} OSM nodes, ${keptWays.length} OSM ways (resolving ${neededNodes.size} node coords)...`)
  const nodeCoords = new Map()
  if (neededNodes.size > 0) {
    await scanOsmPbf(pbfPath, {
      onNode(id, lat, lon) {
        if (neededNodes.has(id) && inThailand(lat, lon)) {
          nodeCoords.set(id, [lat, lon])
        }
      },
    })
  }

  let waysResolved = 0
  for (const w of keptWays) {
    const geometry = []
    for (const ref of w.refs) {
      const pt = nodeCoords.get(ref)
      if (pt) geometry.push(pt)
    }
    if (geometry.length === 0) continue
    const coords = geometry[Math.floor(geometry.length / 2)]
    docs.push(toFeatureDoc({
      id: `osm/way/${w.id}`,
      source: 'osm',
      region: 'thailand',
      name: w.name,
      coords,
      geometry: geometry.length > 1 ? geometry : undefined,
      tags: w.tags,
      importedAt,
    }))
    waysResolved++
  }
  console.log(`Pass 2 done: resolved ${waysResolved}/${keptWays.length} OSM ways. Total OSM features: ${docs.length}`)
  return docs
}

function featureCollectionToDocs(fc, source, region, importedAt) {
  const docs = []
  for (const f of fc.features) {
    const g = f.geometry
    if (!g) continue
    const pts = g.type === 'Point' ? [[g.coordinates[1], g.coordinates[0]]]
      : g.type === 'LineString' ? g.coordinates.map(([lon, lat]) => [lat, lon]) : []
    if (!pts.length) continue
    const coords = pts[Math.floor(pts.length / 2)]
    if (!inThailand(coords[0], coords[1])) continue
    const props = f.properties || {}
    const tags = {}
    for (const [k, v] of Object.entries(props)) {
      if (k === 'name') continue
      if (typeof v === 'string' || typeof v === 'number') tags[k] = String(v).trim().toLowerCase()
    }
    if (!Object.keys(tags).length) tags.highway = source === 'crosswalk' ? 'crossing' : 'footway'
    docs.push(toFeatureDoc({
      id: `${source}/${f.id}`,
      source,
      region,
      name: props.name || tags.highway || source,
      coords,
      geometry: pts.length > 1 ? pts : undefined,
      tags,
      importedAt,
    }))
  }
  return docs
}

async function loadLocalThaiDatasets(importedAt) {
  const all = []
  const rawDir = resolve('data/raw')

  // 1. All 50 Bangkok district crosswalks
  const cwPath = resolve(rawDir, 'crosswalk-bangkok-50.csv')
  if (existsSync(cwPath)) {
    const { featureCollection } = convertThaiDataset(await readFile(cwPath, 'utf8'), {
      campus: 'thailand', preset: 'crosswalk', filePath: cwPath,
    })
    const docs = featureCollectionToDocs(featureCollection, 'crosswalk', 'bangkok', importedAt)
    console.log(`Loaded Bangkok 50-district crosswalks: ${docs.length}`)
    all.push(...docs)
  }

  // 2. All Bangkok pedestrian bridges
  const brPath = resolve(rawDir, 'pedestrian-bridges-bkk.csv')
  if (existsSync(brPath)) {
    const rows = parseCsv(await readFile(brPath, 'utf8'))
    let count = 0
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const lat = Number(r.lat ?? r.latitude ?? r.Latitude)
      const lon = Number(r.lon ?? r.lng ?? r.longitude ?? r.Longitude)
      if (!inThailand(lat, lon)) continue
      const tags = { highway: 'steps', bridge: 'yes' }
      const w = Number(r.width ?? r.widthM ?? r['ความกว้าง'])
      if (Number.isFinite(w) && w > 0 && w < 20) tags.width = String(w)
      const id = r.id || r.code || `bkk-bridge-${i + 1}`
      const name = `[BMA Bridge] ${r.name || r.title || r.location || r['ชื่อสะพานลอย'] || id}`.slice(0, 140)
      all.push(toFeatureDoc({ id: `riskpoint/${id}`, source: 'riskpoint', region: 'bangkok', name, coords: [lat, lon], tags, importedAt }))
      count++
    }
    console.log(`Loaded Bangkok pedestrian bridges: ${count}`)
  }

  // 3. All Bangkok flood risk points
  for (const fn of ['flood-bangkok.csv', 'risk-flood-point-bkk.csv']) {
    const p = resolve(rawDir, fn)
    if (!existsSync(p)) continue
    const { featureCollection } = convertThaiDataset(await readFile(p, 'utf8'), {
      campus: 'thailand', preset: 'flood', filePath: p,
    })
    const docs = featureCollectionToDocs(featureCollection, 'flood', 'bangkok', importedAt)
    console.log(`Loaded ${fn}: ${docs.length}`)
    all.push(...docs)
  }

  // 4. All Bangkok overpass & bus stop risk points
  const rpGeo = resolve(rawDir, 'risk-overpass-busstop-bkk-wgs84.geojson')
  if (existsSync(rpGeo)) {
    const { featureCollection } = convertThaiDataset(await readFile(rpGeo, 'utf8'), {
      campus: 'thailand', preset: 'riskpoint', filePath: rpGeo,
    })
    const docs = featureCollectionToDocs(featureCollection, 'riskpoint', 'bangkok', importedAt)
    console.log(`Loaded Bangkok overpass/busstop riskpoints: ${docs.length}`)
    all.push(...docs)
  }

  // 5. Provincial Sisaket pedestrian bridges (data.go.th)
  const skPath = resolve(rawDir, 'prov-sisaket-bridges.csv')
  if (existsSync(skPath)) {
    const rows = parseCsv(await readFile(skPath, 'utf8'))
    let count = 0
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const lat = Number(r.Latitude)
      const lon = Number(r.Longitude)
      if (!inThailand(lat, lon)) continue
      const name = `[Sisaket Bridge] ${r['ชื่อบริเวณที่ติดตั้ง'] || r['ชื่อทางหลวง'] || `bridge-${i + 1}`}`
      all.push(toFeatureDoc({
        id: `riskpoint/sisaket-bridge-${i + 1}`,
        source: 'riskpoint',
        region: 'sisaket',
        name,
        coords: [lat, lon],
        tags: { highway: 'steps', bridge: 'yes' },
        importedAt,
      }))
      count++
    }
    console.log(`Loaded Sisaket bridges: ${count}`)
  }

  // 6. Traffy Fondue (Hua Mak / Bangkok)
  const traffyGeo = resolve('data/prepared/huamak-traffy.geojson')
  if (existsSync(traffyGeo)) {
    const fc = JSON.parse(await readFile(traffyGeo, 'utf8'))
    const docs = featureCollectionToDocs(fc, 'riskpoint', 'bangkok', importedAt)
    console.log(`Loaded Traffy Fondue accessibility tickets: ${docs.length}`)
    all.push(...docs)
  }

  return all
}

function summarize(docs) {
  const bySource = {}
  const byRegion = {}
  const metrics = {}
  const conditions = {}
  let wheelchairBlocks = 0
  for (const d of docs) {
    bySource[d.source] = (bySource[d.source] || 0) + 1
    byRegion[d.region] = (byRegion[d.region] || 0) + 1
    if (d.possibleWheelchairBlock) wheelchairBlocks++
    for (const c of (d.conditions || [])) conditions[c] = (conditions[c] || 0) + 1
    for (const [k, v] of Object.entries(d.metrics || {})) {
      if (v !== null && v !== undefined) metrics[k] = (metrics[k] || 0) + 1
    }
  }
  return { total: docs.length, bySource, byRegion, wheelchairBlocks, conditions, metrics }
}

async function upsertMongo(docs) {
  const uri = process.env.MONGODB_URI?.trim()
  if (!uri) throw new Error('MONGODB_URI is required to import into MongoDB')
  const dbName = process.env.MONGODB_DB?.trim() || 'accesspath'
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 })
  await client.connect()
  try {
    const db = client.db(dbName)
    const col = db.collection('pathFeatures')
    await col.createIndex({ location: '2dsphere' })
    await col.createIndex({ source: 1, region: 1 })
    const BATCH = 1000
    let upserted = 0
    for (let i = 0; i < docs.length; i += BATCH) {
      const slice = docs.slice(i, i + BATCH)
      await col.bulkWrite(
        slice.map(doc => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } })),
        { ordered: false }
      )
      upserted += slice.length
      if (upserted % 10000 === 0 || upserted === docs.length) {
        console.log(`MongoDB pathFeatures upserted: ${upserted}/${docs.length}`)
      }
    }
    const totalInDb = await col.countDocuments()
    console.log(`MongoDB pathFeatures total documents: ${totalInDb}`)
  } finally {
    await client.close()
  }
}

async function main() {
  loadEnv()
  const skipMongo = process.argv.includes('--dry-run')
  const importedAt = new Date().toISOString()
  const dedup = new Map()

  const pbfPath = resolve('data/raw/thailand-latest.osm.pbf')
  if (existsSync(pbfPath)) {
    for (const d of await extractOsmThailand(pbfPath, importedAt)) dedup.set(d._id, d)
  } else {
    console.log('Warning: thailand-latest.osm.pbf not found, skipping nationwide OSM.')
  }

  for (const d of await loadLocalThaiDatasets(importedAt)) dedup.set(d._id, d)

  const docs = [...dedup.values()]
  const summary = { importedAt, ...summarize(docs) }
  console.log('\n=== SUMMARY ===\n' + JSON.stringify(summary, null, 2))

  const summaryPath = resolve('data/prepared/thailand-summary.json')
  await mkdir(dirname(summaryPath), { recursive: true })
  await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8')

  if (!skipMongo) {
    await upsertMongo(docs)
  }
}

main().catch(err => {
  console.error(err?.stack || err)
  process.exitCode = 1
})
