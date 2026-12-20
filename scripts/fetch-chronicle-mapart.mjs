// Downloads Chronicle's public Forever map manifest and the 2D map renders we use.
// Used with written permission from Emyrk, the author of Chronicle
// (see docs/permission-chronicle-email.png and PERMISSIONS.md): non-commercial use only.
//
//   node scripts/fetch-chronicle-mapart.mjs
//
// Writes:
//   web/public/cmaps/manifest.json          copy of the published map manifest
//   web/public/cmaps/renders/<name>.webp    zone renders for the Forever zones
//                                            that have no native floor art
//
// The renders come from the CDN as PNG and are converted to WebP afterwards with
//   python scripts/webp-renders.py
// (needs Pillow). Our own 2D images in web/public/maps are the same native floor
// art as the Chronicle tiles (checked pixel by pixel), so they stay as they are.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'web', 'public', 'cmaps')
const BASE = 'https://icons.chronicleclassic.com/forever/maps'
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (UncleBoneLogs map fetcher)' } }

// Renders with calibrated world bounds that our zones use (mapID -> render path).
const RENDERS = {
  2959: 'renders/2959-33df8d27f46e4bee-city-of-dalaran-v000-calibrated-shaded-water.png',
  2999: 'renders/RoL-shaded-aligned.png',
  3039: 'renders/kroldok-stronghold-v000-shaded-water-2400.png',
  // Scholomance: four floor renders with bounds in manifest.json renders.bounds.
  289: [
    'renders/289-floor-1-4128bff006fc42e6-289-scholomance-floor1-floor-1-v000-shaded-water-2400-mesh-bounds.png',
    'renders/289-floor-2-acfa9e944a4b48bb-289-scholomance-floor2-floor-2-v000-shaded-water-2400-mesh-bounds.png',
    'renders/289-floor-3-04e39bd159743501-289-scholomance-floor3-floor-3-v000-shaded-water-2400-mesh-bounds.png',
    'renders/289-floor-4-02ff9d94decac032-289-scholomance-floor4-floor-4-v000-shaded-water-2400-mesh-bounds.png',
  ],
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

fs.mkdirSync(path.join(OUT, 'renders'), { recursive: true })
const manifest = await fetchBuffer(`${BASE}/manifest.json`)
if (!manifest) {
  console.error('Could not download the Chronicle map manifest.')
  process.exit(1)
}
fs.writeFileSync(path.join(OUT, 'manifest.json'), manifest)
console.log(`+ manifest.json (${(manifest.length / 1024).toFixed(0)} KB)`)

for (const [mapId, list] of Object.entries(RENDERS)) {
  for (const rel of Array.isArray(list) ? list : [list]) {
    const buf = await fetchBuffer(`${BASE}/${rel}`)
    if (!buf) {
      console.log(`- ${mapId}: could not download ${rel}`)
      continue
    }
    const name = path.basename(rel)
    fs.writeFileSync(path.join(OUT, 'renders', name), buf)
    console.log(`+ ${mapId}: ${name} (${(buf.length / 1024 / 1024).toFixed(2)} MB)`)
  }
}
