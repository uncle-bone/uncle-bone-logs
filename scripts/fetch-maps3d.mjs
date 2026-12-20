// Downloads the real 3D dungeon maps (WMO buildings, M2 props, textures) from the
// public wowforevermap.com asset storage and writes them into web/public/maps3d/.
//
//   node scripts/fetch-maps3d.mjs                 -> all 3D-enabled dungeons
//   node scripts/fetch-maps3d.mjs shadowfang-keep -> one dungeon
//
// Layout written:
//   web/public/maps3d/wmo/<fileDataID>.glb   (models, same folder depth as the source so
//   web/public/maps3d/m2/<fileDataID>.glb     the "../tex/..." links inside the GLBs resolve)
//   web/public/maps3d/tex/<name>.webp
//   web/public/maps3d/<key>.json             (manifest: placements + focus point)
//
// The source stores placements in its own scene axes: scene = (-worldY, height, -worldX).
// The manifest keeps those numbers as they are; the web app converts them.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'web', 'public', 'maps3d')
const BASE = 'https://assets.wowforevermap.com/20261005/3d'
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (UncleBoneLogs map fetcher)' } }

// Dungeons whose source data uses world coordinates (ADT tile grids). Whole-map
// dungeons (one model at the origin in local coordinates) are not listed here.
const DUNGEONS = [
  { key: 'shadowfang-keep', name: 'Shadowfang Keep', mapId: 33 },
  { key: 'razorfen-kraul', name: 'Razorfen Kraul', mapId: 47 },
  { key: 'razorfen-downs', name: 'Razorfen Downs', mapId: 129 },
  { key: 'scarlet-monastery', name: 'Scarlet Monastery', mapId: 189 },
  { key: 'zulfarrak', name: "Zul'Farrak", mapId: 209 },
  { key: 'scholomance', name: 'Scholomance', mapId: 289 },
  { key: 'stratholme', name: 'Stratholme', mapId: 329 },
  { key: 'stormwind-stockade', name: 'The Stockade', mapId: 34 },
  { key: 'wailing-caverns', name: 'Wailing Caverns', mapId: 43 },
  { key: 'blackfathom-deeps', name: 'Blackfathom Deeps', mapId: 48 },
  { key: 'uldaman', name: 'Uldaman', mapId: 70 },
  { key: 'gnomeregan', name: 'Gnomeregan', mapId: 90 },
  { key: 'temple-of-atalhakkar', name: "Temple of Atal'Hakkar", mapId: 109 },
  { key: 'blackrock-spire', name: 'Blackrock Spire', mapId: 229 },
  { key: 'onyxias-lair', name: "Onyxia's Lair", mapId: 249 },
  { key: 'maraudon', name: 'Maraudon', mapId: 349 },
  { key: 'ragefire-chasm', name: 'Ragefire Chasm', mapId: 389 },
  { key: 'dire-maul', name: 'Dire Maul', mapId: 429 },
  { key: 'city-of-dalaran', name: 'City of Dalaran', mapId: 2959 },
  { key: 'excavation-site-wetlands', name: 'Excavation Site: Wetlands', mapId: 2998 },
  { key: 'ruins-of-lordaeron', name: 'Ruins of Lordaeron', mapId: 2999 },
  { key: 'the-hall-of-thanes', name: 'The Hall of Thanes', mapId: 3065 },
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, UA)
      if (res.ok) return await res.json()
      if (res.status === 404) return null
    } catch {
      /* retry */
    }
    await sleep(400 + i * 600)
  }
  return null
}

async function fetchBuffer(url, dest, tries = 3) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return true
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, UA)
      if (!res.ok) {
        if (res.status === 404) return false
        await sleep(500 + i * 700)
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length === 0) continue
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, buf)
      return true
    } catch {
      await sleep(500 + i * 700)
    }
  }
  return false
}

function readGlbJson(buf) {
  if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'glTF') return null
  const jsonLen = buf.readUInt32LE(12)
  return JSON.parse(buf.toString('utf8', 20, 20 + jsonLen))
}

const CT = { 5120: 'readInt8', 5121: 'readUInt8', 5122: 'readInt16LE', 5123: 'readUInt16LE', 5125: 'readUInt32LE', 5126: 'readFloatLE' }
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

/** Real bounds of a GLB in its own scene units (accessor min/max in these files are not reliable). */
function glbBounds(buf) {
  const gj = readGlbJson(buf)
  if (!gj) return null
  const binStart = 20 + buf.readUInt32LE(12) + 8
  const node = gj.nodes?.[0] ?? {}
  const sc = node.scale ? node.scale[0] : 1
  const tr = node.translation ?? [0, 0, 0]
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (const prim of gj.meshes?.[0]?.primitives ?? []) {
    const acc = gj.accessors[prim.attributes.POSITION]
    const bv = gj.bufferViews[acc.bufferView]
    const size = NC[acc.type] * (CT[acc.componentType] === 'readFloatLE' ? 4 : 2)
    const stride = bv.byteStride || size
    const base = binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0)
    const read = CT[acc.componentType]
    const n = NC[acc.type]
    for (let i = 0; i < acc.count; i++) {
      const off = base + i * stride
      for (let k = 0; k < Math.min(3, n); k++) {
        const v = buf[read](off + k * (size / n)) * sc + tr[k]
        if (v < mn[k]) mn[k] = v
        if (v > mx[k]) mx[k] = v
      }
    }
  }
  if (!Number.isFinite(mn[0])) return null
  return { min: mn, max: mx }
}

const r2 = (v) => Math.round(v * 100) / 100

// Whole-map zones (listed in index.global) have one WMO model for the whole map, given
// at the origin in the source scene axes: scene = (-worldY, height, -worldX). That is
// the same frame as the tile placements, so the model gets one placement at [0, 0, 0]
// with no rotation, and the combat log world (x, y) lands on it.
async function buildWholeMap(d) {
  const { key, name, mapId } = d
  const g = await fetchJson(`${BASE}/${mapId}/global.json`)
  const rows = (g?.wmo ?? []).filter((w) => w && w[0] != null)
  if (!rows.length) {
    console.log(`- ${key} (${mapId}): no whole-map model in the source, skipped`)
    return
  }
  const texWanted = new Set()
  const bounds = {}
  const wmo = []
  for (const w of rows) {
    const id = w[0]
    const dest = path.join(OUT, 'wmo', `${id}.glb`)
    if (!(await fetchBuffer(`${BASE}/wmo/${id}.glb`, dest))) continue
    const buf = fs.readFileSync(dest)
    const gj = readGlbJson(buf)
    if (!gj) continue
    for (const img of gj.images ?? []) {
      const m = /tex\/([^/?#]+)$/.exec(img.uri || '')
      if (m) texWanted.add(m[1])
    }
    const b = glbBounds(buf)
    if (!b) continue
    bounds[`wmo:${id}`] = [b.min.map(r2), b.max.map(r2)]
    wmo.push([id, 0, 0, 0, 0, 1])
  }
  if (!wmo.length) {
    console.log(`- ${key} (${mapId}): whole-map model could not be read, skipped`)
    return
  }
  let texDone = 0
  for (const t of texWanted) {
    const ok = await fetchBuffer(`${BASE}/tex/${t}`, path.join(OUT, 'tex', t))
    if (ok) texDone++
  }
  // One model: its bounds are the footprint. World coords: worldX = -sceneZ, worldY = -sceneX.
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const w of wmo) {
    const b = bounds[`wmo:${w[0]}`]
    minX = Math.min(minX, b[0][0])
    maxX = Math.max(maxX, b[1][0])
    minZ = Math.min(minZ, b[0][2])
    maxZ = Math.max(maxZ, b[1][2])
  }
  const worldX = -(minZ + maxZ) / 2
  const worldY = -(minX + maxX) / 2
  const radius = Math.max(maxX - minX, maxZ - minZ) / 2
  const manifest = {
    key,
    name,
    mapId,
    source: 'wowforevermap.com',
    focus: [r2(worldX), r2(worldY)],
    radius: r2(Math.max(60, radius)),
    whole: true,
    wmo,
    m2: [],
    bounds,
  }
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, `${key}.json`), JSON.stringify(manifest))
  console.log(
    `+ ${key} (${mapId}): whole-map wmo ${wmo.length} (${texDone}/${texWanted.size} textures), focus (${r2(worldX)}, ${r2(worldY)}) r=${r2(radius)}`,
  )
}

async function buildDungeon(d, index) {
  const { key, name, mapId } = d
  if (Array.isArray(index.global) && index.global.includes(mapId)) {
    await buildWholeMap(d)
    return
  }
  const tiles = index[String(mapId)]
  if (!Array.isArray(tiles) || tiles.length === 0) {
    console.log(`- ${key} (${mapId}): no 3D tiles in the source index, skipped`)
    return
  }
  const wmoByUid = new Map()
  const m2ByUid = new Map()
  for (const [row, col] of tiles) {
    const j = await fetchJson(`${BASE}/${mapId}/${row}_${col}.json`)
    if (!j) continue
    for (const w of j.wmo ?? []) if (w && w[1] != null) wmoByUid.set(w[1], w)
    for (const m of j.m2 ?? []) if (m && m[1] != null) m2ByUid.set(m[1], m)
  }
  const wmoIds = [...new Set([...wmoByUid.values()].map((w) => w[0]))]
  const m2Ids = [...new Set([...m2ByUid.values()].map((m) => m[0]))]

  // Models: WMO buildings and M2 props. Textures referenced by the GLBs are mirrored too.
  const texWanted = new Set()
  const bounds = {}
  const keepM2 = new Set()
  const loadModel = async (kind, id) => {
    const dest = path.join(OUT, kind, `${id}.glb`)
    const ok = await fetchBuffer(`${BASE}/${kind}/${id}.glb`, dest)
    if (!ok) return null
    const buf = fs.readFileSync(dest)
    const gj = readGlbJson(buf)
    if (gj) {
      for (const img of gj.images ?? []) {
        const m = /tex\/([^/?#]+)$/.exec(img.uri || '')
        if (m) texWanted.add(m[1])
      }
    }
    return buf
  }
  for (const id of wmoIds) {
    const buf = await loadModel('wmo', id)
    if (!buf) continue
    const b = glbBounds(buf)
    if (b) bounds[`wmo:${id}`] = [b.min.map(r2), b.max.map(r2)]
  }
  for (const id of m2Ids) {
    const buf = await loadModel('m2', id)
    if (!buf) continue
    const b = glbBounds(buf)
    if (!b) continue
    const h = b.max[1] - b.min[1]
    bounds[`m2:${id}`] = [b.min.map(r2), b.max.map(r2)]
    // Some M2 exports use a much larger scale than the world (giant trees). Leave those out.
    if (h <= 45 && h >= 0.2) keepM2.add(id)
  }
  // Textures (shared across dungeons)
  let texDone = 0
  for (const t of texWanted) {
    const ok = await fetchBuffer(`${BASE}/tex/${t}`, path.join(OUT, 'tex', t))
    if (ok) texDone++
  }

  const wmo = [...wmoByUid.values()]
    .filter((w) => bounds[`wmo:${w[0]}`])
    .map((w) => [w[0], r2(w[2]), r2(w[3]), r2(w[4]), r2(w[5]), r2(w[6])])
  const m2 = [...m2ByUid.values()]
    .filter((m) => keepM2.has(m[0]))
    .map((m) => [m[0], r2(m[2]), r2(m[3]), r2(m[4]), r2(m[5]), r2(m[6]), r2(m[7]), r2(m[8] ?? 1)])

  // Focus point: centre of the biggest WMO building (the main keep / hall) in world coords.
  let best = null
  for (const w of wmoByUid.values()) {
    const b = bounds[`wmo:${w[0]}`]
    if (!b || b[1][1] - b[0][1] < 8) continue
    const area = (b[1][0] - b[0][0]) * (b[1][2] - b[0][2]) * (w[6] || 1) ** 2
    if (!best || area > best.area) best = { area, w, b }
  }
  if (!best) {
    console.log(`- ${key} (${mapId}): no usable WMO found, skipped`)
    return
  }
  const w = best.w
  const [sx, , sz, rotDeg, sc] = [w[2], w[3], w[4], w[5], w[6] || 1]
  // World coords: worldX = -sceneZ, worldY = -sceneX. Model centre offset is rotated about Y.
  const th = (rotDeg * Math.PI) / 180
  const cx = ((best.b[0][0] + best.b[1][0]) / 2) * sc
  const cz = ((best.b[0][2] + best.b[1][2]) / 2) * sc
  const rx = cx * Math.cos(th) + cz * Math.sin(th)
  const rz = -cx * Math.sin(th) + cz * Math.cos(th)
  const worldX = -(sz + rz)
  const worldY = -(sx + rx)
  const radius = Math.max((best.b[1][0] - best.b[0][0]) * sc, (best.b[1][2] - best.b[0][2]) * sc) / 2

  const manifest = {
    key,
    name,
    mapId,
    source: 'wowforevermap.com',
    focus: [r2(worldX), r2(worldY)],
    radius: r2(Math.max(60, radius)),
    wmo,
    m2,
    bounds,
  }
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, `${key}.json`), JSON.stringify(manifest))
  const mb = (n) => (n / 1024 / 1024).toFixed(1)
  console.log(
    `+ ${key} (${mapId}): tiles ${tiles.length}, wmo ${wmo.length} placements / ${wmoIds.length} models, m2 ${m2.length} placements / ${keepM2.size} of ${m2Ids.length} models (${texDone} textures), focus (${r2(worldX)}, ${r2(worldY)}) r=${r2(radius)}`,
  )
}

const only = process.argv.slice(2)
const index = await fetchJson(`${BASE}/index.json`)
if (!index) {
  console.error('Could not read the source index.')
  process.exit(1)
}
fs.mkdirSync(OUT, { recursive: true })
for (const d of DUNGEONS) {
  if (only.length && !only.includes(d.key)) continue
  try {
    await buildDungeon(d, index)
  } catch (err) {
    console.log(`! ${d.key}: ${err.message}`)
  }
}
