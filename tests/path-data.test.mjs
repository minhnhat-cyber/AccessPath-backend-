import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {pathMetrics,quantify} from '../lib/path-metrics.ts'
import {prepare,parseCsv,mobilityStats} from '../lib/path-import.mjs'
import {parseThailandBbox} from '../lib/osm-accessibility.ts'

test('unknown fields, explicit no, zero, units and road widths stay distinct',()=>{
  const m=pathMetrics({highway:'footway', width:'850 mm', incline:'-10%',step_count:'0',lit:'no',covered:'1','kerb:height':'6cm'})
  assert.deepEqual([m.widthM,m.slopePercent,m.steps,m.lighting,m.covered,m.kerbHeightM,m.ramp],[0.85,-10,0,0,1,0.06,null])
  assert.equal(pathMetrics({width:'2',highway:'residential'}).widthM,null)
  assert.equal(pathMetrics({incline:'45°'}).slopePercent,100)
  assert.equal(pathMetrics({incline:'up'}).slopePercent,null)
  assert.equal(quantify({}).trialPoints.vision,null)
  assert.equal(quantify({}).metrics.lengthM,null)
  assert.equal(quantify({},[[13,100],[13.001,100]]).metrics.lengthM,111.2)
})

test('stairs are not verified and missing ramp data cannot imply no ramp',()=>{
  assert.equal(quantify({highway:'steps'}).possibleWheelchairBlock,false)
  const q=quantify({highway:'steps', 'ramp:wheelchair':'no',tactile_paving:'no'})
  assert.equal(q.verified,false)
  assert.equal(q.possibleWheelchairBlock,true)
  assert.equal(q.trialPoints.vision,9)
})

const csv='\uFEFFsegmentId,name,lat,lon,widthM,slopePercent,lighting\nA,"First, ""A""",13.7556,100.6258,0.8,9,0\n'
test('CSV handles aliases, quoted values, duplicates, invalid and out-of-area rows',()=>{
  const [row]=parseCsv(csv)
  const s=prepare([row,row,{...row,lat:0},{...row,lat:''}],'huamak','survey')
  assert.deepEqual(s.rejected,{duplicate:1,invalid:1,outside:1,unknown:0})
  assert.equal(s.features[0].name,'First, "A"')
  assert.equal(s.features[0].metrics.lighting,0)
  assert.deepEqual(s.features[0].trialPoints,{wheelchair:10,vision:3,mobility:8})
  assert.throws(()=>parseCsv('a,b\n"x,y'))
  assert.throws(()=>prepare({campus:'huamak'},'suvarnabhumi','au'))
})

test('GeoJSON preserves geometry order and Thai flood risk stays historical',()=>{
  const s=prepare({type:'FeatureCollection',features:[{id:1,properties:{floodRisk:'สูง'},geometry:{type:'Point',coordinates:[100.8371,13.6122]}}]},'suvarnabhumi','flood')
  assert.deepEqual(s.features[0].coords,[13.6122,100.8371])
  assert.deepEqual(s.features[0].conditions,['historicalFloodRisk'])
  assert.equal(s.features[0].possibleWheelchairBlock,false)
})

test('research speeds retain stops without retaining trajectories',()=>{
  const stats=mobilityStats(parseCsv('mode,speed_kmh,lon\nwalk,4,100\nwheelchair,0,100\nwheelchair,2,100\nwheelchair,,100'))
  assert.deepEqual(stats,{walk:{samples:1,medianKmh:4},wheelchair:{samples:2,medianKmh:1},rejected:1})
})

test('local import replaces only the same campus/source and rejects empty updates',()=>{
  const cwd=mkdtempSync(join(tmpdir(),'accesspath-import-'))
  try {
    const script=fileURLToPath(new URL('../scripts/import-paths.mjs',import.meta.url))
    const run=()=>execFileSync(process.execPath,[script,'huamak','survey','test.csv','--save'],{cwd,stdio:'pipe'})
    writeFileSync(join(cwd,'test.csv'),csv)
    run();run()
    writeFileSync(join(cwd,'test.csv'),'segmentId,lat,lon\n')
    assert.throws(run)
    const snap=JSON.parse(readFileSync(join(cwd,'.path-data','huamak-survey.json'),'utf8'))
    assert.equal(snap.features.length,1)
    assert.equal(snap.features[0].metrics.slopePercent,9)
  } finally { rmSync(cwd,{recursive:true,force:true}) }
})

test('parseThailandBbox validates Thailand bounds and max span, and prepare accepts thailand-wide features',()=>{
  assert.deepEqual(parseThailandBbox('18.78,98.97,18.80,99.00'),[18.78,98.97,18.80,99.00])
  assert.equal(parseThailandBbox('13.0,100.0,14.0,101.0'),null) // > 0.5 deg span
  assert.equal(parseThailandBbox('1.0,100.0,1.1,100.1'),null)   // outside Thailand
  assert.equal(parseThailandBbox('13.8,100.6,13.7,100.7'),null) // south >= north
  assert.equal(parseThailandBbox('bad'),null)
  const cm = prepare([{id:'cm1',lat:18.7883,lon:98.9853,highway:'footway',tactile_paving:'yes'}],'thailand','osm')
  assert.equal(cm.features.length,1)
  assert.equal(cm.features[0].metrics.tactilePaving,1)
  const outside = prepare([{id:'jp1',lat:35.68,lon:139.76,highway:'footway'}],'thailand','osm')
  assert.equal(outside.rejected.outside,1)
})
