// Downloads every 3D dungeon mesh and calibrated 2D map render that Chronicle
// publishes for WoW Forever (and Turtle WoW for the classic raids), and writes a
// typed index used by the app: web/src/lib/chronicleMaps.ts
//
// Used with written permission from Emyrk, the author of Chronicle
// (see docs/permission-chronicle-email.png and PERMISSIONS.md): non-commercial use only.
//
//   node scripts/fetch-chronicle-maps.mjs
//
// Sources:
//   https://icons.chronicleclassic.com/forever/maps/manifest.json   (Forever)
//   https://icons.chronicleclassic.com/turtle/maps/manifest.json    (Turtle)
//
// Files:
//   web/public/cmaps/3d/<mapID>[-f<floor>].glb   meshes (per-floor when Chronicle has them)
//   web/public/cmaps/renders/<name>.webp         2D renders (PNG downloads are turned into
//                                                WebP afterwards: python scripts/webp-renders.py)
// The 14 single-mesh Forever zones already stored in web/public/maps3d/wmo/<mapID>.glb
// are reused (url /maps3d/wmo/<mapID>.glb).
//
// Chronicle mesh frame: (glTF x, y, z) = (-worldX, height, worldY), announced as
// "wow-yup-mirrored-x". The scene places it from the mesh's world bounds alone.
// A floor render's bounds (minX/maxX/minY/maxY) become our map floor bounds
// [LocLeft, LocRight, LocTop, LocBottom] = [maxY, minY, maxX, minX].

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC = path.join(ROOT, 'web', 'public', 'cmaps')
const OUT_TS = path.join(ROOT, 'web', 'src', 'lib', 'chronicleMaps.ts')
const CDN = 'https://icons.chronicleclassic.com'
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (UncleBoneLogs map fetcher)' } }
const FRAME = 'wow-yup-mirrored-x'

// Instances that come from Turtle WoW's manifest: the classic raids Forever's manifest
// lacks, plus Blackrock Spire's calibrated 2D render (Forever's manifest has no render).
const TURTLE_IDS = [469, 409, 533, 509, 531, 309, 229]
// Hyjal Summit: the mesh does not fit our Hyjal logs (see fetch-chronicle-maps3d.mjs),
// so only its calibrated 2D render is used.
const SKIP_MESH_IDS = new Set([2981])
// Extra zone key that is not yet in ZONE_MAPS when this script first runs.
const EXTRA_KEYS = { 2981: 'hyjal-summit' }
const EXISTING_WMO_IDS = new Set([33, 34, 36, 43, 48, 70, 249, 389, 2959, 2970, 2998, 2999, 3039, 3052])

const r4 = (v) => Math.round(v * 10000) / 10000

// The site rejects files over 25 MiB. Bigger GLBs are stored as <name>.glb.p1, .p2, ...
// plus <name>.glb.parts.json (the list of part URLs); the viewer's mesh loader
// (web/src/chronicle/Map/dungeonMeshes.ts) joins them back before parsing.
const PART_BYTES = 20 * 1024 * 1024
const SPLIT_OVER = 24 * 1024 * 1024

function splitLargeGlb(dest, url, name) {
  const partsJson = `${dest}.parts.json`
  if (fs.existsSync(partsJson)) return
  if (!fs.existsSync(dest)) return
  const buf = fs.readFileSync(dest)
  if (buf.length <= SPLIT_OVER) return
  const urls = []
  for (let i = 0, n = 1; i < buf.length; i += PART_BYTES, n++) {
    const part = `${dest}.p${n}`
    fs.writeFileSync(part, buf.subarray(i, Math.min(buf.length, i + PART_BYTES)))
    urls.push(`${url}.p${n}`)
    console.log(`  part 3d/${name}.p${n}`)
  }
  fs.writeFileSync(partsJson, JSON.stringify(urls))
  fs.rmSync(dest, { force: true })
}

async function fetchJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, UA)
      if (res.ok) return await res.json()
      if (res.status === 404) return null
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 500 + i * 700))
  }
  return null
}

async function fetchBuffer(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, UA)
      if (res.ok) return Buffer.from(await res.arrayBuffer())
      if (res.status === 404) return null
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 500 + i * 700))
  }
  return null
}

function zoneKeys() {
  const src = fs.readFileSync(path.join(ROOT, 'web', 'src', 'lib', 'maps.ts'), 'utf8')
  const map = { ...EXTRA_KEYS }
  for (const m of src.matchAll(/key:\s*'([a-z0-9-]+)'[\s\S]{0,400}?mapIds:\s*\[([0-9,\s]+)\]/g)) {
    for (const id of m[2].split(',').map((s) => Number(s.trim())).filter(Boolean)) {
      if (!(id in map)) map[id] = m[1]
    }
  }
  return map
}

const forever = await fetchJson(`${CDN}/forever/maps/manifest.json`)
const turtle = await fetchJson(`${CDN}/turtle/maps/manifest.json`)
if (!forever || !turtle) {
  console.error('Could not download the Chronicle map manifests.')
  process.exit(1)
}
const keys = zoneKeys()
fs.mkdirSync(path.join(PUBLIC, '3d'), { recursive: true })
fs.mkdirSync(path.join(PUBLIC, 'renders'), { recursive: true })

const out = {}
const notes = []

// Every Forever instance, plus the Turtle raid instances.
const sources = [
  ...(forever.instances ?? []).map((inst) => ({ ns: 'forever', inst })),
  ...TURTLE_IDS.map((id) => ({ ns: 'turtle', inst: (turtle.instances ?? []).find((i) => i.mapID === id) })).filter((s) => s.inst),
]

for (const { ns, inst } of sources) {
  const key = keys[inst.mapID]
  if (!key) {
    notes.push(`- ${inst.mapID} ${inst.name}: no zone key in maps.ts, skipped`)
    continue
  }
  const entry = (out[key] ??= { key, mapId: inst.mapID, name: inst.name, meshes: [], renders: [] })
  const base = `${CDN}/${ns}/maps/`

  // ---- meshes
  const meshItems = []
  const hasFloorMeshes = (inst.floors ?? []).some((f) => f.mesh)
  if (inst.mesh && !hasFloorMeshes) meshItems.push({ floor: null, mesh: inst.mesh, ns })
  for (const f of inst.floors ?? []) {
    if (f.mesh) meshItems.push({ floor: f.floor ?? null, mesh: f.mesh, ns })
  }
  for (const { floor, mesh, ns: mns } of meshItems) {
    if (SKIP_MESH_IDS.has(inst.mapID)) continue
    if (entry.meshes.some((m) => m.floor === floor)) continue
    if (mesh.frame !== FRAME) {
      notes.push(`- ${key} (${inst.mapID}): mesh frame ${mesh.frame} is not ${FRAME}, skipped`)
      continue
    }
    const b = mesh.bounds
    if (!b || !(b.maxX > b.minX) || !(b.maxY > b.minY)) continue
    const absolute = /^https?:\/\//.test(mesh.path)
    const srcUrl = absolute ? mesh.path : `${base}${mesh.path.replace(/^\/+/, '')}`
    let url
    if (floor === null && EXISTING_WMO_IDS.has(inst.mapID)) {
      url = `/maps3d/wmo/${inst.mapID}.glb`
    } else {
      const name = floor === null ? `${inst.mapID}.glb` : `${inst.mapID}-f${floor}.glb`
      const dest = path.join(PUBLIC, '3d', name)
      if ((!fs.existsSync(dest) || fs.statSync(dest).size < 4096) && !fs.existsSync(`${dest}.parts.json`)) {
        const buf = await fetchBuffer(srcUrl)
        if (!buf) {
          notes.push(`- ${key} (${inst.mapID})${floor ? ' floor ' + floor : ''}: mesh download failed`)
          continue
        }
        fs.writeFileSync(dest, buf)
        console.log(`+ 3d/${name} ${(buf.length / 1048576).toFixed(2)} MB`)
      }
      url = `/cmaps/3d/${name}`
      splitLargeGlb(dest, url, name)
    }
    const item = {
      floor,
      url,
      bounds: { minX: r4(b.minX), maxX: r4(b.maxX), minY: r4(b.minY), maxY: r4(b.maxY) },
    }
    if (mesh.liquid && /^#[0-9a-f]{6}$/i.test(mesh.liquid.color) && mesh.liquid.opacity > 0 && mesh.liquid.opacity <= 1) {
      item.liquid = { color: mesh.liquid.color, opacity: mesh.liquid.opacity }
    }
    entry.meshes.push(item)
  }

  // ---- renders (calibrated 2D images; Forever wins over Turtle for the same instance)
  const renderItems = []
  if (ns === 'turtle' && inst.mapID === 249) continue // Forever's Onyxia render is the calibrated one
  const floorRenders = (inst.floors ?? []).filter((f) => f.renders)
  if (floorRenders.length) {
    for (const f of floorRenders) renderItems.push({ floor: f.floor ?? null, r: f.renders })
  } else if (inst.renders) {
    renderItems.push({ floor: null, r: inst.renders })
  }
  for (const { floor, r } of renderItems) {
    const b = r.bounds
    if (!b || !(b.maxX > b.minX) || !(b.maxY > b.minY)) {
      notes.push(`- ${key} (${inst.mapID}): render without bounds, skipped (${r.path})`)
      continue
    }
    const file = path.basename(r.path)
    const webpName = file.replace(/\.(png|webp)$/i, '.webp')
    const dest = path.join(PUBLIC, 'renders', webpName)
    const pngPath = path.join(PUBLIC, 'renders', file)
    if (!fs.existsSync(dest) && !fs.existsSync(pngPath)) {
      const buf = await fetchBuffer(`${base}${r.path.replace(/^\/+/, '')}`)
      if (!buf) {
        notes.push(`- ${key} (${inst.mapID}): render download failed (${r.path})`)
        continue
      }
      fs.writeFileSync(/\.webp$/i.test(file) ? dest : pngPath, buf)
      console.log(`+ renders/${file} ${(buf.length / 1048576).toFixed(2)} MB`)
    }
    entry.renders.push({
      floor,
      url: `/cmaps/renders/${webpName}`,
      bounds: [r4(b.maxY), r4(b.minY), r4(b.maxX), r4(b.minX)],
    })
  }
}

// Stable order: meshes/renders by floor, null first.
for (const e of Object.values(out)) {
  const byFloor = (a, b) => (a.floor ?? -1) - (b.floor ?? -1)
  e.meshes.sort(byFloor)
  e.renders.sort(byFloor)
}

const body = `// Generated by scripts/fetch-chronicle-maps.mjs — do not edit by hand.
// Map data from Chronicle (chronicleclassic.com), used with permission (see PERMISSIONS.md).
// 3D meshes: Chronicle Forever + Turtle manifests. 2D renders: Chronicle's calibrated
// floor images with world bounds. Bounds are [LocLeft, LocRight, LocTop, LocBottom].

export type ChronicleMesh = {
  floor: number | null
  url: string
  bounds: { minX: number; maxX: number; minY: number; maxY: number }
  liquid?: { color: string; opacity: number }
}

export type ChronicleRender = {
  floor: number | null
  url: string
  bounds: [number, number, number, number]
}

export type ChronicleMap = {
  key: string
  mapId: number
  name: string
  meshes: ChronicleMesh[]
  renders: ChronicleRender[]
}

export const CHRONICLE_MAPS: Record<string, ChronicleMap> = ${JSON.stringify(out, null, 2)}

export function chronicleMapFor(mapIds: readonly number[] | undefined, zoneKey?: string | null): ChronicleMap | null {
  if (zoneKey && CHRONICLE_MAPS[zoneKey]) return CHRONICLE_MAPS[zoneKey]
  for (const m of Object.values(CHRONICLE_MAPS)) {
    if (mapIds?.includes(m.mapId)) return m
  }
  return null
}
`
fs.writeFileSync(OUT_TS, body)
console.log(`\nWrote ${path.relative(ROOT, OUT_TS)} with ${Object.keys(out).length} zones.`)
for (const e of Object.values(out)) {
  console.log(
    `${String(e.mapId).padStart(5)} ${e.key.padEnd(26)} meshes ${String(e.meshes.length).padStart(2)}${e.meshes.some((m) => m.floor !== null) ? ' (floors ' + e.meshes.map((m) => m.floor).join(',') + ')' : ''}  renders ${e.renders.length}${e.renders.some((r) => r.floor !== null) ? ' (floors ' + e.renders.map((r) => r.floor).join(',') + ')' : ''}`,
  )
}
if (notes.length) console.log('\nNotes:\n' + notes.join('\n'))
