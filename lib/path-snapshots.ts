import { readFile } from 'node:fs/promises'
import type { Db } from 'mongodb'
import { getDatabase } from './accesspath-db'
import { OSM_CAMPUSES, parseThailandBbox, type Bbox, type OsmCampus, type OsmFeature } from './osm-accessibility'

export { parseThailandBbox, type Bbox }

const sources = ['survey','au','crosswalk','flood','goodwalk','riskpoint','osm','chiangmai']
const MAX_FEATURES = 2000
const MAX_BBOX_CACHE = 100

type Snapshot = { _id: string; campus: OsmCampus; source: string; importedAt: string; truncated: boolean; features: OsmFeature[] }
export type PathFeatureDoc = OsmFeature & {
  _id: string
  source: string
  region: string
  importedAt: string
  location: { type: 'Point'; coordinates: [number, number] }
  metrics?: Record<string, number | null>
  verified?: boolean
  conditions?: string[]
  trialPoints?: Record<string, number | null>
  possibleWheelchairBlock?: boolean
}
export type PathFeatureOut = Omit<PathFeatureDoc, '_id' | 'location'>

let indexesReady: Promise<void> | undefined
export async function ensurePathFeatureIndexes(db: Db) {
  indexesReady ??= (async () => {
    const col = db.collection<PathFeatureDoc>('pathFeatures')
    await Promise.all([
      col.createIndex({ location: '2dsphere' }),
      col.createIndex({ source: 1, region: 1 }),
    ])
  })().catch(error => { indexesReady = undefined; throw error })
  return indexesReady
}

async function queryPathFeaturesMongo(bbox: Bbox): Promise<{ features: PathFeatureOut[]; truncated: boolean }> {
  const [south, west, north, east] = bbox
  const db = await getDatabase()
  await ensurePathFeatureIndexes(db)
  const docs = await db.collection<PathFeatureDoc>('pathFeatures')
    .find({
      location: {
        $geoWithin: {
          $geometry: {
            type: 'Polygon',
            coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
          },
        },
      },
    }, { projection: { _id: 0, location: 0 } })
    .limit(MAX_FEATURES + 1)
    .toArray()
  const truncated = docs.length > MAX_FEATURES
  return {
    features: (truncated ? docs.slice(0, MAX_FEATURES) : docs) as unknown as PathFeatureOut[],
    truncated,
  }
}

const bboxCache = new Map<string, { until: number; data: Promise<{ features: PathFeatureOut[]; truncated: boolean }> }>()
export function readPathFeaturesByBbox(bbox: Bbox) {
  const key = bbox.map(n => n.toFixed(4)).join(',')
  const hit = bboxCache.get(key)
  if (hit && hit.until > Date.now()) return hit.data
  if (bboxCache.size >= MAX_BBOX_CACHE) {
    const oldest = bboxCache.keys().next().value
    if (oldest) bboxCache.delete(oldest)
  }
  const data = queryPathFeaturesMongo(bbox)
  bboxCache.set(key, { until: Date.now() + 60_000, data })
  void data.catch(() => bboxCache.delete(key))
  return data
}

async function readCampus(campus: OsmCampus) {
  const useMongo = process.env.PATH_DATA_STORE === 'mongo'
  if (useMongo) {
    const [lat, lon] = OSM_CAMPUSES[campus]
    const spatial = await queryPathFeaturesMongo([lat - 0.01, lon - 0.01, lat + 0.01, lon + 0.01])
    if (spatial.features.length > 0) return spatial
  }
  const db = useMongo ? await getDatabase() : undefined
  const snapshots = await Promise.all(sources.map(async source => {
    if (db) return db.collection<Snapshot>('pathSnapshots').findOne({_id:campus+'/'+source})
    try {
      return JSON.parse(await readFile('.path-data/'+campus+'-'+source+'.json','utf8')) as Snapshot
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }))
  const features: (OsmFeature & { importedAt: string; source: string })[] = []
  let truncated = false
  for (const s of snapshots) {
    if (!s || s.campus !== campus) continue
    if (s.truncated || features.length + s.features.length > MAX_FEATURES) truncated = true
    for (const f of s.features.slice(0,MAX_FEATURES-features.length)) {
      features.push({...f, importedAt:s.importedAt, source:s.source })
    }
  }
  return {features,truncated}
}

const cache = new Map<OsmCampus,{until:number;data:ReturnType<typeof readCampus>}>()
export function readSnapshots(campus: OsmCampus) {
  const hit = cache.get(campus)
  if (hit && hit.until > Date.now()) return hit.data
  const data = readCampus(campus)
  cache.set(campus,{until:Date.now()+60_000,data})
  void data.catch(()=>cache.delete(campus))
  return data
}
