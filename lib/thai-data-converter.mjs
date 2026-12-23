import { OSM_CAMPUSES } from './osm-accessibility.ts'
import { parseCsv } from './path-import.mjs'

export const THAI_PRESETS = ['traffy', 'crosswalk', 'flood', 'goodwalk', 'riskpoint']

const CAMPUS_HALF_SPAN_DEG = 0.01

const LAT_KEYS = ['lat', 'latitude', 'y', 'ละติจูด', 'พิกัด_lat', 'lat_y']
const LON_KEYS = ['lon', 'lng', 'longitude', 'long', 'x', 'ลองจิจูด', 'พิกัด_lon', 'lon_x', 'lng_x']
const COORD_KEYS = ['coords', 'coord', 'coordinate', 'coordinates', 'พิกัด', 'location']
const ID_KEYS = ['ticket_id', 'id', 'segmentid', 'objectid', 'fid', 'code', 'รหัส', 'ลำดับ']
const NAME_KEYS = ['name', 'title', 'location_name', 'address', 'road', 'street', 'place', 'ชื่อ', 'สถานที่', 'ถนน', 'บริเวณ', 'จุดเสี่ยง']

const TRAFFY_ACCESSIBILITY_RE = /ทางเท้า|ฟุตบาท|หาบเร่|แผงลอย|กีดขวาง|น้ำท่วม|แสงสว่าง|ไฟดับ|ทางข้าม|ทางม้าลาย|สะพานลอย|คนพิการ|ทางลาด|ชำรุด|ขรุขระ|หลุม|พัง|sidewalk|footpath|crosswalk|flood|obstacle|ramp|wheelchair/i
const TRAFFY_FINISHED_RE = /^(เสร็จสิ้น|done|finished|closed|completed)$/i
const TRAFFY_FLOOD_RE = /น้ำท่วม|ท่วมขัง|flood/i
const TRAFFY_FLOOD_HIGH_RE = /ท่วมสูง|ท่วมหนัก|ซ้ำซาก|ลึก|severe|high/i
const TRAFFY_LIGHT_RE = /แสงสว่าง|ไฟดับ|ไฟส่องสว่าง|มืด|lighting|street\s*light/i
const TRAFFY_CROSSING_RE = /ทางข้าม|ทางม้าลาย|crosswalk|crossing/i
const TRAFFY_OVERPASS_RE = /สะพานลอย|overpass|footbridge/i
const TRAFFY_ROUGH_RE = /ชำรุด|พัง|ขรุขระ|หลุม|แตก|ทรุด|broken|uneven|damaged/i

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string') {
    const cleaned = value.trim()
    if (/^-?\d+(\.\d+)?$/.test(cleaned)) return Number(cleaned)
  }
  return NaN
}

function findField(obj, candidates) {
  if (!obj || typeof obj !== 'object') return undefined
  const entries = Object.entries(obj)
  for (const key of candidates) {
    const target = key.toLowerCase()
    const hit = entries.find(([k]) => k.trim().toLowerCase() === target)
    if (hit && hit[1] !== undefined && hit[1] !== null && String(hit[1]).trim() !== '') {
      return hit[1]
    }
  }
  return undefined
}

function sanitizeId(raw, fallback) {
  const text = String(raw ?? '').trim().replace(/\s+/g, '_')
  const cleaned = text.replace(/[^\p{L}\p{M}\d._:/-]/gu, '').slice(0, 96)
  return cleaned || fallback
}

function cleanText(raw, maxLen = 120) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function normalizeThailandPair(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  // Thailand bounding range: lat ~5..21, lon ~97..106.
  const aIsLat = a >= 5 && a <= 21
  const bIsLon = b >= 97 && b <= 106
  const aIsLon = a >= 97 && a <= 106
  const bIsLat = b >= 5 && b <= 21
  if (aIsLat && bIsLon) return [b, a] // GeoJSON [lon, lat]
  if (aIsLon && bIsLat) return [a, b] // GeoJSON [lon, lat]
  return null
}

export function extractGeometry(record) {
  if (record?.geometry && typeof record.geometry === 'object') {
    const { type, coordinates } = record.geometry
    if (type === 'Point' && Array.isArray(coordinates) && coordinates.length >= 2) {
      const pair = normalizeThailandPair(toFiniteNumber(coordinates[0]), toFiniteNumber(coordinates[1]))
      return pair ? { type: 'Point', coordinates: pair } : null
    }
    if (type === 'LineString' && Array.isArray(coordinates) && coordinates.length >= 2) {
      const pts = coordinates
        .map(pt => Array.isArray(pt) && pt.length >= 2
          ? normalizeThailandPair(toFiniteNumber(pt[0]), toFiniteNumber(pt[1]))
          : null)
        .filter(Boolean)
      return pts.length >= 2 ? { type: 'LineString', coordinates: pts } : null
    }
  }
  const props = record?.properties ?? record
  const rawLat = findField(props, LAT_KEYS)
  const rawLon = findField(props, LON_KEYS)
  if (rawLat !== undefined && rawLon !== undefined) {
    const pair = normalizeThailandPair(toFiniteNumber(rawLat), toFiniteNumber(rawLon))
    if (pair) return { type: 'Point', coordinates: pair }
  }
  const rawCoords = findField(props, COORD_KEYS)
  if (typeof rawCoords === 'string') {
    const parts = rawCoords.replace(/[()[\]]/g, '').split(/[,\s]+/).filter(Boolean)
    if (parts.length >= 2) {
      const pair = normalizeThailandPair(toFiniteNumber(parts[0]), toFiniteNumber(parts[1]))
      if (pair) return { type: 'Point', coordinates: pair }
    }
  }
  return null
}

export function isGeometryInCampus(geometry, campus) {
  if (!geometry) return false
  const pts = geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates
  if (campus === 'thailand') {
    return pts.every(([lon, lat]) => lat >= 5 && lat <= 21 && lon >= 97 && lon <= 106)
  }
  if (!Object.hasOwn(OSM_CAMPUSES, campus)) return false
  const [campusLat, campusLon] = OSM_CAMPUSES[campus]
  return pts.every(([lon, lat]) =>
    Math.abs(lat - campusLat) <= CAMPUS_HALF_SPAN_DEG &&
    Math.abs(lon - campusLon) <= CAMPUS_HALF_SPAN_DEG
  )
}

function normalizeFlag(value) {
  if (value === undefined || value === null) return undefined
  const v = String(value).trim().toLowerCase()
  if (!v) return undefined
  if (['1', 'yes', 'true', 'มี', 'ใช่', 'y'].includes(v)) return 'yes'
  if (['0', 'no', 'false', 'ไม่มี', 'ไม่', 'n'].includes(v)) return 'no'
  return undefined
}

function normalizeFloodLevel(value, fallback = '2') {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const v = String(value).trim().toLowerCase()
  if (['3', 'high', 'สูง', 'มาก', 'รุนแรง', 'วิกฤต'].some(k => v.includes(k))) return '3'
  if (['1', 'low', 'ต่ำ', 'น้อย'].some(k => v.includes(k))) return '1'
  if (['2', 'medium', 'moderate', 'ปานกลาง', 'กลาง'].some(k => v.includes(k))) return '2'
  return fallback
}

function toRecordList(rawText, filePath = '') {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return []
  const isJson = /\.geo?json$/i.test(filePath) || cleaned.startsWith('{') || cleaned.startsWith('[')
  if (isJson) {
    const parsed = JSON.parse(cleaned)
    if (Array.isArray(parsed)) return parsed
    if (parsed?.type === 'FeatureCollection' && Array.isArray(parsed.features)) return parsed.features
    throw new Error('Expected JSON array or GeoJSON FeatureCollection')
  }
  return parseCsv(cleaned)
}

export function convertThaiDataset(rawText, { campus, preset, filePath = '', includeFinished = false }) {
  if (campus !== 'thailand' && !Object.hasOwn(OSM_CAMPUSES, campus)) throw new Error(`Unknown campus: ${campus}`)
  if (!THAI_PRESETS.includes(preset)) throw new Error(`Unknown preset: ${preset}`)

  const records = toRecordList(rawText, filePath)
  const summary = {
    campus,
    preset,
    total: records.length,
    invalidCoords: 0,
    outsideCampus: 0,
    skippedFinished: 0,
    filteredOut: 0,
    accepted: 0,
  }
  const features = []
  const seenIds = new Set()

  records.forEach((record, index) => {
    const props = record?.properties ?? record ?? {}
    const geometry = extractGeometry(record)
    if (!geometry) {
      summary.invalidCoords++
      return
    }
    if (!isGeometryInCampus(geometry, campus)) {
      summary.outsideCampus++
      return
    }

    const baseId = sanitizeId(findField(props, ID_KEYS), `${preset}-${index + 1}`)
    let uniqueId = baseId
    let suffix = 2
    while (seenIds.has(uniqueId)) {
      uniqueId = `${baseId}-${suffix++}`
    }

    if (preset === 'traffy') {
      const state = cleanText(props.state ?? props.status ?? '')
      if (!includeFinished && state && TRAFFY_FINISHED_RE.test(state)) {
        summary.skippedFinished++
        return
      }
      const typeText = cleanText(props.type ?? '', 80)
      const commentText = cleanText(props.comment ?? props.description ?? '', 120)
      const combined = `${typeText} ${commentText}`
      if (!TRAFFY_ACCESSIBILITY_RE.test(combined)) {
        summary.filteredOut++
        return
      }

      const outProps = {
        name: cleanText(`[Traffy] ${typeText || 'Issue'}${commentText ? ': ' + commentText : ''}`, 140),
      }
      if (TRAFFY_CROSSING_RE.test(combined)) outProps.highway = 'crossing'
      else if (TRAFFY_OVERPASS_RE.test(combined)) outProps.highway = 'steps'
      else outProps.highway = 'footway'

      if (TRAFFY_FLOOD_RE.test(combined)) {
        outProps.floodRisk = TRAFFY_FLOOD_HIGH_RE.test(combined) ? '3' : '2'
      }
      if (TRAFFY_LIGHT_RE.test(combined)) outProps.lit = 'no'
      if (TRAFFY_ROUGH_RE.test(combined)) outProps.smoothness = 'bad'

      seenIds.add(uniqueId)
      features.push({ type: 'Feature', id: uniqueId, properties: outProps, geometry })
      summary.accepted++
      return
    }

    if (preset === 'crosswalk') {
      const rawName = cleanText(findField(props, NAME_KEYS) ?? 'Bangkok Crosswalk', 140)
      const outProps = { name: rawName, highway: 'crossing' }
      const sound = normalizeFlag(findField(props, ['traffic_signals:sound', 'audibleSignal', 'sound', 'สัญญาณเสียง', 'เสียง']))
      const tactile = normalizeFlag(findField(props, ['tactile_paving', 'tactilePaving', 'tactile', 'ทางเดินคนตาบอด', 'เบรลล์']))
      const lit = normalizeFlag(findField(props, ['lit', 'lighting', 'แสงสว่าง', 'ไฟส่องสว่าง']))
      if (sound) outProps['traffic_signals:sound'] = sound
      if (tactile) outProps.tactile_paving = tactile
      if (lit) outProps.lit = lit

      seenIds.add(uniqueId)
      features.push({ type: 'Feature', id: uniqueId, properties: outProps, geometry })
      summary.accepted++
      return
    }

    if (preset === 'flood') {
      const rawName = cleanText(findField(props, NAME_KEYS) ?? 'Historical Flood Risk Point', 140)
      const levelRaw = findField(props, ['floodRisk', 'risk_level', 'level', 'severity', 'ระดับ', 'ระดับความเสี่ยง', 'ความเสี่ยง'])
      const outProps = {
        name: rawName,
        floodRisk: normalizeFloodLevel(levelRaw, '2'),
      }
      seenIds.add(uniqueId)
      features.push({ type: 'Feature', id: uniqueId, properties: outProps, geometry })
      summary.accepted++
      return
    }

    // goodwalk or generic riskpoint
    const rawName = cleanText(findField(props, NAME_KEYS) ?? `${preset} ${uniqueId}`, 140)
    const outProps = { name: rawName }
    const passthrough = [
      'highway', 'width', 'widthM', 'incline', 'slopePercent', 'kerb', 'kerb:height', 'kerbHeightM',
      'step_count', 'steps', 'ramp', 'ramp:wheelchair', 'wheelchairRamp', 'wheelchair',
      'lit', 'lighting', 'covered', 'tactile_paving', 'tactilePaving',
      'traffic_signals:sound', 'audibleSignal', 'crossing', 'footway', 'surface', 'smoothness',
      'restAreaDistanceM', 'floodRisk', 'sidewalk',
    ]
    for (const key of passthrough) {
      if (props[key] !== undefined && props[key] !== null && String(props[key]).trim() !== '') {
        outProps[key] = props[key]
      }
    }
    const litThai = normalizeFlag(findField(props, ['แสงสว่าง', 'ไฟส่องสว่าง']))
    if (litThai && !outProps.lit && !outProps.lighting) outProps.lit = litThai
    const floodThai = findField(props, ['ระดับน้ำท่วม', 'ความเสี่ยงน้ำท่วม'])
    if (floodThai && !outProps.floodRisk) outProps.floodRisk = normalizeFloodLevel(floodThai, '2')
    if (!outProps.highway && Object.keys(outProps).length === 1) {
      outProps.highway = preset === 'goodwalk' ? 'footway' : 'path'
    }

    seenIds.add(uniqueId)
    features.push({ type: 'Feature', id: uniqueId, properties: outProps, geometry })
    summary.accepted++
  })

  return {
    featureCollection: { type: 'FeatureCollection', campus, features },
    summary,
  }
}
