import { open } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'

// Minimal zero-dependency OSM PBF reader (nodes, dense nodes, ways) for Thailand-wide extraction.
function readVarint(buf, pos) {
  let val = 0n
  let shift = 0n
  while (pos < buf.length) {
    const b = buf[pos++]
    val |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return [val, pos]
    shift += 7n
  }
  throw new Error('Truncated varint')
}

function unzigzag(n) {
  return (n >> 1n) ^ -(n & 1n)
}

function skipField(buf, pos, wireType) {
  if (wireType === 0) return readVarint(buf, pos)[1]
  if (wireType === 1) return pos + 8
  if (wireType === 2) {
    const [len, next] = readVarint(buf, pos)
    return next + Number(len)
  }
  if (wireType === 5) return pos + 4
  throw new Error(`Unsupported protobuf wireType ${wireType}`)
}

function parseBlobHeader(buf) {
  let pos = 0
  let type = ''
  let datasize = 0
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    pos = next
    if (field === 1 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      type = buf.subarray(sPos, sPos + Number(len)).toString('utf8')
      pos = sPos + Number(len)
    } else if (field === 3 && wire === 0) {
      const [n, nPos] = readVarint(buf, pos)
      datasize = Number(n)
      pos = nPos
    } else {
      pos = skipField(buf, pos, wire)
    }
  }
  return { type, datasize }
}

function parseBlob(buf) {
  let pos = 0
  let raw = null
  let zlibData = null
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    pos = next
    if (field === 1 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      raw = buf.subarray(sPos, sPos + Number(len))
      pos = sPos + Number(len)
    } else if (field === 3 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      zlibData = buf.subarray(sPos, sPos + Number(len))
      pos = sPos + Number(len)
    } else {
      pos = skipField(buf, pos, wire)
    }
  }
  if (raw) return raw
  if (zlibData) return inflateSync(zlibData)
  return null
}

function parseStringTable(buf) {
  const strings = []
  let pos = 0
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    pos = next
    if (field === 1 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      strings.push(buf.subarray(sPos, sPos + Number(len)).toString('utf8'))
      pos = sPos + Number(len)
    } else {
      pos = skipField(buf, pos, wire)
    }
  }
  return strings
}

function readPackedVarints(buf) {
  const out = []
  let pos = 0
  while (pos < buf.length) {
    const [v, next] = readVarint(buf, pos)
    out.push(v)
    pos = next
  }
  return out
}

function parseDenseNodes(buf, strings, gran, latOff, lonOff, onNode) {
  let pos = 0
  let idsBuf = null
  let latsBuf = null
  let lonsBuf = null
  let kvBuf = null
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    pos = next
    if (wire === 2 && (field === 1 || field === 8 || field === 9 || field === 10)) {
      const [len, sPos] = readVarint(buf, pos)
      const slice = buf.subarray(sPos, sPos + Number(len))
      if (field === 1) idsBuf = slice
      else if (field === 8) latsBuf = slice
      else if (field === 9) lonsBuf = slice
      else if (field === 10) kvBuf = slice
      pos = sPos + Number(len)
    } else {
      pos = skipField(buf, pos, wire)
    }
  }
  if (!idsBuf || !latsBuf || !lonsBuf) return
  let idPos = 0, latPos = 0, lonPos = 0, kvPos = 0
  let curId = 0n, curLat = 0n, curLon = 0n
  const hasKv = kvBuf !== null && kvBuf.length > 0

  while (idPos < idsBuf.length) {
    const [dId, nextId] = readVarint(idsBuf, idPos); idPos = nextId
    const [dLat, nextLat] = readVarint(latsBuf, latPos); latPos = nextLat
    const [dLon, nextLon] = readVarint(lonsBuf, lonPos); lonPos = nextLon
    curId += unzigzag(dId)
    curLat += unzigzag(dLat)
    curLon += unzigzag(dLon)

    let tags = null
    if (hasKv && kvPos < kvBuf.length) {
      while (kvPos < kvBuf.length) {
        const [kIdx, nextK] = readVarint(kvBuf, kvPos); kvPos = nextK
        if (kIdx === 0n) break
        const [vIdx, nextV] = readVarint(kvBuf, kvPos); kvPos = nextV
        tags ??= {}
        tags[strings[Number(kIdx)]] = strings[Number(vIdx)]
      }
    }
    const lat = 1e-9 * Number(latOff + gran * curLat)
    const lon = 1e-9 * Number(lonOff + gran * curLon)
    onNode(curId, lat, lon, tags)
  }
}

function parseWay(buf, strings) {
  let pos = 0
  let id = 0n
  let keys = []
  let vals = []
  let refsDelta = []
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    pos = next
    if (field === 1 && wire === 0) {
      const [v, nPos] = readVarint(buf, pos); id = v; pos = nPos
    } else if (field === 2 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      keys = readPackedVarints(buf.subarray(sPos, sPos + Number(len)))
      pos = sPos + Number(len)
    } else if (field === 3 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      vals = readPackedVarints(buf.subarray(sPos, sPos + Number(len)))
      pos = sPos + Number(len)
    } else if (field === 8 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      refsDelta = readPackedVarints(buf.subarray(sPos, sPos + Number(len)))
      pos = sPos + Number(len)
    } else {
      pos = skipField(buf, pos, wire)
    }
  }
  const tags = keys.length ? {} : null
  for (let i = 0; i < keys.length && i < vals.length; i++) {
    tags[strings[Number(keys[i])]] = strings[Number(vals[i])]
  }
  const refs = []
  let curRef = 0n
  for (const d of refsDelta) {
    curRef += unzigzag(d)
    refs.push(curRef)
  }
  return { id, tags, refs }
}

function parsePrimitiveBlock(buf, handlers) {
  let pos = 0
  let strings = []
  const groups = []
  let gran = 100n
  let latOff = 0n
  let lonOff = 0n

  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    pos = next
    if (field === 1 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      strings = parseStringTable(buf.subarray(sPos, sPos + Number(len)))
      pos = sPos + Number(len)
    } else if (field === 2 && wire === 2) {
      const [len, sPos] = readVarint(buf, pos)
      groups.push(buf.subarray(sPos, sPos + Number(len)))
      pos = sPos + Number(len)
    } else if (field === 17 && wire === 0) {
      const [v, nPos] = readVarint(buf, pos); gran = v; pos = nPos
    } else if (field === 19 && wire === 0) {
      const [v, nPos] = readVarint(buf, pos); latOff = v; pos = nPos
    } else if (field === 20 && wire === 0) {
      const [v, nPos] = readVarint(buf, pos); lonOff = v; pos = nPos
    } else {
      pos = skipField(buf, pos, wire)
    }
  }

  for (const g of groups) {
    let gPos = 0
    while (gPos < g.length) {
      const [tag, next] = readVarint(g, gPos)
      const field = Number(tag >> 3n)
      const wire = Number(tag & 7n)
      gPos = next
      if (field === 2 && wire === 2 && handlers.onNode) {
        const [len, sPos] = readVarint(g, gPos)
        parseDenseNodes(g.subarray(sPos, sPos + Number(len)), strings, gran, latOff, lonOff, handlers.onNode)
        gPos = sPos + Number(len)
      } else if (field === 3 && wire === 2 && handlers.onWay) {
        const [len, sPos] = readVarint(g, gPos)
        handlers.onWay(parseWay(g.subarray(sPos, sPos + Number(len)), strings))
        gPos = sPos + Number(len)
      } else {
        gPos = skipField(g, gPos, wire)
      }
    }
  }
}

export async function scanOsmPbf(filePath, handlers) {
  const fh = await open(filePath, 'r')
  const lenBuf = Buffer.allocUnsafe(4)
  let offset = 0
  try {
    while (true) {
      const r1 = await fh.read(lenBuf, 0, 4, offset)
      if (r1.bytesRead < 4) break
      offset += 4
      const headerLen = lenBuf.readInt32BE(0)
      const headerBuf = Buffer.allocUnsafe(headerLen)
      await fh.read(headerBuf, 0, headerLen, offset)
      offset += headerLen
      const { type, datasize } = parseBlobHeader(headerBuf)
      if (type === 'OSMData') {
        const blobBuf = Buffer.allocUnsafe(datasize)
        await fh.read(blobBuf, 0, datasize, offset)
        const raw = parseBlob(blobBuf)
        if (raw) parsePrimitiveBlock(raw, handlers)
      }
      offset += datasize
    }
  } finally {
    await fh.close()
  }
}
