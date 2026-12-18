import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertThaiDataset } from '../lib/thai-data-converter.mjs'
import { prepare } from '../lib/path-import.mjs'

const TRAFFY_SAMPLE = [
  'ticket_id,type,comment,coords,state',
  '2026-HM01,"{ทางเท้า}","ทางเท้าชำรุดเป็นหลุม หน้าซอยรามคำแหง 24","100.6258,13.7556","กำลังดำเนินการ"',
  '2026-HM02,"{น้ำท่วม,แสงสว่าง}","น้ำท่วมสูงและไฟดับมืดมาก","100.6260,13.7560","รอรับเรื่อง"',
  '2026-HM03,"{ทางเท้า}","ซ่อมเสร็จแล้ว","100.6259,13.7557","เสร็จสิ้น"',
  '2026-HM04,"{เสียงรบกวน}","ร้านเปิดเพลงเสียงดัง","100.6259,13.7557","กำลังดำเนินการ"',
  '2026-OUT1,"{ทางเท้า}","ทางเท้าพังไกลมาก","100.5018,13.7563","กำลังดำเนินการ"',
].join('\n')

test('convertThaiDataset filters Traffy Fondue CSV by campus, state, and accessibility keywords', () => {
  const { featureCollection, summary } = convertThaiDataset(TRAFFY_SAMPLE, {
    campus: 'huamak',
    preset: 'traffy',
    filePath: 'traffy-bangkok.csv',
  })

  assert.equal(summary.total, 5)
  assert.equal(summary.outsideCampus, 1)
  assert.equal(summary.skippedFinished, 1)
  assert.equal(summary.filteredOut, 1)
  assert.equal(summary.accepted, 2)

  const prepared = prepare(featureCollection, 'huamak', 'riskpoint')
  assert.deepEqual(prepared.rejected, { invalid: 0, outside: 0, duplicate: 0, unknown: 0 })
  assert.equal(prepared.features.length, 2)
  assert.deepEqual(prepared.features[0].conditions, ['rough'])
  assert.equal(prepared.features[1].metrics.floodRisk, 3)
  assert.equal(prepared.features[1].metrics.lighting, 0)
  assert.ok(prepared.features[1].conditions.includes('historicalFloodRisk'))
})

test('convertThaiDataset keeps finished Traffy rows when includeFinished is true', () => {
  const { summary } = convertThaiDataset(TRAFFY_SAMPLE, {
    campus: 'huamak',
    preset: 'traffy',
    filePath: 'traffy-bangkok.csv',
    includeFinished: true,
  })
  assert.equal(summary.skippedFinished, 0)
  assert.equal(summary.accepted, 3)
})

test('convertThaiDataset maps Thai crosswalk and flood columns cleanly into path-import format', () => {
  const crosswalkCsv = [
    'รหัส,ชื่อ,ละติจูด,ลองจิจูด,สัญญาณเสียง,ทางเดินคนตาบอด',
    'CW-01,ทางม้าลายหน้ารามคำแหง 24,13.7555,100.6257,ไม่มี,มี',
  ].join('\n')

  const cw = convertThaiDataset(crosswalkCsv, {
    campus: 'huamak',
    preset: 'crosswalk',
    filePath: 'crosswalk-bangkok.csv',
  })
  assert.equal(cw.summary.accepted, 1)
  const cwPrepared = prepare(cw.featureCollection, 'huamak', 'crosswalk')
  assert.equal(cwPrepared.features[0].metrics.crossing, 1)
  assert.equal(cwPrepared.features[0].metrics.audibleSignal, 0)
  assert.equal(cwPrepared.features[0].metrics.tactilePaving, 1)
  assert.deepEqual(cwPrepared.features[0].conditions, ['noSound'])

  const floodGeoJson = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'FL-1',
        properties: { จุดเสี่ยง: 'ซอยรามคำแหง 24', ระดับ: 'สูง' },
        geometry: { type: 'Point', coordinates: [100.6259, 13.7558] },
      },
      {
        type: 'Feature',
        id: 'FL-2',
        properties: { จุดเสี่ยง: 'ถนนหัวหมาก' },
        geometry: { type: 'Point', coordinates: [100.6261, 13.7559] },
      },
    ],
  })

  const fl = convertThaiDataset(floodGeoJson, {
    campus: 'huamak',
    preset: 'flood',
    filePath: 'flood-bangkok.geojson',
  })
  assert.equal(fl.summary.accepted, 2)
  const flPrepared = prepare(fl.featureCollection, 'huamak', 'flood')
  assert.equal(flPrepared.features[0].metrics.floodRisk, 3)
  assert.deepEqual(flPrepared.features[0].conditions, ['historicalFloodRisk'])
  assert.equal(flPrepared.features[1].metrics.floodRisk, 2)
  assert.deepEqual(flPrepared.features[1].conditions, [])
})

test('CLI pipeline prepare-thai-data.mjs -> import-paths.mjs saves valid snapshot', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'accesspath-thai-'))
  try {
    const prepScript = fileURLToPath(new URL('../scripts/prepare-thai-data.mjs', import.meta.url))
    const importScript = fileURLToPath(new URL('../scripts/import-paths.mjs', import.meta.url))
    const rawCsv = join(cwd, 'traffy-bangkok.csv')
    const outGeoJson = join(cwd, 'prepared.geojson')
    writeFileSync(rawCsv, TRAFFY_SAMPLE, 'utf8')

    execFileSync(process.execPath, [prepScript, 'huamak', 'traffy', rawCsv, '--out', outGeoJson], {
      cwd,
      stdio: 'pipe',
    })
    execFileSync(process.execPath, [importScript, 'huamak', 'riskpoint', outGeoJson, '--save'], {
      cwd,
      stdio: 'pipe',
    })

    const snap = JSON.parse(readFileSync(join(cwd, '.path-data', 'huamak-riskpoint.json'), 'utf8'))
    assert.equal(snap.campus, 'huamak')
    assert.equal(snap.source, 'riskpoint')
    assert.equal(snap.features.length, 2)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
