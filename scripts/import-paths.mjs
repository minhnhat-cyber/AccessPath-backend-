import { readFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { MongoClient } from 'mongodb'
import { loadOsmAccessibility, OSM_CAMPUSES } from '../lib/osm-accessibility.ts'
import { parseCsv, prepare, mobilityStats, sources } from '../lib/path-import.mjs'

async function run() {
  const [campus, source, ...args] = process.argv.slice(2)
  if (campus === 'chiangmai' && source) {
    const stats = mobilityStats(parseCsv(await readFile(source, 'utf8')))
    console.log(JSON.stringify(stats,null,2))
    return
  }
  if (!Object.hasOwn(OSM_CAMPUSES,campus) || !sources.includes(source)) throw Error('See PATH_DATA.md for usage')
  const files = args.filter(a => !a.startsWith('--'))
  if (args.some(a => a.startsWith('--') && !['--save','--mongo'].includes(a))) throw Error('Unknown option')
  const datasets = []
  if (!files.length && source === 'osm') {
    for (const layer of ['access','paths']) {
      const result = await loadOsmAccessibility(campus,layer)
      datasets.push({type:'FeatureCollection',truncated: result.truncated, features: result.features.map(f => ({
        id: f.id, properties: { ...f.tags, name:f.name },
        geometry: f.geometry ? {type:'LineString',coordinates:f.geometry.map(([y,x])=>[x,y])}
          : {type:'Point',coordinates:[f.coords[1],f.coords[0]]}
      }))})
    }
  }
  for (const file of files) {
    const raw = (await readFile(file, 'utf8')).replace(/^\uFEFF/,'')
    const data = /\.csv$/i.test(file) ? parseCsv(raw) : JSON.parse(raw)
    if (data.campus && data.campus !== campus) throw Error('Campus mismatch')
    if (!Array.isArray(data) && data.type !== 'FeatureCollection') throw Error('Unsupported format')
    datasets.push(data)
  }
  const snapshot = prepare({type:'FeatureCollection',truncated:datasets.some(d=>d.truncated),
    features:datasets.flatMap(d=>Array.isArray(d)?d:d.features)},campus,source)
  snapshot.importedAt = new Date().toISOString()
  const {features,...summary} = snapshot
  console.log(JSON.stringify({...summary,accepted:features.length,example:features[0]?.metrics},null,2))
  if (!features.length) throw Error('No usable records. Existing snapshots unchanged.')
  const json = JSON.stringify(snapshot)
  if (features.length > 2000 || Buffer.byteLength(json) > 8_000_000) throw Error('Narrow the input area before saving')
  if (args.includes('--mongo')) {
    if (!process.env.MONGODB_URI) throw Error('MONGODB_URI not set')
    const client = new MongoClient(process.env.MONGODB_URI,{serverSelectionTimeoutMS:5000})
    try {
      const collection = client.db(process.env.MONGODB_DB?.trim() || 'accesspath').collection('pathSnapshots')
      await collection.replaceOne({_id:campus+'/'+source},snapshot,{upsert:true})
      console.log('Saved MongoDB snapshot')
    } finally { await client.close() }
  }
  if (args.includes('--save')) {
    await mkdir('.path-data',{recursive:true})
    const dest = '.path-data/'+campus+'-'+source+'.json'
    const tmp = dest+'.'+process.pid+'.tmp'
    await writeFile(tmp,json,{flag:'wx'})
    await rename(tmp,dest)
    console.log('Saved '+dest)
  }
}
run().catch(error => {
  console.error(error.name === 'Error' ? error.message : 'Import failed: '+(error.cause?.code || error.code || error.name))
  process.exitCode = 1
})
