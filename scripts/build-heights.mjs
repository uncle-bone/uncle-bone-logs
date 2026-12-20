// Builds a ground height grid for every 3D dungeon manifest from the WMO building
// geometry. The combat log has no height (Z) value, so the replay uses this grid to
// put players and creatures on the real floor of the dungeon.
//
//   node scripts/build-heights.mjs            -> all manifests in web/public/maps3d
//   node scripts/build-heights.mjs <key>      -> one dungeon
//
// Each manifest gets: ground = { x0, y0, cs, nx, ny, h }  (base64 Int16Array, world Y in
// whole yards, -32768 = no floor). World X runs along grid X, world Y along grid Y.
// A cell keeps the lowest surface above it, which is the floor (not the roof above it).

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'

await MeshoptDecoder.ready

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'web', 'public', 'maps3d')
const MAX_CELLS = 300
const NONE = -32768

const CS = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

function readGlb(file) {
  const buf = fs.readFileSync(file)
  if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'glTF') return []
  const jsonLen = buf.readUInt32LE(12)
  const gj = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen))
  const binStart = 20 + jsonLen + 8
  const bin = buf.subarray(binStart)
  // Chronicle meshes use EXT_meshopt_compression: decode those buffer views first.
  const views = new Map()
  const viewBytes = (i) => {
    if (views.has(i)) return views.get(i)
    const bv = gj.bufferViews[i]
    let out
    const ext = bv.extensions?.EXT_meshopt_compression
    if (ext) {
      out = new Uint8Array(ext.count * ext.byteStride)
      MeshoptDecoder.decodeGltfBuffer(out, ext.count, ext.byteStride, bin.subarray(ext.byteOffset, ext.byteOffset + ext.byteLength), ext.mode, ext.filter ?? 'NONE')
    } else {
      out = bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength)
    }
    views.set(i, out)
    return out
  }
  const readValue = (dv, o, ct) =>
    ct === 5126 ? dv.getFloat32(o, true) : ct === 5125 ? dv.getUint32(o, true) : ct === 5123 ? dv.getUint16(o, true) : ct === 5122 ? dv.getInt16(o, true) : ct === 5121 ? dv.getUint8(o) : dv.getInt8(o)
  const readAcc = (idx) => {
    const acc = gj.accessors[idx]
    const bv = gj.bufferViews[acc.bufferView]
    const data = viewBytes(acc.bufferView)
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const cs = CS[acc.componentType]
    const n = NC[acc.type]
    const stride = bv.byteStride || cs * n
    const base = acc.byteOffset || 0
    const out = []
    for (let i = 0; i < acc.count; i++) {
      const off = base + i * stride
      if (n === 1) out.push(readValue(dv, off, acc.componentType))
      else {
        const v = []
        for (let k = 0; k < n; k++) v.push(readValue(dv, off + k * cs, acc.componentType))
        out.push(v)
      }
    }
    return out
  }
  // World transform of every node that holds a mesh (translation + uniform scale only).
  const parents = new Map()
  ;(gj.nodes ?? []).forEach((nd, i) => (nd.children ?? []).forEach((c) => parents.set(c, i)))
  const prims = []
  for (let ni = 0; ni < (gj.nodes?.length ?? 0); ni++) {
    const node = gj.nodes[ni]
    if (node.mesh == null) continue
    const chain = []
    for (let c = ni; c != null; c = parents.get(c)) chain.unshift(c)
    let sc = 1
    const tr = [0, 0, 0]
    for (const ci of chain) {
      const cn = gj.nodes[ci]
      const cs = cn.scale ? cn.scale[0] : 1
      const ct = cn.translation ?? [0, 0, 0]
      tr[0] += sc * ct[0]
      tr[1] += sc * ct[1]
      tr[2] += sc * ct[2]
      sc *= cs
    }
    for (const prim of gj.meshes[node.mesh].primitives ?? []) {
      if (prim.attributes?.POSITION == null) continue
      const pos = readAcc(prim.attributes.POSITION)
      for (const p of pos) {
        p[0] = p[0] * sc + tr[0]
        p[1] = p[1] * sc + tr[1]
        p[2] = p[2] * sc + tr[2]
      }
      const idx = prim.indices != null ? readAcc(prim.indices) : pos.map((_, i) => i)
      prims.push({ pos, idx })
    }
  }
  return prims
}

const deg = Math.PI / 180

function buildGround(m) {
  const glbs = new Map()
  const getGlb = (fid) => {
    if (!glbs.has(fid)) glbs.set(fid, readGlb(path.join(OUT, 'wmo', `${fid}.glb`)))
    return glbs.get(fid)
  }
  // World bounds of every placement from the model bounds in the manifest.
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  const placed = []
  for (const [fid, sx, sy, sz, rot, scale] of m.wmo) {
    const b = m.bounds?.[`wmo:${fid}`]
    if (!b) continue
    const th = rot * deg
    const cos = Math.cos(th)
    const sin = Math.sin(th)
    const sc = scale || 1
    const xs = []
    const ys = []
    for (const lx of [b[0][0], b[1][0]]) {
      for (const lz of [b[0][2], b[1][2]]) {
        const rx = lx * sc * cos + lz * sc * sin
        const rz = -lx * sc * sin + lz * sc * cos
        xs.push(-(sz + rz))
        ys.push(-(sx + rx))
      }
    }
    minX = Math.min(minX, ...xs)
    maxX = Math.max(maxX, ...xs)
    minY = Math.min(minY, ...ys)
    maxY = Math.max(maxY, ...ys)
    placed.push({ fid, sx, sy, sz, cos, sin, sc })
  }
  if (!placed.length) return null
  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)
  const cs = Math.max(spanX, spanY) / MAX_CELLS
  const nx = Math.ceil(spanX / cs) + 1
  const ny = Math.ceil(spanY / cs) + 1
  const h = new Int16Array(nx * ny).fill(NONE)

  // Rasterise every WMO triangle top-down; keep the lowest surface in each cell.
  for (const w of placed) {
    for (const prim of getGlb(w.fid)) {
      const pos = prim.pos
      const idx = prim.idx
      // World vertices for this placement (cache per vertex index).
      const n = pos.length
      const wx = new Float32Array(n)
      const wy = new Float32Array(n)
      const wh = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        const p = pos[i]
        const lx = p[0] * w.sc
        const lz = p[2] * w.sc
        const rx = lx * w.cos + lz * w.sin
        const rz = -lx * w.sin + lz * w.cos
        wx[i] = -(w.sz + rz)
        wy[i] = -(w.sx + rx)
        wh[i] = w.sy + p[1] * w.sc
      }
      for (let i = 0; i + 2 < idx.length; i += 3) {
        const a = idx[i]
        const b2 = idx[i + 1]
        const c = idx[i + 2]
        const ax = wx[a], ay = wy[a], bx = wx[b2], by = wy[b2], cx = wx[c], cy = wy[c]
        const tminX = Math.min(ax, bx, cx), tmaxX = Math.max(ax, bx, cx)
        const tminY = Math.min(ay, by, cy), tmaxY = Math.max(ay, by, cy)
        const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if (Math.abs(d) < 1e-9) continue
        const ix0 = Math.max(0, Math.floor((tminX - minX) / cs))
        const ix1 = Math.min(nx - 1, Math.floor((tmaxX - minX) / cs))
        const iy0 = Math.max(0, Math.floor((tminY - minY) / cs))
        const iy1 = Math.min(ny - 1, Math.floor((tmaxY - minY) / cs))
        for (let gy = iy0; gy <= iy1; gy++) {
          const py = minY + gy * cs
          for (let gx = ix0; gx <= ix1; gx++) {
            const px = minX + gx * cs
            const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / d
            const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / d
            const l3 = 1 - l1 - l2
            if (l1 < -0.02 || l2 < -0.02 || l3 < -0.02) continue
            const y = wh[a] * l1 + wh[b2] * l2 + wh[c] * l3
            if (!Number.isFinite(y)) continue
            const yi = Math.round(y)
            const k = gy * nx + gx
            if (h[k] === NONE || yi < h[k]) h[k] = Math.min(32767, Math.max(-32767, yi))
          }
        }
      }
    }
  }
  return { x0: Math.round(minX * 100) / 100, y0: Math.round(minY * 100) / 100, cs: Math.round(cs * 1000) / 1000, nx, ny, h: Buffer.from(h.buffer, h.byteOffset, h.byteLength).toString('base64') }
}

const only = process.argv.slice(2)
const files = fs.readdirSync(OUT).filter((f) => f.endsWith('.json'))
for (const f of files) {
  const key = f.replace(/\.json$/, '')
  if (only.length && !only.includes(key)) continue
  const file = path.join(OUT, f)
  const m = JSON.parse(fs.readFileSync(file, 'utf8'))
  const t0 = Date.now()
  const ground = buildGround(m)
  if (!ground) {
    console.log(`- ${key}: no WMO bounds, skipped`)
    continue
  }
  const h = new Int16Array(Buffer.from(ground.h, 'base64').buffer.slice(0))
  let filled = 0
  let low = Infinity
  let high = -Infinity
  for (const v of h) {
    if (v === NONE) continue
    filled++
    if (v < low) low = v
    if (v > high) high = v
  }
  m.ground = ground
  fs.writeFileSync(file, JSON.stringify(m))
  console.log(`+ ${key}: grid ${ground.nx}x${ground.ny} cell ${ground.cs} yd, ${filled} floor cells, height ${low}..${high} yd (${Date.now() - t0} ms)`)
}
