import { readFile } from 'node:fs/promises'
import { getDatabase } from './accesspath-db'
import type { OsmCampus, OsmFeature } from './osm-accessibility'

const sources = ['survey','au','crosswalk','flood','goodwalk','riskpoint','osm']
type Snapshot = { _id: string; campus: OsmCampus; source: string; importedAt: string; truncated: boolean; features: OsmFeature[] }
async function readCampus(campus: OsmCampus) {
  const db = process.env.PATH_DATA_STORE === 'mongo' ? await getDatabase() : undefined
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
    if (s.truncated || features.length + s.features.length > 2000) truncated = true
    for (const f of s.features.slice(0,2000-features.length)) {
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
