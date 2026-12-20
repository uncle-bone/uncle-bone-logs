// Uncle Bone Logs — Cloudflare Worker: JSON API + static frontend.
// Same API as server/index.js. Reports are stored as JSON objects in the R2 bucket
// (env.FILES); the sample run is a static file shipped with the frontend.

import { parseLog } from './parse.js'
import { storeReport, makeSummary, handleV1, SAMPLE_ID } from './v1.js'
import { handleAdmin } from './admin.js'
import { setWclConfig, wclConfigured, searchWcl, importWclReport, wclImportMeta, wclImportEvents, wclAuthorizeUrl, wclExchangeCode, wclRefreshToken, wclUserReports, WclError, RULESETS } from './wcl.js'

const WCL_REGIONS = ['EU', 'US', 'KR', 'TW']
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024
// Already-parsed reports (built in the browser for logs over 30 MB and Warcraft Logs imports)
// are much smaller than the raw log file.
const MAX_PARSED_BYTES = 60 * 1024 * 1024
const SAMPLE_CREATED_AT = 1797540000000

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  })
}

function randomId() {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s
}

/* ------------------------------------------------------------------ */
/* Storage (R2: env.FILES)                                             */
/* ------------------------------------------------------------------ */

async function readIndex(env) {
  try {
    const obj = await env.FILES.get('index.json')
    if (!obj) return []
    const list = JSON.parse(await obj.text())
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/** Stores a report and puts its summary at the top of the index. */
async function saveReport(env, out, source) {
  return storeReport(env, out, source)
}

async function loadSampleText(env, url) {
  if (!env.ASSETS) return null
  try {
    const res = await env.ASSETS.fetch(new Request(new URL('/sample-report.json', url)))
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* Warcraft Logs                                                       */
/* ------------------------------------------------------------------ */

const searchCache = new Map()
const SEARCH_TTL = 5 * 60 * 1000

function sendWclError(err) {
  if (err instanceof WclError) {
    const status =
      err.code === 'not_configured' ? 503 : err.code === 'bad_request' ? 400 : err.code === 'not_found' || err.code === 'empty_report' ? 404 : err.code === 'rate_limited' ? 429 : 502
    return json({ error: err.message, code: err.code }, status)
  }
  console.error('warcraft logs error:', err)
  return json({ error: 'Warcraft Logs import failed. Try again in a moment.' }, 502)
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Warcraft Logs user login (OAuth authorization code flow)            */
/* Sessions live in the R2 bucket: sessions/<sid>.json                 */
/* ------------------------------------------------------------------ */

const WCL_SESSION_MAX_AGE = 30 * 24 * 3600

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (!k) continue
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim())
    } catch {
      out[k] = part.slice(i + 1).trim()
    }
  }
  return out
}

function cookieLine(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Secure`
}

function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return new Response(null, { status: 302, headers })
}

async function getWclSession(env, sid) {
  if (!sid || !/^[a-f0-9]{16,80}$/.test(sid)) return null
  const obj = await env.FILES.get(`sessions/${sid}.json`)
  if (!obj) return null
  try {
    const s = JSON.parse(await obj.text())
    if (!s || !s.accessToken || Date.now() - s.createdAt > WCL_SESSION_MAX_AGE * 1000) return null
    return s
  } catch {
    return null
  }
}

async function putWclSession(env, sid, sess) {
  await env.FILES.put(`sessions/${sid}.json`, JSON.stringify(sess))
}

async function wclAccessToken(sess) {
  if (Date.now() < sess.expiresAt - 60_000) return sess.accessToken
  if (!sess.refreshToken) throw new WclError('expired', 'Warcraft Logs sign-in expired. Log in again.')
  const tok = await wclRefreshToken(sess.refreshToken)
  sess.accessToken = tok.access_token
  sess.refreshToken = tok.refresh_token || sess.refreshToken
  sess.expiresAt = Date.now() + (Number(tok.expires_in) || 3600) * 1000
  return sess.accessToken
}

async function handleApi(request, env, url) {
  const p = url.pathname
  const method = request.method

  if (p === '/api/health') return json({ ok: true })

  if (p === '/api/reports' && method === 'GET') {
    const list = await readIndex(env)
    const sampleText = await loadSampleText(env, url)
    if (sampleText) {
      try {
        const sample = JSON.parse(sampleText)
        list.push(makeSummary({ ...sample, id: SAMPLE_ID, uploadedAt: sample.uploadedAt || SAMPLE_CREATED_AT, isSample: true }, sample.source || 'upload', new TextEncoder().encode(sampleText).length))
      } catch {
        /* ignore a broken sample file */
      }
    }
    list.sort((a, b) => (b.isSample ? 1 : 0) - (a.isSample ? 1 : 0) || (b.startTime || 0) - (a.startTime || 0))
    return json({ reports: list })
  }

  if (p.startsWith('/api/reports/') && method === 'GET') {
    let id = ''
    try {
      id = decodeURIComponent(p.slice('/api/reports/'.length))
    } catch {
      return json({ error: 'Run not found. It may have been removed.' }, 404)
    }
    if (id === SAMPLE_ID) {
      const text = await loadSampleText(env, url)
      if (!text) return json({ error: 'Run not found. It may have been removed.' }, 404)
      return new Response(text, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' } })
    }
    if (!/^[a-z0-9-]{1,64}$/.test(id)) return json({ error: 'Run not found. It may have been removed.' }, 404)
    const obj = await env.FILES.get(`r/${id}.json`)
    if (!obj) return json({ error: 'Run not found. It may have been removed.' }, 404)
    return new Response(await obj.text(), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' } })
  }

  if (p === '/api/reports' && method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0)
    if (len > MAX_UPLOAD_BYTES) {
      return json({ error: 'That log is larger than 40 MB. Split the log or upload only the session you need.' }, 413)
    }
    const text = await request.text()
    if (!text.trim()) return json({ error: 'The file is empty.' }, 400)
    if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES + 1024) {
      return json({ error: 'That log is larger than 40 MB. Split the log or upload only the session you need.' }, 413)
    }
    const rawName = request.headers.get('x-file-name') || 'WoWCombatLog.txt'
    let fileName = 'WoWCombatLog.txt'
    try {
      fileName = decodeURIComponent(rawName).slice(0, 200)
    } catch {
      fileName = rawName.slice(0, 200)
    }
    try {
      const id = randomId()
      const report = parseLog(text, { instanceId: id })
      if (!report.fights.length) {
        return json({ error: 'No fights found in this file. It has no damage or healing events. Fight something in the game and upload the new log.' }, 422)
      }
      const createdAt = Date.now()
      const zone = report.zone || 'Unknown'
      const out = { ...report, id, title: report.title || zone, zone, fileName, uploadedAt: createdAt, isSample: false }
      const summary = await saveReport(env, out, out.source)
      return json({ id, summary }, 201)
    } catch (err) {
      console.error('upload failed:', err)
      return json({ error: 'Could not read this combat log.' }, 500)
    }
  }

  // A report that the browser already parsed (big log files) or built (Warcraft Logs imports).
  if (p === '/api/reports/parsed' && method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0)
    if (len > MAX_PARSED_BYTES) return json({ error: 'That report is too large to upload.' }, 413)
    let body = null
    try {
      const rawText = await request.text()
      if (rawText.length > MAX_PARSED_BYTES) return json({ error: 'That report is too large to upload.' }, 413)
      body = JSON.parse(rawText)
    } catch {
      body = null
    }
    const report = body && typeof body === 'object' ? body.report : null
    if (!report || typeof report !== 'object' || !Array.isArray(report.fights)) {
      return json({ error: 'The report data is not valid.' }, 400)
    }
    if (!report.fights.length) {
      return json({ error: 'No fights found in this file. It has no damage or healing events. Fight something in the game and upload the new log.' }, 422)
    }
    try {
      const id = randomId()
      const createdAt = Date.now()
      const zone = report.zone || 'Unknown'
      const source = report.source === 'warcraftlogs' ? 'warcraftlogs' : 'upload'
      const fileName = body.fileName ? String(body.fileName).slice(0, 200) : report.fileName || null
      const out = { ...report, id, title: report.title || zone, zone, fileName, uploadedAt: createdAt, isSample: false, source }
      const summary = await saveReport(env, out, source)
      return json({ id, summary }, 201)
    } catch (err) {
      console.error('parsed report save failed:', err)
      return json({ error: 'Could not save this report.' }, 500)
    }
  }

  if (p === '/api/wcl/import/meta' && method === 'POST') {
    let body = null
    try {
      body = await request.json()
    } catch {
      body = null
    }
    const code = String(body?.code || '').trim()
    if (!code) return json({ error: 'Paste a Warcraft Logs report link or code.' }, 400)
    try {
      return json(await wclImportMeta(code))
    } catch (err) {
      return sendWclError(err)
    }
  }

  if (p === '/api/wcl/import/events' && method === 'POST') {
    let body = null
    try {
      body = await request.json()
    } catch {
      body = null
    }
    try {
      const data = await wclImportEvents({
        code: String(body?.code || '').trim(),
        fightID: body?.fightID,
        dataType: String(body?.dataType || ''),
        startTime: body?.startTime,
        endTime: body?.endTime,
      })
      return json(data)
    } catch (err) {
      return sendWclError(err)
    }
  }

  if (p === '/api/wcl/login' && method === 'GET') {
    if (!wclConfigured()) return redirect('/?wcl=error&reason=not_configured#add-log')
    const state = randomId() + randomId()
    const redirectUri = `${url.origin}/api/wcl/callback`
    return redirect(wclAuthorizeUrl({ redirectUri, state }), [cookieLine('ub_wcl_state', state, 600)])
  }

  if (p === '/api/wcl/callback' && method === 'GET') {
    const fail = (reason) => redirect(`/?wcl=error&reason=${encodeURIComponent(reason)}#add-log`, [cookieLine('ub_wcl_state', '', 0)])
    if (url.searchParams.get('error')) return fail('denied')
    if (!wclConfigured()) return fail('not_configured')
    const state = url.searchParams.get('state') || ''
    const saved = parseCookies(request.headers.get('cookie')).ub_wcl_state || ''
    if (!state || !saved || state !== saved) return fail('state')
    const code = url.searchParams.get('code') || ''
    if (!code) return fail('code')
    const redirectUri = `${url.origin}/api/wcl/callback`
    try {
      const tok = await wclExchangeCode({ code, redirectUri })
      if (!tok.access_token) return fail('token')
      let user = null
      try {
        user = (await wclUserReports(tok.access_token)).user
      } catch {
        /* /api/wcl/me asks again */
      }
      const sid = randomId() + randomId() + randomId() + randomId()
      await putWclSession(env, sid, {
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token || null,
        expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000,
        user,
        createdAt: Date.now(),
      })
      return redirect('/?wcl=connected#add-log', [cookieLine('ub_wcl', sid, WCL_SESSION_MAX_AGE), cookieLine('ub_wcl_state', '', 0)])
    } catch (err) {
      console.error('wcl login failed:', err instanceof Error ? err.message : err)
      return fail('token')
    }
  }

  if (p === '/api/wcl/me' && method === 'GET') {
    const nocache = { 'Cache-Control': 'no-store' }
    const sid = parseCookies(request.headers.get('cookie')).ub_wcl
    const sess = await getWclSession(env, sid)
    if (!sess) return json({ connected: false }, 200, nocache)
    try {
      const token = await wclAccessToken(sess)
      const { user, reports } = await wclUserReports(token)
      sess.user = user
      await putWclSession(env, sid, sess)
      return json({ connected: true, name: user.name, reports }, 200, nocache)
    } catch (err) {
      if (err instanceof WclError && (err.code === 'expired' || err.code === 'auth_failed')) {
        await env.FILES.delete(`sessions/${sid}.json`)
        return json({ connected: false, expired: true }, 200, { ...nocache, 'Set-Cookie': cookieLine('ub_wcl', '', 0) })
      }
      return json(
        { connected: true, name: sess.user?.name || 'Warcraft Logs user', reports: [], error: err instanceof Error ? err.message : 'Could not read your Warcraft Logs reports.' },
        200,
        nocache,
      )
    }
  }

  if (p === '/api/wcl/logout' && method === 'POST') {
    const sid = parseCookies(request.headers.get('cookie')).ub_wcl
    if (sid && /^[a-f0-9]{16,80}$/.test(sid)) await env.FILES.delete(`sessions/${sid}.json`)
    return json({ ok: true }, 200, { 'Set-Cookie': cookieLine('ub_wcl', '', 0) })
  }

  if (p === '/api/wcl/status' && method === 'GET') {
    return json({
      configured: wclConfigured(),
      regions: WCL_REGIONS,
      rulesets: RULESETS.map((r) => ({ id: r.id, label: r.label })),
    })
  }

  if (p === '/api/wcl/search' && method === 'GET') {
    const type = url.searchParams.get('type') === 'guild' ? 'guild' : 'character'
    const name = String(url.searchParams.get('name') || '').trim().slice(0, 80)
    const region = String(url.searchParams.get('region') || 'EU').toUpperCase()
    const ruleset = String(url.searchParams.get('ruleset') || 'pvp')
    if (!name) return json({ error: type === 'guild' ? 'Type a guild name.' : 'Type a character name.' }, 400)
    const key = `${type}|${name.toLowerCase()}|${region}|${ruleset}`
    const hit = searchCache.get(key)
    if (hit && Date.now() - hit.at < SEARCH_TTL) return json(hit.data)
    try {
      const data = await searchWcl({ type, name, region, ruleset })
      if (searchCache.size > 200) searchCache.clear()
      searchCache.set(key, { at: Date.now(), data })
      return json(data)
    } catch (err) {
      return sendWclError(err)
    }
  }

  if (p === '/api/wcl/import' && method === 'POST') {
    let body = null
    try {
      body = await request.json()
    } catch {
      body = null
    }
    const code = String(body?.code || '').trim()
    if (!code) return json({ error: 'Paste a Warcraft Logs report link or code.' }, 400)
    try {
      const report = await importWclReport(code)
      const id = 'wcl-' + String(report.wclCode || '').toLowerCase()
      const createdAt = Date.now()
      const zone = report.zone || 'Unknown'
      const out = { ...report, id, title: report.title || zone, zone, uploadedAt: createdAt, isSample: false, source: 'warcraftlogs' }
      const summary = await saveReport(env, out, 'warcraftlogs')
      return json({ id, summary }, 201)
    } catch (err) {
      return sendWclError(err)
    }
  }

  return json({ error: 'Not found.' }, 404)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    // The site's secrets were saved as WCL_CLIENT_ID2 / WCL_CLIENT_SECRET2; accept both names.
    setWclConfig({ clientId: env.WCL_CLIENT_ID || env.WCL_CLIENT_ID2, clientSecret: env.WCL_CLIENT_SECRET || env.WCL_CLIENT_SECRET2 })
    try {
      if (url.pathname.startsWith('/api/v1/')) {
        return await handleV1(request, env, url)
      }
      if (url.pathname.startsWith('/api/admin/')) {
        return await handleAdmin(request, env, url)
      }
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, env, url)
      }
      if (url.pathname === '/admin') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response('Method not allowed.', { status: 405 })
        }
        // Fetch the clean URL. Static assets map /admin to admin.html; asking for
        // /admin.html directly makes the assets layer redirect to /admin (a loop).
        return await env.ASSETS.fetch(new Request(new URL('/admin', url), request))
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed.', { status: 405 })
      }
      return withAssetCache(url.pathname, await env.ASSETS.fetch(request))
    } catch (err) {
      console.error('unhandled error:', err)
      return json({ error: 'Something went wrong on our side.' }, 500)
    }
  },
}

/** Long-lived browser cache for fingerprinted assets; HTML stays revalidated so deploys show at once. */
function withAssetCache(pathname, res) {
  let cc = ''
  if (pathname.startsWith('/assets/')) cc = 'public, max-age=31536000, immutable'
  else if (/^\/models\/[^/]+\.glb$/i.test(pathname)) cc = 'public, max-age=604800, immutable'
  else if (pathname === '/models/manifest.json') cc = 'public, max-age=300'
  else if (pathname.startsWith('/c/')) cc = 'public, max-age=604800'
  else if (/\.(?:svg|png|jpe?g|webp|ico|woff2?)$/i.test(pathname)) cc = 'public, max-age=86400'
  if (!cc) return res
  const headers = new Headers(res.headers)
  headers.set('Cache-Control', cc)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
