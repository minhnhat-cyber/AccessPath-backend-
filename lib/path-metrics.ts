type Tags = Record<string, string>

function measure(input: string | undefined, kind: 'distance' | 'percent' | 'count') {
  if (!input) return null
  const match = /^([+-]?\d+(?:\.\d+)?)\s*(cm|mm|m|%|°)?$/i.exec(input.trim())
  if (!match) return null
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  const unit = match[2]?.toLowerCase()
  if (kind === 'percent') {
    if (unit === '°' && Math.abs(value) < 90) return Math.round(10000 * Math.tan(value * Math.PI / 180)) / 100
    return unit === '%' ? value : null
  }
  if (value < 0) return null
  if (kind === 'count') return !unit && Number.isSafeInteger(value) ? value : null
  if (unit === 'cm') return value / 100
  if (unit === 'mm') return value / 1000
  return !unit || unit === 'm' ? value : null
}

function flag(v?: string) {
  return v === 'yes' || v === '1' ? 1 : v === 'no' || v === '0' ? 0 : null
}

export function pathMetrics(t: Tags) {
  const width = measure(t.width, 'distance')
  const walking = ['path', 'footway', 'steps', 'pedestrian'].includes(t.highway)
  const flood = t.floodRisk?.toLowerCase()
  return {
    widthM: walking && width && width > 0 ? width : null,
    slopePercent: measure(t.incline, 'percent'),
    kerbHeightM: measure(t['kerb:height'], 'distance'),
    steps: measure(t.step_count, 'count'),
    ramp: flag(t.ramp), wheelchairRamp: flag(t['ramp:wheelchair']),
    lighting: flag(t.lit), covered: flag(t.covered),
    tactilePaving: flag(t.tactile_paving), audibleSignal: flag(t['traffic_signals:sound']),
    crossing: t.highway === 'crossing' || t.footway === 'crossing' ? 1 : flag(t.crossing),
    restAreaDistanceM: measure(t.restAreaDistanceM, 'distance'),
    floodRisk: ['low','ต่ำ','1'].includes(flood) ? 1 : ['medium','ปานกลาง','2'].includes(flood) ? 2
      : ['high','สูง','3'].includes(flood) ? 3 : null,
  }
}

// Experimental per-condition weights. A possible blocker is separate from the numeric score.
function lineLength(line?: number[][]) {
  if (!line || line.length < 2) return null
  const rad = Math.PI / 180
  let meters = 0
  for (let i = 1; i < line.length; i++) {
    const [a,b] = line[i-1], [c,d] = line[i]
    meters += 6371000 * rad * Math.hypot(c-a,(d-b)*Math.cos((a+c)*rad/2))
  }
  return Math.round(meters*10)/10
}

export function quantify(tags: Tags, line?: number[][]) {
  const metrics = pathMetrics(tags)
  const conditions: { code: string; points: [number, number, number] }[] = []
  const add = (code: string, points: [number, number, number]) => conditions.push({ code, points })
  const stairs = tags.highway === 'steps' || (metrics.steps ?? 0) > 0
  const noRamp = metrics.wheelchairRamp === 0 || (metrics.wheelchairRamp === null && metrics.ramp === 0)
  if (stairs && noRamp) add('stairsNoRamp', [0, 5, 10])
  if (metrics.widthM !== null && metrics.widthM < 0.9) add('narrow', [10, 3, 4])
  if (Math.abs(metrics.slopePercent ?? 0) > 8) add('steep', [9, 3, 8])
  if (['bad','very_bad','horrible','very_horrible','impassable'].includes(tags.smoothness)) add('rough', [8, 6, 7])
  if (metrics.tactilePaving === 0) add('noTactile', [0, 9, 2])
  if (metrics.crossing === 1 && metrics.audibleSignal === 0) add('noSound', [0, 10, 1])
  if (metrics.floodRisk === 3) add('historicalFloodRisk', [5, 5, 5])
  const score = (i: number) => conditions.length ? Math.max(...conditions.map(c => c.points[i])) : null
  return {
    metrics: {...metrics, lengthM: lineLength(line)}, verified: false, conditions: conditions.map(c => c.code),
    trialPoints: { wheelchair: stairs && noRamp ? null : score(0), vision: score(1), mobility: score(2) },
    possibleWheelchairBlock: stairs && noRamp,
  }
}
