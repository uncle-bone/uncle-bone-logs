// Downloads 3D dungeon meshes from Chronicle's public Forever map manifest.
// Used with written permission from Emyrk, the author of Chronicle
// (see docs/permission-chronicle-email.png and PERMISSIONS.md): non-commercial use only.
//
//   node scripts/fetch-chronicle-maps3d.mjs                    -> all listed zones
//   node scripts/fetch-chronicle-maps3d.mjs deadmines          -> one zone
//
// Chronicle meshes use the frame (x, y, z) = (-worldX, height, worldY), centred on
// their own bounds. The manifest keeps our scene axes (rotFrame(-90) x rotY(270) =
// rotY(180)) and puts the mesh centre back with the placement translation:
//   worldX = cx - glbX, worldY = cy + glbZ   with (cx, cy) = centre of the mesh bounds.
//
// Chronicle files need EXT_meshopt_compression; the web viewer turns the decoder on
// with GLTFLoader.setMeshoptDecoder, and scripts/build-heights.mjs decodes them too.
// The GLB is saved as wmo/<mapID>.glb (no clash with wowforevermap file data IDs).
//
// Hyjal Summit (2981) is left out: the positions in our Hyjal log do not fit the
// Chronicle Hyjal mesh bounds, so the map would not line up with the log.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'web', 'public', 'maps3d')
const BASE = 'https://icons.chronicleclassic.com/forever/maps'
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (UncleBoneLogs map fetcher)' } }
const FRAME = 'wow-yup-mirrored-x'
// The placement turn in our scene: rotFrame (-90 deg) x this = 180 deg (X and Z negated).
const TURN = 270

const ZONES = [
  { key: 'shadowfang-keep', name: 'Shadowfang Keep', mapId: 33 },
  { key: 'stormwind-stockade', name: 'The Stockade', mapId: 34 },
  { key: 'deadmines', name: 'The Deadmines', mapId: 36 },
  { key: 'wailing-caverns', name: 'Wailing Caverns', mapId: 43 },
  { key: 'blackfathom-deeps', name: 'Blackfathom Deeps', mapId: 48 },
  { key: 'uldaman', name: 'Uldaman', mapId: 70 },
  { key: 'onyxias-lair', name: "Onyxia's Lair", mapId: 249 },
  { key: 'ragefire-chasm', name: 'Ragefire Chasm', mapId: 389 },
  { key: 'city-of-dalaran', name: 'City of Dalaran', mapId: 2959 },
  { key: 'the-drowned-city', name: 'The Drowned City', mapId: 2970 },
  { key: 'excavation-site-wetlands', name: 'Excavation Site: Wetlands', mapId: 2998 },
  { key: 'ruins-of-lordaeron', name: 'Ruins of Lordaeron', mapId: 2999 },
  { key: 'kroldok-stronghold', name: "Krol'dok Stronghold", mapId: 3039 },
  { key: 'the-barrow-deeps', name: 'The Barrow Deeps', mapId: 3052 },
]

const r2 = (v) => Math.round(v * 100) / 100

function readGlbJson(buf) {
  if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'glTF') return null
  const jsonLen = buf.readUInt32LE(12)
  return JSON.parse(buf.toString('utf8', 20, 20 + jsonLen))
}

/** Bounds of a GLB in its own scene units. Translation and uniform scale nodes only. */
function glbBounds(buf) {
  const gj = readGlbJson(buf)
  if (!gj) return null
  const parents = new Map()
  ;(gj.nodes ?? []).forEach((n, i) => (n.children ?? []).forEach((c) => parents.set(c, i)))
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < (gj.nodes?.length ?? 0); i++) {
    const node = gj.nodes[i]
    if (node.mesh == null) continue
    const chain = []
    for (let c = i; c != null; c = parents.get(c)) chain.unshift(c)
    let s = 1
    const t = [0, 0, 0]
    for (const ci of chain) {
      const cn = gj.nodes[ci]
      const cs = cn.scale ? cn.scale[0] : 1
      const ct = cn.translation ?? [0, 0, 0]
      t[0] += s * ct[0]
      t[1] += s * ct[1]
      t[2] += s * ct[2]
      s *= cs
    }
    for (const prim of gj.meshes[node.mesh].primitives ?? []) {
      const a = gj.accessors[prim.attributes?.POSITION]
      if (!a || !a.min || !a.max) continue
      for (let k = 0; k < 3; k++) {
        mn[k] = Math.min(mn[k], a.min[k] * s + t[k])
        mx[k] = Math.max(mx[k], a.max[k] * s + t[k])
      }
    }
  }
  if (!Number.isFinite(mn[0])) return null
  return { min: mn, max: mx }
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
  }
  return null
}

const only = process.argv.slice(2)
const manifest = await (await fetch(`${BASE}/manifest.json`, UA)).json()
for (const z of ZONES) {
  if (only.length && !only.includes(z.key)) continue
  const inst = (manifest.instances ?? []).find((i) => i.mapID === z.mapId)
  const mesh = inst?.mesh ?? (inst?.floors ?? []).map((f) => f.mesh).find(Boolean)
  if (!mesh?.path) {
    console.log(`- ${z.key} (${z.mapId}): no mesh in the Chronicle manifest, skipped`)
    continue
  }
  if (mesh.frame !== FRAME) {
    console.log(`- ${z.key} (${z.mapId}): mesh frame "${mesh.frame}" is not ${FRAME}, skipped`)
    continue
  }
  const buf = await fetchBuffer(`${BASE}/${mesh.path.replace(/^\/+/, '')}`)
  if (!buf) {
    console.log(`- ${z.key} (${z.mapId}): could not download ${mesh.path}, skipped`)
    continue
  }
  const b = glbBounds(buf)
  if (!b) {
    console.log(`- ${z.key} (${z.mapId}): could not read the mesh bounds, skipped`)
    continue
  }
  fs.mkdirSync(path.join(OUT, 'wmo'), { recursive: true })
  fs.writeFileSync(path.join(OUT, 'wmo', `${z.mapId}.glb`), buf)
  // Centre of the mesh in world coords, from the Chronicle manifest bounds.
  const cx = (mesh.bounds.minX + mesh.bounds.maxX) / 2
  const cy = (mesh.bounds.minY + mesh.bounds.maxY) / 2
  const radius = Math.max(mesh.bounds.maxX - mesh.bounds.minX, mesh.bounds.maxY - mesh.bounds.minY) / 2
  // The placement below assumes the GLB sits on its own centre in X and Z.
  const offX = (b.min[0] + b.max[0]) / 2
  const offZ = (b.min[2] + b.max[2]) / 2
  const off = Math.max(Math.abs(offX), Math.abs(offZ))
  const out = {
    key: z.key,
    name: z.name,
    mapId: z.mapId,
    source: 'chronicleclassic.com (permission, non-commercial)',
    focus: [r2(cx), r2(cy)],
    radius: r2(Math.max(60, radius)),
    whole: true,
    wmo: [[z.mapId, r2(-cy), 0, r2(-cx), TURN, 1]],
    m2: [],
    bounds: { [`wmo:${z.mapId}`]: [b.min.map(r2), b.max.map(r2)] },
  }
  fs.writeFileSync(path.join(OUT, `${z.key}.json`), JSON.stringify(out))
  console.log(
    `+ ${z.key} (${z.mapId}): ${(buf.length / 1024 / 1024).toFixed(2)} MB, focus (${r2(cx)}, ${r2(cy)}) r=${r2(radius)}, glb X ${b.min[0].toFixed(1)}..${b.max[0].toFixed(1)} Y ${b.min[1].toFixed(1)}..${b.max[1].toFixed(1)} Z ${b.min[2].toFixed(1)}..${b.max[2].toFixed(1)}${off > 2 ? `  WARN centre offset ${off.toFixed(1)} yd` : ''}`,
  )
}
