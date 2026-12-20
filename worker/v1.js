// Chronicle-compatible API (/api/v1/*) + report storage on the R2 bucket (env.FILES).
// Stores the legacy Uncle Bone report JSON (used by /api/reports) and, when full
// event data is present, the Chronicle instance JSON + protobuf event streams.
import { parseLog } from './parse.js'
import { gunzipBytes, gzipBytes } from './cproto.js'
import { canonicalName, mapInfo, nameInfo, supportedInstances } from './maps.js'
import { getSpell } from './wowdb.js'
import { pruneOldLogs } from './admin.js'

let lastPruneAt = 0
const PRUNE_EVERY_MS = 30 * 60 * 1000

async function maybePrune(env, force = false) {
  const now = Date.now()
  if (!force && now - lastPruneAt < PRUNE_EVERY_MS) return 0
  lastPruneAt = now
  try {
    return await pruneOldLogs(env, now)
  } catch (err) {
    console.error('auto-delete failed:', err)
    return 0
  }
}

/** Fixes old stored instances: canonical instance name and a real player count. */
function normalizeInstance(obj) {
  if (!obj || typeof obj !== 'object') return obj
  const encs = Array.isArray(obj.encounters) ? obj.encounters : []
  const mapId = encs.length ? encs[0].map_id : 0
  const info = mapInfo(mapId)
  const count = obj.players && typeof obj.players === 'object' ? Object.keys(obj.players).length : 0
  return {
    ...obj,
    name: info?.name || canonicalName(obj.name, mapId),
    max_players: count || info?.maxPlayers || obj.max_players || 0,
  }
}

/** Fixes old recent entries: canonical instance name and a real player count. */
function normalizeRecentEntry(r) {
  if (!r) return r
  const info = nameInfo(r.name)
  const name = canonicalName(r.name)
  const count = Number(r.player_count) || 0
  return {
    ...r,
    name,
    max_players: count || info?.maxPlayers || r.max_players || 0,
  }
}

/* ---- Repair old logs whose encounters have no map id ---- */

// Older Warcraft Logs imports could not match the zone name (for example
// "Barrow Deeps" instead of "The Barrow Deeps"), so every encounter got map_id 0
// and the replay showed the wrong map. On first view, fill in the real map id and
// patch the unit_position stream (each event has its own mapId field, field 5).
function readVarintAt(buf, pos) {
  let value = 0n
  let shift = 0n
  let p = pos
  while (p < buf.length) {
    const b = buf[p++]
    value |= BigInt(b & 0x7f) << shift
    if (!(b & 0x80)) return [Number(value), p]
    shift += 7n
    if (shift > 63n) return [null, p]
  }
  return [null, p]
}

function varintArray(n) {
  const out = []
  let v = BigInt(Math.max(0, Math.trunc(Number(n) || 0)))
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  out.push(Number(v))
  return out
}

/** Rewrites one unit_position protobuf message so field 5 (mapId) is `mapId`. */
function patchUnitPositionMessage(msg, mapId) {
  const out = []
  let pos = 0
  let hasMap = false
  while (pos < msg.length) {
    const start = pos
    const [tag, p1] = readVarintAt(msg, pos)
    if (tag == null) break
    const field = tag >> 3
    const wire = tag & 7
    let end = p1
    if (wire === 0) {
      const [v, p2] = readVarintAt(msg, p1)
      if (v == null) break
      end = p2
    } else if (wire === 1) end = p1 + 8
    else if (wire === 2) {
      const [len, p2] = readVarintAt(msg, p1)
      if (len == null) break
      end = p2 + len
    } else if (wire === 5) end = p1 + 4
    else break
    if (end > msg.length) break
    if (field === 5 && wire === 0) {
      hasMap = true
      out.push(0x28, ...varintArray(mapId))
    } else {
      for (let i = start; i < end; i++) out.push(msg[i])
    }
    pos = end
  }
  if (!hasMap) out.push(0x28, ...varintArray(mapId))
  return Uint8Array.from(out)
}

/** Rewrites a whole unit_position stream: same framing, new mapId in every event. */
function patchUnitPositionStream(raw, mapId) {
  const te = new TextEncoder()
  const td = new TextDecoder()
  const parts = []
  let total = 0
  const push = (arr) => {
    parts.push(arr)
    total += arr.length
  }
  let pos = 0
  while (pos < raw.length) {
    const [idLen, p1] = readVarintAt(raw, pos)
    if (idLen == null || p1 + idLen > raw.length) break
    const encounterID = td.decode(raw.subarray(p1, p1 + idLen))
    let p = p1 + idLen
    const [firstTimestamp, p2] = readVarintAt(raw, p)
    const [count, p3] = readVarintAt(raw, p2)
    const [dataLen, p4] = readVarintAt(raw, p3)
    if (firstTimestamp == null || count == null || dataLen == null) break
    const chunkEnd = p4 + dataLen
    if (chunkEnd > raw.length) break
    p = p4
    const msgs = []
    for (let i = 0; i < count && p < chunkEnd; i++) {
      const [len, q] = readVarintAt(raw, p)
      if (len == null || q + len > chunkEnd) break
      msgs.push(patchUnitPositionMessage(raw.subarray(q, q + len), mapId))
      p = q + len
    }
    const idBytes = te.encode(encounterID)
    push(Uint8Array.from(varintArray(idBytes.length)))
    push(idBytes)
    push(Uint8Array.from(varintArray(firstTimestamp)))
    push(Uint8Array.from(varintArray(msgs.length)))
    let msgLen = 0
    const delimited = []
    for (const m of msgs) {
      const prefix = Uint8Array.from(varintArray(m.length))
      delimited.push(prefix, m)
      msgLen += prefix.length + m.length
    }
    push(Uint8Array.from(varintArray(msgLen)))
    for (const d of delimited) push(d)
    pos = chunkEnd
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const part of parts) {
    out.set(part, off)
    off += part.length
  }
  return out
}

async function repairInstanceMaps(env, instance) {
  try {
    if (!instance || !Array.isArray(instance.encounters) || !instance.encounters.length) return instance
    const id = String(instance.id || instance.instance_id || '')
    if (!LOG_ID_RE.test(id)) return instance
    if (instance.encounters.some((e) => Number(e.map_id) > 0)) return instance
    const info = nameInfo(instance.name)
    if (!info) return instance
    const mapId = info.mapId
    const name = info.name
    instance.name = name
    for (const e of instance.encounters) e.map_id = mapId
    if (!instance.slug) instance.slug = id
    await env.FILES.put(`chr/${id}/instance.json`, JSON.stringify(instance))
    const upObj = await env.FILES.get(`chr/${id}/unit_position.bin`)
    if (upObj) {
      const buf = new Uint8Array(await upObj.arrayBuffer())
      const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b
      const raw = isGzip ? await gunzipBytes(buf) : buf
      const patched = patchUnitPositionStream(raw, mapId)
      await env.FILES.put(`chr/${id}/unit_position.bin`, isGzip ? await gzipBytes(patched) : patched)
    }
    try {
      const stObj = await env.FILES.get(`chr/logs/${id}.json`)
      if (stObj) {
        const st = JSON.parse(await stObj.text())
        const list = st?.status?.output?.instances
        if (Array.isArray(list)) {
          let changed = false
          for (const inst of list) {
            if (!inst || inst.id !== id) continue
            if (inst.name !== name) {
              inst.name = name
              changed = true
            }
            if (!Array.isArray(inst.encounters)) inst.encounters = []
            for (const e of inst.encounters) {
              if (!Number(e.map_id)) {
                e.map_id = mapId
                changed = true
              }
            }
          }
          if (changed) await env.FILES.put(`chr/logs/${id}.json`, JSON.stringify(st))
        }
      }
    } catch {
      /* the log page still works without this update */
    }
    const recent = await readRecent(env)
    let recentChanged = false
    for (const r of recent) {
      if (r && r.id === id && r.name !== name) {
        r.name = name
        recentChanged = true
      }
    }
    if (recentChanged) await env.FILES.put('chr/recent.json', JSON.stringify(recent))
    const index = await readIndex(env)
    let indexChanged = false
    for (const s of index) {
      if (s && s.id === id && (s.title !== name || s.zone !== name)) {
        s.title = name
        s.zone = name
        indexChanged = true
      }
    }
    if (indexChanged) await env.FILES.put('index.json', JSON.stringify(index))
    console.log(`repaired map for log ${id}: ${name} (${mapId})`)
  } catch (err) {
    console.error('map repair failed:', err)
  }
  return instance
}

const MAX_UPLOAD_BYTES = 40 * 1024 * 1024
const MAX_LOG_TEXT_BYTES = 120 * 1024 * 1024
const SAMPLE_ID = 'sample-shadowfang'
const ZERO_ID = '00000000-0000-0000-0000-000000000000'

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

/* ------------------------------------------------------------- storage */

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

async function readRecent(env) {
  try {
    const obj = await env.FILES.get('chr/recent.json')
    if (!obj) return []
    const list = JSON.parse(await obj.text())
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

export function makeSummary(report, source, sizeBytes) {
  const fights = report.fights || []
  const bossFights = fights.filter((f) => f.kind === 'boss').length
  const bossKills = fights.filter((f) => f.kind === 'boss' && f.status === 'kill').length
  const playerGuids = new Set()
  for (const f of fights) for (const p of f.damage || []) if (!p.pet) playerGuids.add(p.guid)
  for (const p of report.players || []) playerGuids.add(p.guid)
  const createdAt = report.uploadedAt || Date.now()
  return {
    id: report.id,
    createdAt,
    startTime: Number.isFinite(report.startTime) ? report.startTime : createdAt,
    title: report.title || report.zone || 'Unknown',
    zone: report.zone || 'Unknown',
    fileName: report.fileName || null,
    durationMs: report.durationMs || 0,
    fightCount: fights.length,
    bossKills,
    bossFights,
    playerCount: playerGuids.size,
    sizeBytes,
    isSample: !!report.isSample,
    source: source === 'warcraftlogs' ? 'warcraftlogs' : 'upload',
  }
}

function makeRecent(instance, report, createdAt) {
  const encs = instance.encounters || []
  const bosses = encs.filter((e) => e.boss)
  const first = instance.start_time ? Date.parse(instance.start_time) : createdAt
  const last = instance.end_time ? Date.parse(instance.end_time) : first
  let combatMs = 0
  for (const e of encs) combatMs += Math.max(0, Date.parse(e.end_time) - Date.parse(e.start_time))
  return {
    id: instance.id,
    slug: instance.slug || instance.id,
    name: instance.name,
    realm_id: instance.realm_id,
    realm_name: instance.realm_name || 'WoW Forever',
    uploader_id: ZERO_ID,
    uploader_name: 'Uncle Bone',
    uploaded_at: new Date(createdAt).toISOString(),
    first_encounter_time: instance.start_time || new Date(createdAt).toISOString(),
    player_count: Object.keys(instance.players || {}).length,
    boss_count: bosses.length,
    boss_kills: bosses.filter((e) => e.kill_type === 'clean').length,
    duration_ms: Math.max(0, last - first),
    combat_duration_ms: combatMs,
    encounters: encs.map((e) => ({ name: e.name, boss: !!e.boss, kill_type: e.kill_type || 'clean' })),
    has_youtube_video: false,
    recorder_name: instance.recorder_name || '',
    difficulty_name: instance.difficulty_name || '',
    max_players: instance.max_players || 0,
    unlisted: !!instance.unlisted,
    dynamic_difficulty: 0,
    has_positions: (instance.capabilities || []).includes('unit-position'),
    format: instance.format || 'v22-cleu',
    file_name: report?.fileName || null,
  }
}

function makeLogState(instance, report, createdAt, parsedBytes) {
  const iso = new Date(createdAt).toISOString()
  const simple = { ...instance }
  delete simple.units
  delete simple.players
  delete simple.names_by_entry
  simple.encounters = (instance.encounters || []).map((e) => ({
    id: e.id,
    instance_id: e.instance_id,
    boss: e.boss,
    name: e.name,
    map_id: e.map_id,
    kill_type: e.kill_type,
    start_time: e.start_time,
    end_time: e.end_time,
    difficulty: e.difficulty || '',
  }))
  return {
    id: instance.id,
    owner: ZERO_ID,
    owner_name: '',
    created_at: iso,
    updated_at: iso,
    log_type: 'combat_log',
    format: instance.format || 'v22-cleu',
    flavor: instance.flavor || ['vanilla', 'wow-forever'],
    upload_source: 'web',
    unlisted: !!instance.unlisted,
    raw_files_pinned: false,
    files: [],
    artifacts: [],
    processing_output: {},
    parsed_bytes: parsedBytes || 0,
    status: {
      id: 1,
      attempt: 1,
      max_attempts: 1,
      state: 'completed',
      created_at: iso,
      scheduled_at: iso,
      attempted_at: iso,
      finalized_at: iso,
      errors: [],
      kind: 'log-parse',
      output: {
        complete: 'true',
        instance_failures: {},
        instances: [simple],
      },
    },
  }
}

/**
 * Saves a report: legacy JSON + summary index, and (when the parser built one)
 * the Chronicle instance JSON, event streams, log state and recent-list entry.
 */
export async function storeReport(env, out, source) {
  const chronicle = out.chronicle || null
  const legacy = { ...out }
  delete legacy.chronicle
  delete legacy.chronicleError
  const body = JSON.stringify(legacy)
  const sizeBytes = new TextEncoder().encode(body).length
  await env.FILES.put(`r/${out.id}.json`, body)
  const summary = makeSummary(legacy, source, sizeBytes)
  const list = (await readIndex(env)).filter((s) => s && s.id !== out.id)
  list.unshift(summary)
  if (list.length > 300) list.length = 300
  await env.FILES.put('index.json', JSON.stringify(list))

  if (chronicle && chronicle.instance) {
    try {
      const instance = chronicle.instance
      instance.instance_id = instance.id
      await env.FILES.put(`chr/${out.id}/instance.json`, JSON.stringify(instance))
      let parsedBytes = 0
      const types = Object.keys(chronicle.streams || {})
      await Promise.all(
        types.map(async (type) => {
          const bytes = chronicle.streams[type]
          parsedBytes += bytes.length
          await env.FILES.put(`chr/${out.id}/${type}.bin`, bytes)
        }),
      )
      const createdAt = out.uploadedAt || Date.now()
      const state = makeLogState(instance, legacy, createdAt, parsedBytes)
      await env.FILES.put(`chr/logs/${out.id}.json`, JSON.stringify(state))
      const recent = (await readRecent(env)).filter((r) => r && r.id !== out.id)
      recent.unshift(makeRecent(instance, legacy, createdAt))
      if (recent.length > 200) recent.length = 200
      await env.FILES.put('chr/recent.json', JSON.stringify(recent))
    } catch (err) {
      console.error('chronicle store failed:', err)
    }
  }
  return summary
}

/* ------------------------------------------------------------ uploads */

const MAX_PARSED_UPLOAD_BYTES = 96 * 1024 * 1024

/** Summary entry for index.json when the browser sends a parsed log (no legacy report). */
function summaryFromInstance(instance, fileName, createdAt, sizeBytes) {
  const encs = instance.encounters || []
  const bosses = encs.filter((e) => e.boss)
  const t0 = instance.start_time ? Date.parse(instance.start_time) : createdAt
  const t1 = instance.end_time ? Date.parse(instance.end_time) : t0
  return {
    id: instance.id,
    createdAt,
    startTime: Number.isFinite(t0) ? t0 : createdAt,
    title: instance.name || 'Unknown',
    zone: instance.name || 'Unknown',
    fileName: fileName || null,
    durationMs: Math.max(0, (Number.isFinite(t1) ? t1 : t0) - (Number.isFinite(t0) ? t0 : createdAt)),
    fightCount: encs.length,
    bossKills: bosses.filter((e) => e.kill_type === 'clean').length,
    bossFights: bosses.length,
    playerCount: Object.keys(instance.players || {}).length,
    sizeBytes,
    isSample: false,
    source: 'upload',
  }
}

const LOG_ID_RE = /^[a-z0-9-]{1,64}$/i
const STREAM_TYPE_RE = /^[a-z_]{1,40}$/

/** Checks the parsed instance from the browser and fills the fields the site needs. */
function prepareParsedInstance(raw, unlisted) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.encounters)) return null
  const instance = raw
  let id = String(instance.id || '')
  if (!LOG_ID_RE.test(id)) id = randomId()
  instance.id = id
  instance.instance_id = id
  instance.slug = id
  instance.log_group_id = id
  instance.unlisted = !!unlisted
  instance.upload_source = ['warcraftlogs', 'web'].includes(instance.upload_source) ? instance.upload_source : 'web'
  if (!instance.format) instance.format = 'v22-cleu'
  if (!Array.isArray(instance.flavor)) instance.flavor = ['vanilla', 'wow-forever']
  if (!instance.icon_base_url) instance.icon_base_url = 'https://icons.chronicleclassic.com/forever'
  return instance
}

/** Writes the log state, the recent list and the summary index once every stream is stored. */
async function finalizeParsedUpload(env, instance, fileName, createdAt, parsedBytes) {
  const id = instance.id
  const state = makeLogState(instance, { fileName }, createdAt, parsedBytes)
  await env.FILES.put(`chr/logs/${id}.json`, JSON.stringify(state))
  const recent = (await readRecent(env)).filter((r) => r && r.id !== id)
  recent.unshift(makeRecent(instance, { fileName }, createdAt))
  if (recent.length > 200) recent.length = 200
  await env.FILES.put('chr/recent.json', JSON.stringify(recent))
  const list = (await readIndex(env)).filter((s) => s && s.id !== id)
  list.unshift(summaryFromInstance(instance, fileName, createdAt, parsedBytes))
  if (list.length > 300) list.length = 300
  await env.FILES.put('index.json', JSON.stringify(list))
  await maybePrune(env, true)
}

/**
 * Saves a log that the browser already parsed (worker/parse.js runs in a Web Worker).
 * The server only stores the instance JSON and the gzipped event streams, so big
 * logs (up to 200 MB of text) do not hit the Worker's memory limit.
 *
 * One-shot form: multipart with `instance`, `file_name` and `stream_<type>` parts.
 */
async function handleUploadParsed(request, env, url) {
  const len = Number(request.headers.get('content-length') || 0)
  if (len > MAX_PARSED_UPLOAD_BYTES) {
    return json({ message: 'That log is too large to send. Split the log or upload only the session you need.', call_to_action: 'Split the file, then upload again.' }, 413)
  }
  let form = null
  try {
    form = await request.formData()
  } catch {
    return json({ message: 'Upload must be multipart form data.', call_to_action: 'Reload the page and try again.' }, 400)
  }
  const instPart = form.get('instance')
  if (!instPart || typeof instPart === 'string') {
    return json({ message: 'The parsed log is missing.', call_to_action: 'Reload the page and try again.' }, 400)
  }
  let raw = null
  try {
    raw = JSON.parse(await instPart.text())
  } catch {
    raw = null
  }
  const instance = prepareParsedInstance(raw, url.searchParams.get('unlisted') === 'true')
  if (!instance) {
    return json({ message: 'The parsed log data is not valid.', call_to_action: 'Reload the page and try again.' }, 400)
  }
  if (!instance.encounters.length) {
    return json({ message: 'No fights found in this file.', call_to_action: 'It has no damage or healing events. Fight something in the game and upload the new log.' }, 422)
  }
  const streams = []
  let parsedBytes = 0
  for (const [key, val] of form.entries()) {
    if (!key.startsWith('stream_') || typeof val === 'string') continue
    const type = key.slice('stream_'.length)
    if (!STREAM_TYPE_RE.test(type)) continue
    let bytes = new Uint8Array(await val.arrayBuffer())
    if (!(bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
      try {
        bytes = await gzipBytes(bytes)
      } catch {
        /* store the raw stream bytes */
      }
    }
    parsedBytes += bytes.length
    streams.push([type, bytes])
  }
  const rawName = form.get('file_name')
  const fileName = String(typeof rawName === 'string' && rawName ? rawName : 'WoWCombatLog.txt').slice(0, 200)
  const createdAt = Date.now()
  try {
    await env.FILES.put(`chr/${instance.id}/instance.json`, JSON.stringify(instance))
    for (const [type, bytes] of streams) {
      await env.FILES.put(`chr/${instance.id}/${type}.bin`, bytes)
    }
    await finalizeParsedUpload(env, instance, fileName, createdAt, parsedBytes)
    return json({ log_id: instance.id, cleanup: false })
  } catch (err) {
    console.error('parsed upload store failed:', err)
    return json({ message: 'Could not save this combat log.', call_to_action: 'Try the upload again.' }, 500)
  }
}

/** Step 1 of the split upload: stores the instance JSON and returns the log id. */
async function handleUploadParsedInit(request, env, url) {
  let body = null
  try {
    body = await request.json()
  } catch {
    body = null
  }
  const raw = body && typeof body === 'object' ? (body.instance ?? body) : null
  const fileName = String(body && typeof body.file_name === 'string' && body.file_name ? body.file_name : 'WoWCombatLog.txt').slice(0, 200)
  const instance = prepareParsedInstance(raw, url.searchParams.get('unlisted') === 'true')
  if (!instance) {
    return json({ message: 'The parsed log data is not valid.', call_to_action: 'Reload the page and try again.' }, 400)
  }
  if (!instance.encounters.length) {
    return json({ message: 'No fights found in this file.', call_to_action: 'It has no damage or healing events. Fight something in the game and upload the new log.' }, 422)
  }
  try {
    await env.FILES.put(`chr/${instance.id}/instance.json`, JSON.stringify(instance))
    await env.FILES.put(`chr/${instance.id}/upload.json`, JSON.stringify({ fileName, createdAt: Date.now() }))
    return json({ log_id: instance.id })
  } catch (err) {
    console.error('parsed upload init failed:', err)
    return json({ message: 'Could not save this combat log.', call_to_action: 'Try the upload again.' }, 500)
  }
}

/** Step 2 of the split upload: stores one gzipped event stream (raw body bytes). */
async function handleUploadParsedStream(request, env, url) {
  const id = String(url.searchParams.get('log_id') || '')
  const type = String(url.searchParams.get('type') || '')
  if (!LOG_ID_RE.test(id) || !STREAM_TYPE_RE.test(type)) {
    return json({ message: 'Bad stream upload.', call_to_action: 'Reload the page and try again.' }, 400)
  }
  const instObj = await env.FILES.get(`chr/${id}/instance.json`)
  if (!instObj) return json({ message: 'The parsed log was not found. Start the upload again.' }, 404)
  const len = Number(request.headers.get('content-length') || 0)
  if (len > MAX_PARSED_UPLOAD_BYTES) {
    return json({ message: 'Part of this log is too large to send.', call_to_action: 'Split the log or upload only the session you need.' }, 413)
  }
  let bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length > MAX_PARSED_UPLOAD_BYTES) {
    return json({ message: 'Part of this log is too large to send.', call_to_action: 'Split the log or upload only the session you need.' }, 413)
  }
  if (!(bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
    try {
      bytes = await gzipBytes(bytes)
    } catch {
      /* store the raw stream bytes */
    }
  }
  try {
    await env.FILES.put(`chr/${id}/${type}.bin`, bytes)
    return json({ ok: true, type, bytes: bytes.length })
  } catch (err) {
    console.error('parsed stream store failed:', err)
    return json({ message: 'Could not save part of this combat log.', call_to_action: 'Try the upload again.' }, 500)
  }
}

/** Step 3 of the split upload: links every stored piece to one ready log. */
async function handleUploadParsedFinish(request, env, url) {
  const id = String(url.searchParams.get('log_id') || '')
  if (!LOG_ID_RE.test(id)) return json({ message: 'Bad log id.' }, 400)
  const instObj = await env.FILES.get(`chr/${id}/instance.json`)
  if (!instObj) return json({ message: 'The parsed log was not found. Start the upload again.' }, 404)
  let instance = null
  try {
    instance = JSON.parse(await instObj.text())
  } catch {
    instance = null
  }
  if (!instance) return json({ message: 'The parsed log data is not valid.' }, 400)
  let meta = { fileName: 'WoWCombatLog.txt', createdAt: Date.now() }
  try {
    const metaObj = await env.FILES.get(`chr/${id}/upload.json`)
    if (metaObj) meta = { ...meta, ...JSON.parse(await metaObj.text()) }
  } catch {
    /* use the defaults */
  }
  if (!LOG_ID_RE.test(String(instance.id || ''))) instance.id = id
  let parsedBytes = 0
  try {
    if (typeof env.FILES.list === 'function') {
      const listed = await env.FILES.list({ prefix: `chr/${id}/` })
      for (const o of (listed && listed.objects) || []) {
        if (String(o.key || '').endsWith('.bin')) parsedBytes += Number(o.size) || 0
      }
    }
  } catch {
    /* parsed_bytes is only a statistic */
  }
  try {
    await finalizeParsedUpload(env, instance, String(meta.fileName || 'WoWCombatLog.txt').slice(0, 200), Number(meta.createdAt) || Date.now(), parsedBytes)
    await env.FILES.delete(`chr/${id}/upload.json`)
    return json({ log_id: instance.id, cleanup: false })
  } catch (err) {
    console.error('parsed upload finish failed:', err)
    return json({ message: 'Could not save this combat log.', call_to_action: 'Try the upload again.' }, 500)
  }
}

async function handleUpload(request, env, url, v1) {
  const len = Number(request.headers.get('content-length') || 0)
  if (len > MAX_UPLOAD_BYTES + 64 * 1024) {
    return json({ message: 'That log is larger than 40 MB. Split the log or upload only the session you need.', call_to_action: 'Split the file, then upload again.' }, 413)
  }
  let form = null
  try {
    form = await request.formData()
  } catch {
    return json({ message: 'Upload must be multipart form data.', call_to_action: 'Reload the page and try again.' }, 400)
  }
  let file = form.get('combat_log') || form.get('combat_log_1')
  if (!file || typeof file === 'string') {
    return json({ message: 'No combat log file was in the upload.', call_to_action: 'Pick your WoWCombatLog.txt file and try again.' }, 400)
  }
  let fileName = 'WoWCombatLog.txt'
  try {
    fileName = String(file.name || fileName).slice(0, 200)
  } catch {
    /* ignore */
  }
  let bytes
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    return json({ message: 'Could not read the uploaded file.', call_to_action: 'Try the upload again.' }, 400)
  }
  if (bytes.length > MAX_UPLOAD_BYTES + 64 * 1024) {
    return json({ message: 'That log is larger than 40 MB. Split the log or upload only the session you need.', call_to_action: 'Split the file, then upload again.' }, 413)
  }
  try {
    if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      bytes = await gunzipBytes(bytes)
    }
  } catch {
    return json({ message: 'The compressed log file is broken.', call_to_action: 'Try compressing and uploading it again.' }, 400)
  }
  if (bytes.length > MAX_LOG_TEXT_BYTES) {
    return json({ message: 'That log is too large after unpacking. Split the log.', call_to_action: 'Split the file, then upload again.' }, 413)
  }
  let text = new TextDecoder('utf-8').decode(bytes)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (!text.trim()) {
    return json({ message: 'The file is empty.', call_to_action: 'Pick a combat log with fights in it.' }, 400)
  }
  try {
    const id = randomId()
    const report = parseLog(text, { instanceId: id })
    if (!report.fights.length) {
      return json({ message: 'No fights found in this file.', call_to_action: 'It has no damage or healing events. Fight something in the game and upload the new log.' }, 422)
    }
    const createdAt = Date.now()
    const zone = report.zone || 'Unknown'
    const out = {
      ...report,
      id,
      title: report.title || zone,
      zone,
      fileName,
      uploadedAt: createdAt,
      isSample: false,
      source: 'upload',
    }
    if (out.chronicle?.instance) {
      out.chronicle.instance.unlisted = url.searchParams.get('unlisted') === 'true'
    }
    await storeReport(env, out, 'upload')
    await maybePrune(env, true)
    return json({ log_id: id, cleanup: false })
  } catch (err) {
    console.error('v1 upload failed:', err)
    return json({ message: 'Could not read this combat log.', call_to_action: 'Check that it is a WoW Forever combat log and try again.', detail: String(err?.message || err) }, 500)
  }
}

/* --------------------------------------------------------------- API */

export async function handleV1(request, env, url) {
  const p = url.pathname
  const method = request.method

  if (p === '/api/v1/raidlogs/logs/upload-parsed') {
    if (method !== 'POST') return json({ message: 'Method not allowed.' }, 405)
    return handleUploadParsed(request, env, url)
  }
  if (p === '/api/v1/raidlogs/logs/upload-parsed/init') {
    if (method !== 'POST') return json({ message: 'Method not allowed.' }, 405)
    return handleUploadParsedInit(request, env, url)
  }
  if (p === '/api/v1/raidlogs/logs/upload-parsed/stream') {
    if (method !== 'POST') return json({ message: 'Method not allowed.' }, 405)
    return handleUploadParsedStream(request, env, url)
  }
  if (p === '/api/v1/raidlogs/logs/upload-parsed/finish') {
    if (method !== 'POST') return json({ message: 'Method not allowed.' }, 405)
    return handleUploadParsedFinish(request, env, url)
  }

  if (p === '/api/v1/raidlogs/logs/upload-v2' || p === '/api/v1/raidlogs/logs/upload') {
    if (method !== 'POST') return json({ message: 'Method not allowed.' }, 405)
    return handleUpload(request, env, url, p.endsWith('upload-v2'))
  }

  if (p === '/api/v1/site-config' && method === 'GET') {
    return json({
      signups_enabled: false,
      client_uploads_disabled: false,
      billing_enabled: false,
      ads_enabled: false,
      disabled_ads: ['rail', 'recent-content'],
      tenant: null,
      branding: null,
      discoverable: false,
      root_domain_discovery: false,
      root_uploads_disabled: false,
      default_format: 'v22-cleu',
      available_formats: ['v22-cleu'],
      dataset_flavor: ['vanilla', 'wow-forever'],
      forever_landing_enabled: false,
      root_tenant_ratings_disabled: true,
    }, 200, { 'Cache-Control': 'public, max-age=3600' })
  }

  if (p === '/api/v1/flavors' && method === 'GET') return json(['vanilla', 'wow-forever'], 200, { 'Cache-Control': 'public, max-age=3600' })

  if (p === '/api/v1/whoami') return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, max-age=60' } })

  if (p === '/api/v1/authcheck') {
    let checks = {}
    try {
      const body = await request.json()
      checks = body?.checks || {}
    } catch {
      checks = {}
    }
    const results = {}
    for (const k of Object.keys(checks)) results[k] = false
    return json({ results, checks: results })
  }

  if (p === '/api/v1/panel-layout/instance-defaults') {
    return json({ default_desktop_layout: null, default_mobile_layout: null, action_bar_slots: null, action_bar_layouts: [] }, 200, { 'Cache-Control': 'public, max-age=3600' })
  }
  if (p === '/api/v1/panel-layout/defaults') {
    return json({ default_desktop_layout: null, default_mobile_layout: null, action_bar_slots: null, action_bar_layouts: [] }, 200, { 'Cache-Control': 'public, max-age=3600' })
  }
  if (p.startsWith('/api/v1/panel-layout/')) {
    if (method === 'GET') return json({ layouts: [], default_desktop_layout_id: null, default_mobile_layout_id: null, action_bar_slots: null }, 200, { 'Cache-Control': 'public, max-age=3600' })
    return json({ ok: true })
  }

  if (p === '/api/v1/raidlogs/recent' && method === 'GET') {
    await maybePrune(env)
    let list = (await readRecent(env)).map(normalizeRecentEntry).filter((r) => r && !r.unlisted)
    const names = url.searchParams.getAll('instance_name').map((s) => s.toLowerCase()).filter(Boolean)
    if (names.length) {
      const set = new Set(names)
      list = list.filter((r) => set.has(String(r.name || '').toLowerCase()) || (r.encounters || []).some((e) => set.has(String(e.name || '').toLowerCase())))
    }
    const days = Number(url.searchParams.get('days') || 0)
    if (Number.isFinite(days) && days > 0) {
      const cutoff = Date.now() - days * 86400 * 1000
      // Keep entries that have at least one encounter inside the window when dates are known.
      const filtered = list.filter((r) => {
        const t = Date.parse(r.uploaded_at || r.first_encounter_time || '')
        return !Number.isFinite(t) || t >= cutoff
      })
      if (filtered.length || list.length === 0) list = filtered
    }
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 24) || 24))
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0)
    const page = list.slice(offset, offset + limit)
    return json({ instances: page, has_more: offset + limit < list.length }, 200, { 'Cache-Control': 'public, max-age=60' })
  }

  if (p === '/api/v1/raidlogs/supported') return json(supportedInstances(), 200, { 'Cache-Control': 'public, max-age=3600' })

  if (p === '/api/v1/wowdb/cooldown-spells' && method === 'GET') {
    return json({}, 200, { 'X-Chronicle-Dataset': 'forever', 'Cache-Control': 'public, max-age=86400' })
  }

  const spellMatch = /^\/api\/v1\/wowdb\/spell\/(\d+)$/.exec(p)
  if (spellMatch && method === 'GET') {
    const spell = await getSpell(env, spellMatch[1], url.origin)
    if (!spell) return json({ error: 'Spell not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
    return json(spell, 200, { 'Cache-Control': 'public, max-age=86400' })
  }

  if (p === '/api/v1/stats' && method === 'GET') {
    const list = await readRecent(env)
    return json({
      logs_parsed: list.length,
      players_tracked: list.reduce((s, r) => s + (r.player_count || 0), 0),
      guilds: 0,
      boss_kills: list.reduce((s, r) => s + (r.boss_kills || 0), 0),
    }, 200, { 'Cache-Control': 'public, max-age=60' })
  }

  if (p === '/api/v1/notices/public' && method === 'GET') return json({ notices: [] }, 200, { 'Cache-Control': 'public, max-age=3600' })

  if (p === '/api/v1/realms' && method === 'GET') return json([], 200, { 'Cache-Control': 'public, max-age=3600' })

  if (p === '/api/v1/rankings/instances' && method === 'GET') return json([], 200, { 'Cache-Control': 'public, max-age=3600' })

  if (p.startsWith('/api/v1/rankings/') && method === 'GET') return json({}, 200, { 'Cache-Control': 'public, max-age=3600' })

  if (p === '/api/v1/raidlogs/top') return json({ instances: [], has_more: false }, 200, { 'Cache-Control': 'public, max-age=60' })

  if (p === '/api/v1/raidlogs/instances' && method === 'GET') {
    const list = await readRecent(env)
    return json({ instances: list, has_more: false }, 200, { 'Cache-Control': 'public, max-age=60' })
  }

  const instMatch = /^\/api\/v1\/raidlogs\/instances\/([^/]+)(?:\/(.*))?$/.exec(p)
  if (instMatch) {
    const id = decodeURIComponent(instMatch[1])
    const rest = instMatch[2] || ''
    if (!/^[a-z0-9-]{1,64}$/i.test(id)) return json({ error: 'Instance not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
    // Features Uncle Bone Logs does not run (cosmetics, dungeon sets, speedrun, YouTube).
    if (rest === 'cosmetics' && method === 'GET') return json({ players: {} }, 200, { 'Cache-Control': 'public, max-age=3600' })
    if (rest === 'dungeon-set' && method === 'GET') return json([], 200, { 'Cache-Control': 'public, max-age=3600' })
    if ((rest === 'youtube' || rest === 'speedrun') && method === 'GET') return new Response(null, { status: 204, headers: { 'Cache-Control': 'public, max-age=3600' } })
    if (rest === 'events' || rest.startsWith('events/')) {
      const type = decodeURIComponent(rest.slice('events/'.length))
      if (!/^[a-z_]{1,40}$/.test(type)) return json({ error: 'Stream not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
      if (type === 'unit_position') {
        const instObj = await env.FILES.get(`chr/${id}/instance.json`)
        if (instObj) {
          try {
            const inst = normalizeInstance(JSON.parse(await instObj.text()))
            await repairInstanceMaps(env, inst)
          } catch {
            /* serve the stream as it is */
          }
        }
      }
      const obj = await env.FILES.get(`chr/${id}/${type}.bin`)
      if (!obj) return json({ error: 'Stream not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
      const buf = await obj.arrayBuffer()
      const isGzip = buf.byteLength > 2 && new Uint8Array(buf)[0] === 0x1f && new Uint8Array(buf)[1] === 0x8b
      return new Response(buf, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
          'X-Content-Encoding': isGzip ? 'gzip' : 'identity',
        },
      })
    }
    if (rest === '') {
      const obj = await env.FILES.get(`chr/${id}/instance.json`)
      if (!obj) return json({ error: 'Instance not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
      let data = null
      try {
        data = normalizeInstance(JSON.parse(await obj.text()))
      } catch {
        data = null
      }
      if (!data) return json({ error: 'Instance not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
      await repairInstanceMaps(env, data)
      return json(data, 200, { 'Cache-Control': 'public, max-age=300' })
    }
    return json({ error: 'Not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
  }

  const logFileHash = /^\/api\/v1\/raidlogs\/logs\/by-file-hash\/([^/]+)$/.exec(p)
  if (logFileHash && method === 'GET') {
    return serveLogState(env, decodeURIComponent(logFileHash[1]))
  }

  const logMatch = /^\/api\/v1\/raidlogs\/logs\/([^/]+)(?:\/(.*))?$/.exec(p)
  if (logMatch && method === 'GET') {
    const id = decodeURIComponent(logMatch[1])
    const rest = logMatch[2] || ''
    if (!/^[a-z0-9-]{1,64}$/i.test(id)) return json({ error: 'Log not found' }, 404)
    if (rest === '') return serveLogState(env, id)
    const m = /^instances\/([^/]+)$/.exec(rest)
    if (m) {
      const obj = await env.FILES.get(`chr/${id}/instance.json`)
      if (!obj) return json({ error: 'Instance not found' }, 404)
      let data = null
      try {
        data = normalizeInstance(JSON.parse(await obj.text()))
      } catch {
        data = null
      }
      if (!data) return json({ error: 'Instance not found' }, 404)
      await repairInstanceMaps(env, data)
      return json(data, 200, { 'Cache-Control': 'public, max-age=300' })
    }
    if (rest === 'reparse' || rest === 'invalidate') return json({ ok: true })
    return json({ error: 'Not found' }, 404, { 'Cache-Control': 'public, max-age=3600' })
  }

  return json({ error: 'Not found', message: 'Not found.' }, 404, { 'Cache-Control': 'public, max-age=3600' })
}

async function serveLogState(env, id) {
  const obj = await env.FILES.get(`chr/logs/${id}.json`)
  if (!obj) return json({ error: 'Log not found' }, 404)
  let state = null
  try {
    state = JSON.parse(await obj.text())
  } catch {
    state = null
  }
  if (!state) return json({ error: 'Log not found' }, 404)
  const out = state.status && state.status.output
  if (out && Array.isArray(out.instances)) out.instances = out.instances.map(normalizeInstance)
  return json(state, 200, { 'Cache-Control': 'no-store' })
}

export { SAMPLE_ID, ZERO_ID }
