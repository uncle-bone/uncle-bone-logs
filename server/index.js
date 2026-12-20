// Uncle Bone Logs — local server for development.
// It serves the built Chronicle-based frontend from web-dist and runs the exact
// same Worker code as production (worker/index.js), with a file-system bucket in
// data/r2/ instead of Cloudflare R2.
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import worker from '../worker/index.js'
import { storeReport } from '../worker/v1.js'
import { parseLog } from '../worker/parse.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const distDir = path.join(root, 'web-dist')
const bucketDir = path.join(root, 'data', 'r2')
const sampleLog = path.join(__dirname, 'sample', 'shadowfang-keep.txt')
const PORT = Number(process.env.PORT || 3003)

fs.mkdirSync(bucketDir, { recursive: true })

function keyPath(key) {
  const clean = String(key).replace(/\\/g, '/').replace(/^\/+/, '')
  if (clean.includes('..')) throw new Error('bad key')
  return path.join(bucketDir, ...clean.split('/'))
}

const FILES = {
  async get(key) {
    try {
      const file = keyPath(key)
      const stat = await fs.promises.stat(file)
      if (!stat.isFile()) return null
      return {
        async text() {
          return fs.promises.readFile(file, 'utf8')
        },
        async arrayBuffer() {
          const buf = await fs.promises.readFile(file)
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        },
      }
    } catch {
      return null
    }
  },
  async put(key, value) {
    const file = keyPath(key)
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    if (typeof value === 'string') await fs.promises.writeFile(file, value, 'utf8')
    else if (value instanceof Uint8Array) await fs.promises.writeFile(file, Buffer.from(value))
    else if (value instanceof ArrayBuffer) await fs.promises.writeFile(file, Buffer.from(value))
    else await fs.promises.writeFile(file, String(value), 'utf8')
  },
  async delete(key) {
    try {
      await fs.promises.unlink(keyPath(key))
    } catch {
      /* ignore */
    }
  },
  async list({ prefix = '', cursor, limit = 1000 } = {}) {
    const base = keyPath(prefix)
    const objects = []
    const walk = async (dir) => {
      let entries = []
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          await walk(full)
        } else if (ent.isFile()) {
          const st = await fs.promises.stat(full)
          const key = path.relative(bucketDir, full).split(path.sep).join('/')
          objects.push({ key, size: st.size, uploaded: st.mtime })
        }
      }
    }
    await walk(base)
    objects.sort((a, b) => a.key.localeCompare(b.key))
    const start = Number(cursor) || 0
    const page = objects.slice(start, start + limit)
    const truncated = start + limit < objects.length
    return { objects: page, truncated, cursor: truncated ? String(start + limit) : undefined }
  },
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
}

function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
}

const ASSETS = {
  async fetch(request) {
    const url = new URL(request.url)
    let rel = decodeURIComponent(url.pathname)
    if (rel.endsWith('/')) rel += 'index.html'
    if (rel === '/admin') rel = '/admin.html'
    const target = path.resolve(distDir, '.' + rel)
    if (!target.startsWith(distDir)) return new Response('Not found', { status: 404 })
    let file = target
    try {
      const st = await fs.promises.stat(file)
      if (!st.isFile()) file = ''
    } catch {
      file = ''
    }
    if (!file) {
      const base = path.basename(rel)
      if (base.includes('.')) return new Response('Not found', { status: 404 })
      file = path.join(distDir, 'index.html')
      try {
        await fs.promises.stat(file)
      } catch {
        return new Response('Frontend is not built. Run: npm run build', { status: 404 })
      }
    }
    const buf = await fs.promises.readFile(file)
    const headers = { 'Content-Type': contentType(file) }
    if (file.includes(`${path.sep}assets${path.sep}`)) headers['Cache-Control'] = 'public, max-age=31536000, immutable'
    return new Response(request.method === 'HEAD' ? null : buf, { status: 200, headers })
  },
}

const env = {
  FILES,
  ASSETS,
  ADMIN_KEY: process.env.ADMIN_KEY,
  WCL_CLIENT_ID: process.env.WCL_CLIENT_ID,
  WCL_CLIENT_ID2: process.env.WCL_CLIENT_ID2,
  WCL_CLIENT_SECRET: process.env.WCL_CLIENT_SECRET,
  WCL_CLIENT_SECRET2: process.env.WCL_CLIENT_SECRET2,
}

async function seedSample() {
  try {
    if (!fs.existsSync(sampleLog)) return
    const existing = await FILES.get('chr/logs/sample-shadowfang.json')
    if (existing) return
    const text = fs.readFileSync(sampleLog, 'utf8')
    const report = parseLog(text, { instanceId: 'sample-shadowfang' })
    report.fileName = 'WoWCombatLog-Shadowfang-Keep.txt'
    await storeReport(env, { ...report, id: 'sample-shadowfang', uploadedAt: Date.now(), isSample: true }, report.source)
    console.log(`[unclebone] sample run ready: ${report.fights.length} pulls`)
  } catch (err) {
    console.error('[unclebone] could not seed the sample log:', err)
  }
}

const app = express()
app.disable('x-powered-by')
app.use(express.raw({ type: () => true, limit: '150mb' }))

app.use(async (req, res) => {
  try {
    const origin = `http://${req.headers.host || '127.0.0.1:' + PORT}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      if (Array.isArray(v)) for (const item of v) headers.append(k, item)
      else headers.set(k, v)
    }
    const init = { method: req.method, headers }
    const hasBody = !['GET', 'HEAD'].includes(req.method) && req.body && req.body.length
    if (hasBody) init.body = req.body
    const request = new Request(origin + req.originalUrl, init)
    const response = await worker.fetch(request, env)
    res.status(response.status)
    for (const [k, v] of response.headers) {
      if (k.toLowerCase() === 'set-cookie') continue
      res.setHeader(k, v)
    }
    const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    if (cookies.length) res.setHeader('Set-Cookie', cookies)
    const buf = Buffer.from(await response.arrayBuffer())
    res.end(buf)
  } catch (err) {
    console.error('[unclebone] request failed:', err)
    res.status(500).json({ error: 'Something went wrong on our side.' })
  }
})

seedSample().then(() => {
  const HOST = process.env.HOST_BIND || '0.0.0.0'
  app.listen(PORT, HOST, () => {
    console.log(`[unclebone] local server on http://${HOST}:${PORT}`)
  })
})
