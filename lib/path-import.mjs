import { quantify } from './path-metrics.ts'
import { OSM_CAMPUSES } from './osm-accessibility.ts'

export const sources = ['survey', 'au', 'crosswalk', 'flood', 'goodwalk', 'riskpoint', 'osm', 'chiangmai']
const keys = ['highway','width','incline','kerb','kerb:height','step_count','ramp','ramp:wheelchair','wheelchair',
  'lit','covered','tactile_paving','traffic_signals:sound','crossing','footway','surface','smoothness',
  'restAreaDistanceM','floodRisk','layer','bridge','tunnel','area','sidewalk','access','foot']
const aliases = { widthM:'width', slopePercent:'incline', steps:'step_count', lighting:'lit', tactilePaving:'tactile_paving',
  audibleSignal:'traffic_signals:sound', wheelchairRamp:'ramp:wheelchair', kerbHeightM:'kerb:height' }

// UTF-8 CSV, including quoted commas, escaped quotes and quoted newlines.
export function parseCsv(raw) {
  const lines = []
  let row = [], cell = '', quoted = false, closed = false
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') + '\n'
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[i+1] === '"') { cell += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (c === ',' || c === '\n') {
      row.push(cell.trim()); cell = ''; closed = false
      if (c === '\n') { if (row.some(Boolean)) lines.push(row); row = [] }
    } else if (c === '"' && !cell && !closed) quoted = true
    else if (closed || c === '"') throw Error('Invalid CSV quoting')
    else cell += c
  }
  if (quoted) throw Error('Unclosed CSV field')
  const header = lines.shift()
  if (!header?.length || header.includes('') || new Set(header).size !== header.length) throw Error('Invalid CSV headers')
  return lines.map((values, i) => {
    if (values.length !== header.length) throw Error('Column mismatch at record ' + (i+1))
    return Object.fromEntries(header.map((k,j) => [k,values[j]]))
  })
}

function number(v) {
  return typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) ? Number(v) : NaN
}

export function mobilityStats(rows) {
  const result = {}
  for (const mode of ['walk','wheelchair']) {
    const speeds = rows.filter(r => r.mode === mode).map(r => number(r.speed_kmh))
      .filter(v => Number.isFinite(v) && v >= 0).sort((a,b) => a-b)
    const n = speeds.length
    const mid = Math.floor(n/2)
    result[mode] = { samples: n, medianKmh: n ? (speeds[mid] + speeds[Math.floor((n-1)/2)]) / 2 : null }
  }
  const used = result.walk.samples + result.wheelchair.samples
  if (!used) throw Error('Expected mode and speed_kmh')
  return { ...result, rejected: rows.length - used }
}

export function prepare(input, campus, source) {
  if ((campus !== 'thailand' && !Object.hasOwn(OSM_CAMPUSES,campus)) || !sources.includes(source)) throw Error('Invalid campus or source')
  const campusCenter = campus === 'thailand' ? null : OSM_CAMPUSES[campus]
  if (input.campus && input.campus !== campus) throw Error('Campus mismatch')
  const rows = Array.isArray(input) ? input : input.type === 'FeatureCollection' ? input.features : null
  if (!Array.isArray(rows)) throw Error('Expected CSV, JSON array or GeoJSON FeatureCollection')
  const unique = new Map()
  const rejected = { invalid: 0, outside: 0, duplicate: 0, unknown: 0 }
  for (const row of rows) {
    const p = row?.properties ?? row
    const rawId = row?.id ?? p?.id ?? p?.segmentId
    if (!p || rawId == null || !/^[\p{L}\p{M}\d._:/-]{1,110}$/u.test(String(rawId))) { rejected.invalid++; continue }
    const id = source === 'osm' ? String(rawId) : source + '/' + rawId
    const g = row.geometry
    const points = !g ? [[p.lon ?? p.lng,p.lat]] : g.type === 'Point' ? [g.coordinates] : g.type === 'LineString' ? g.coordinates : []
    if (!Array.isArray(points) || points.length < (g?.type === 'LineString' ? 2 : 1) || points.length > 1000 ||
      points.some(pt => !Array.isArray(pt) || !Number.isFinite(number(pt[0])) || !Number.isFinite(number(pt[1])))) {
      rejected.invalid++; continue
    }
    const geometry = points.map(([x,y]) => [number(y),number(x)])
    const outOfBounds = campusCenter
      ? geometry.some(([y,x]) => Math.abs(y-campusCenter[0]) > 0.01 || Math.abs(x-campusCenter[1]) > 0.01)
      : geometry.some(([y,x]) => y < 5 || y > 21 || x < 97 || x > 106)
    if (outOfBounds) { rejected.outside++; continue }
    const tags = {}
    for (const [key,value] of Object.entries(p)) {
      const target = Object.hasOwn(aliases,key) ? aliases[key] : key
      if (!keys.includes(target) || !['number','string','boolean'].includes(typeof value)) continue
      let v = String(value).trim().toLowerCase()
      if (!v || v.length > 100 || ['null','unknown','n/a'].includes(v)) continue
      if (key === 'slopePercent' && !v.endsWith('%')) v += '%'
      if (['lit','covered','tactile_paving','traffic_signals:sound','ramp','ramp:wheelchair','wheelchair'].includes(target)) {
        if (['true','1','มี'].includes(v)) v = 'yes'
        if (['false','0','ไม่มี'].includes(v)) v = 'no'
      }
      tags[target] = v
    }
    if (source === 'crosswalk') tags.highway = 'crossing'
    if (!tags.highway && p.segmentId && source === 'survey') tags.highway = 'footway'
    if (!Object.keys(tags).length) { rejected.unknown++; continue }
    if (unique.has(id)) { rejected.duplicate++; continue }
    const feature = { id, source, name: String(p.name || tags.highway || source).slice(0,150),
      coords: geometry[Math.floor(geometry.length/2)], tags, ...quantify(tags,geometry) }
    if (geometry.length > 1) feature.geometry = geometry
    unique.set(id,feature)
  }
  return { campus, source, truncated: input.truncated === true, rejected, features: [...unique.values()] }
}
