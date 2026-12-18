import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { convertThaiDataset, THAI_PRESETS } from '../lib/thai-data-converter.mjs'
import { OSM_CAMPUSES } from '../lib/osm-accessibility.ts'

async function run() {
  const args = process.argv.slice(2)
  const [campus, preset, inputFile, ...rest] = args
  if (!Object.hasOwn(OSM_CAMPUSES, campus) || !THAI_PRESETS.includes(preset) || !inputFile) {
    throw new Error(
      'Usage: node scripts/prepare-thai-data.mjs <huamak|suvarnabhumi> <traffy|crosswalk|flood|goodwalk|riskpoint> <inputFile> [--out <output.geojson>] [--include-finished]'
    )
  }

  let outFile = null
  let includeFinished = false
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--out' && rest[i + 1]) {
      outFile = rest[++i]
    } else if (rest[i] === '--include-finished') {
      includeFinished = true
    } else {
      throw new Error(`Unknown option: ${rest[i]}`)
    }
  }

  const rawText = await readFile(inputFile, 'utf8')
  const { featureCollection, summary } = convertThaiDataset(rawText, {
    campus,
    preset,
    filePath: inputFile,
    includeFinished,
  })

  console.log(JSON.stringify(summary, null, 2))
  if (outFile) {
    if (!featureCollection.features.length) {
      throw new Error('No matching records in campus bounding box; output file not written.')
    }
    await mkdir(dirname(outFile), { recursive: true })
    await writeFile(outFile, JSON.stringify(featureCollection, null, 2), 'utf8')
    console.log(`Wrote ${featureCollection.features.length} features to ${outFile}`)
  }
}

run().catch(error => {
  console.error(error?.message || String(error))
  process.exitCode = 1
})
