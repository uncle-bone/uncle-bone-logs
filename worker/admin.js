// Admin log list/delete + auto-delete for logs older than DELETE_AFTER_DAYS.
// Protected by the ADMIN_KEY secret (Sites > Secrets): send it as the X-Admin-Key header.

import { canonicalName, nameInfo } from './maps.js'

export const DELETE_AFTER_DAYS = 30

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  })
}

async function readJsonList(env, key) {
  try {
    const obj = await env.FILES.get(key)
    if (!obj) return []
    const list = JSON.parse(await obj.text())
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

async function listAll(env, prefix) {
  const out = []
  let cursor
  for (let i = 0; i < 100; i++) {
    const res = await env.FILES.list({ prefix, cursor, limit: 1000 })
    out.push(...(res.objects || []))
    if (!res.truncated || !res.cursor) break
    cursor = res.cursor
  }
  return out
}

async function removeLogObjects(env, id) {
  const keys = await listAll(env, `chr/${id}/`)
  await Promise.all(keys.map((o) => env.FILES.delete(o.key)))
  await Promise.all([
    env.FILES.delete(`chr/logs/${id}.json`),
    env.FILES.delete(`r/${id}.json`),
  ])
}

/** Deletes one log: all R2 objects, its recent entry and its summary index entry. */
export async function deleteLog(env, id) {
  await removeLogObjects(env, id)
  const recent = (await readJsonList(env, 'chr/recent.json')).filter((r) => r && r.id !== id)
  await env.FILES.put('chr/recent.json', JSON.stringify(recent))
  const index = (await readJsonList(env, 'index.json')).filter((s) => s && s.id !== id)
  await env.FILES.put('index.json', JSON.stringify(index))
}

/** Deletes logs uploaded more than DELETE_AFTER_DAYS ago. Returns how many were deleted. */
export async function pruneOldLogs(env, now = Date.now()) {
  const cutoff = now - DELETE_AFTER_DAYS * 86400 * 1000
  const recent = await readJsonList(env, 'chr/recent.json')
  const old = new Set()
  const keepRecent = []
  for (const r of recent) {
    const t = Date.parse(r?.uploaded_at || r?.first_encounter_time || '')
    if (r?.id && Number.isFinite(t) && t < cutoff) old.add(r.id)
    else keepRecent.push(r)
  }
  const index = await readJsonList(env, 'index.json')
  const keepIndex = []
  for (const s of index) {
    const t = Number(s?.createdAt || 0)
    if (s?.id && Number.isFinite(t) && t > 0 && t < cutoff) old.add(s.id)
    else keepIndex.push(s)
  }
  if (old.size === 0) return 0
  for (const id of old) {
    if (!/^[a-z0-9-]{1,64}$/i.test(id)) continue
    await removeLogObjects(env, id)
  }
  await env.FILES.put('chr/recent.json', JSON.stringify(keepRecent.filter((r) => !old.has(r?.id))))
  await env.FILES.put('index.json', JSON.stringify(keepIndex.filter((s) => !old.has(s?.id))))
  return old.size
}

/** Lists stored logs with their size in bytes. */
export async function listLogs(env) {
  const recent = await readJsonList(env, 'chr/recent.json')
  const sizes = new Map()
  const keys = await listAll(env, 'chr/')
  for (const o of keys) {
    const m = /^chr\/([^/]+)\//.exec(o.key)
    if (!m || m[1] === 'logs') continue
    sizes.set(m[1], (sizes.get(m[1]) || 0) + (Number(o.size) || 0))
  }
  return recent.map((r) => {
    const info = nameInfo(r.name)
    return {
    id: r.id,
    name: info?.name || canonicalName(r.name),
    uploaded_at: r.uploaded_at || r.first_encounter_time || '',
    player_count: r.player_count || 0,
    max_players: r.player_count || info?.maxPlayers || r.max_players || 0,
    boss_kills: r.boss_kills || 0,
    duration_ms: r.duration_ms || 0,
    size_bytes: sizes.get(r.id) || 0,
    }
  })
}

function keyMatches(given, expected) {
  if (!given || !expected) return false
  const a = new TextEncoder().encode(String(given))
  const b = new TextEncoder().encode(String(expected))
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

export async function handleAdmin(request, env, url) {
  const p = url.pathname
  const method = request.method
  const expected = env.ADMIN_KEY
  if (!expected) {
    return json({ error: 'Admin key is not set. Add a secret named ADMIN_KEY in Sites > Secrets, then try again.' }, 503)
  }
  const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || ''
  if (!keyMatches(given, expected)) return json({ error: 'Wrong admin key.' }, 401)

  if (p === '/api/admin/logs' && method === 'GET') {
    let pruned = 0
    try {
      pruned = await pruneOldLogs(env)
    } catch {
      pruned = 0
    }
    return json({ delete_after_days: DELETE_AFTER_DAYS, pruned, logs: await listLogs(env) })
  }

  if (p === '/api/admin/delete' && method === 'POST') {
    let body = null
    try {
      body = await request.json()
    } catch {
      body = null
    }
    const id = String(body?.id || url.searchParams.get('id') || '').trim()
    if (!/^[a-z0-9-]{1,64}$/i.test(id)) return json({ error: 'Bad log id.' }, 400)
    const recent = await readJsonList(env, 'chr/recent.json')
    const known = recent.some((r) => r?.id === id) || !!(await env.FILES.get(`chr/logs/${id}.json`)) || !!(await env.FILES.get(`r/${id}.json`))
    if (!known) return json({ error: 'Log not found.' }, 404)
    await deleteLog(env, id)
    return json({ ok: true, id })
  }

  return json({ error: 'Not found.' }, 404)
}
