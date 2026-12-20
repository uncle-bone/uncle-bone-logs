// Uncle Bone Logs — Warcraft Logs import.
// Talks to the Warcraft Logs v2 GraphQL API with client credentials
// (WCL_CLIENT_ID / WCL_CLIENT_SECRET), finds public reports for a character or
// guild, and converts a report's events into the same format our log parser
// produces so the whole site (meters, deaths, charts, 3D replay) works on it.

import { CLASS_COLORS } from './parse.js'

const TOKEN_URL = 'https://www.warcraftlogs.com/oauth/token'
const API_URL = 'https://www.warcraftlogs.com/api/v2/client'

export class WclError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WclError'
    this.code = code
  }
}

let WCL_CONFIG = { clientId: '', clientSecret: '' }

export function setWclConfig(cfg) {
  WCL_CONFIG = { clientId: String((cfg && cfg.clientId) || ''), clientSecret: String((cfg && cfg.clientSecret) || '') }
}

export function wclConfigured() {
  return !!(WCL_CONFIG.clientId && WCL_CONFIG.clientSecret)
}

// Rulesets take the place of realms on WoW Forever. Slugs may differ slightly
// on Warcraft Logs; each ruleset lists its candidates in order of likelihood.
export const RULESETS = [
  { id: 'pvp', label: 'PvP', slugs: ['pvp'] },
  { id: 'normal', label: 'Normal', slugs: ['normal', 'pve'] },
  { id: 'roleplay', label: 'Roleplay', slugs: ['roleplay', 'rp'] },
  { id: 'rppvp', label: 'Roleplay PvP', slugs: ['roleplay-pvp', 'rppvp', 'rp-pvp', 'roleplaypvp'] },
]

const REGIONS = ['EU', 'US', 'KR', 'TW']

let tokenCache = { token: null, expiresAt: 0 }

async function getToken() {
  if (!wclConfigured()) {
    throw new WclError('not_configured', 'Warcraft Logs import is not set up yet. Add WCL_CLIENT_ID and WCL_CLIENT_SECRET to the project secrets.')
  }
  if (tokenCache.token && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.token
  const basic = btoa(`${WCL_CONFIG.clientId}:${WCL_CONFIG.clientSecret}`)
  let res
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    })
  } catch (err) {
    throw new WclError('unreachable', 'Could not reach Warcraft Logs: ' + (err && err.message ? err.message : String(err)))
  }
  if (!res.ok) {
    throw new WclError('auth_failed', `Warcraft Logs refused the API keys (HTTP ${res.status}). Check WCL_CLIENT_ID and WCL_CLIENT_SECRET.`)
  }
  const data = await res.json()
  tokenCache = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 }
  return tokenCache.token
}

async function gql(query, variables) {
  const token = await getToken()
  let res
  try {
    res = await fetch(API_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
  } catch (err) {
    throw new WclError('unreachable', 'Could not reach Warcraft Logs: ' + (err && err.message ? err.message : String(err)))
  }
  if (res.status === 401) {
    tokenCache = { token: null, expiresAt: 0 }
    throw new WclError('auth_failed', 'Warcraft Logs rejected the access token. Try again in a moment.')
  }
  if (res.status === 429) {
    throw new WclError('rate_limited', 'Warcraft Logs rate limit reached. Wait a little and try again.')
  }
  if (!res.ok) {
    throw new WclError('api_error', `Warcraft Logs answered with HTTP ${res.status}.`)
  }
  let json
  try {
    json = await res.json()
  } catch {
    throw new WclError('api_error', 'Warcraft Logs sent an unreadable answer.')
  }
  if (Array.isArray(json.errors) && json.errors.length) {
    const message = String(json.errors[0]?.message || 'Unknown Warcraft Logs error')
    if (/rate limit|points/i.test(message)) throw new WclError('rate_limited', 'Warcraft Logs rate limit reached. Wait a little and try again.')
    throw new WclError('api_error', message)
  }
  return json.data
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

const REPORT_FIELDS = `
  code
  title
  startTime
  endTime
  zone { id name }
`

const CHARACTER_QUERY = `
  query ($name: String!, $slug: String!, $region: String!) {
    characterData {
      character(name: $name, serverSlug: $slug, serverRegion: $region) {
        id
        name
        recentReports(limit: 25) {
          data { ${REPORT_FIELDS} }
        }
      }
    }
  }
`

const GUILD_QUERY = `
  query ($name: String!, $slug: String!, $region: String!) {
    guildData {
      guild(name: $name, serverSlug: $slug, serverRegion: $region) {
        id
        name
      }
    }
  }
`

// The Guild type has no reports field; guild reports come from reportData.reports(guildID).
const GUILD_REPORTS_QUERY = `
  query ($guildID: Int!) {
    reportData {
      reports(guildID: $guildID, limit: 25) {
        data { ${REPORT_FIELDS} }
      }
    }
  }
`

function nameVariants(kind, raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ')
  if (!clean) return []
  if (kind === 'guild') return [clean]
  const out = [clean]
  if (clean.includes(' ')) out.push(clean.replace(/ /g, '-'))
  return out
}

// WoW Forever reports use their own zone IDs (Onyxia 3001, Hyjal Summit 3002, Barrow Deeps 3003, ...).
// Classic, TBC anniversary and retail zones are below 3000.
const FOREVER_ZONE_MIN = 3000
const FOREVER_ZONE_MAX = 4000

function normalizeReports(list, foreverOnly = false) {
  const out = []
  const seen = new Set()
  for (const r of list || []) {
    if (!r || !r.code || seen.has(r.code)) continue
    // Skip PTR / beta / anonymous reports that cannot be read or are not real runs.
    if (r.title && /^(anonymous|hidden)$/i.test(r.title)) continue
    if (foreverOnly) {
      const zid = Number(r.zone?.id)
      if (!Number.isFinite(zid) || zid < FOREVER_ZONE_MIN || zid >= FOREVER_ZONE_MAX) continue
    }
    seen.add(r.code)
    const startTime = Number(r.startTime) || 0
    const endTime = Number(r.endTime) || 0
    out.push({
      code: r.code,
      title: r.zone?.name || r.title || 'Warcraft Logs report',
      zone: r.zone?.name || null,
      startTime,
      endTime,
      durationMs: Math.max(0, endTime - startTime),
    })
  }
  out.sort((a, b) => b.startTime - a.startTime)
  return out
}

export async function searchWcl({ type, name, region, ruleset }) {
  const kind = type === 'guild' ? 'guild' : 'character'
  const reg = REGIONS.includes(String(region || '').toUpperCase()) ? String(region).toUpperCase() : 'EU'
  const rs = RULESETS.find((r) => r.id === ruleset) || RULESETS[0]
  const names = nameVariants(kind, name)
  if (!names.length) throw new WclError('bad_request', kind === 'guild' ? 'Type a guild name.' : 'Type a character name (first and last name).')

  const query = kind === 'guild' ? GUILD_QUERY : CHARACTER_QUERY
  const combos = []
  for (const slug of rs.slugs) for (const nm of names) combos.push({ slug, nm })
  // Cap the lookups so a wrong ruleset does not burn the hourly API points.
  for (const { slug, nm } of combos.slice(0, 6)) {
    const data = await gql(query, { name: nm, slug, region: reg })
    const found = kind === 'guild' ? data?.guildData?.guild : data?.characterData?.character
    if (found) {
      let reports
      if (kind === 'guild') {
        const gd = await gql(GUILD_REPORTS_QUERY, { guildID: found.id })
        reports = normalizeReports(gd?.reportData?.reports?.data)
      } else {
        reports = normalizeReports(found.recentReports?.data)
      }
      return {
        type: kind,
        query: name.trim(),
        region: reg,
        ruleset: rs.id,
        rulesetSlug: slug,
        resolvedName: found.name || nm,
        reports,
      }
    }
  }
  throw new WclError(
    'not_found',
    kind === 'guild'
      ? `No guild named "${name.trim()}" was found on ${rs.label} (${reg}). Check the spelling and ruleset.`
      : `No character named "${name.trim()}" was found on ${rs.label} (${reg}). Use the full first and last name, and check the ruleset.`,
  )
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

const REPORT_META_QUERY = `
  query ($code: String!) {
    reportData {
      report(code: $code) {
        code
        title
        startTime
        endTime
        zone { id name }
        fights {
          id
          name
          encounterID
          kill
          startTime
          endTime
          difficulty
          bossPercentage
          maps { id }
        }
        masterData {
          actors {
            id
            name
            type
            subType
            petOwner
            server
          }
          abilities {
            gameID
            name
            type
          }
        }
      }
    }
  }
`

const EVENTS_QUERY = `
  query ($code: String!, $fightID: [Int!]!, $dataType: EventDataType!, $startTime: Float!, $endTime: Float!, $limit: Int!) {
    reportData {
      report(code: $code) {
        events(
          fightIDs: $fightID
          dataType: $dataType
          startTime: $startTime
          endTime: $endTime
          limit: $limit
          includeResources: true
          useAbilityIDs: true
          useActorIDs: true
        ) {
          data
          nextPageTimestamp
        }
      }
    }
  }
`

// Enemy deaths only come back from Warcraft Logs when we ask for hostile deaths.
const ENEMY_DEATHS_QUERY = `
  query ($code: String!, $fightID: [Int!]!, $startTime: Float!, $endTime: Float!, $limit: Int!) {
    reportData {
      report(code: $code) {
        events(
          fightIDs: $fightID
          dataType: Deaths
          hostilityType: Enemies
          startTime: $startTime
          endTime: $endTime
          limit: $limit
          includeResources: true
          useAbilityIDs: true
          useActorIDs: true
        ) {
          data
          nextPageTimestamp
        }
      }
    }
  }
`

function extractCode(input) {
  const raw = String(input || '').trim()
  if (!raw) return null
  const urlMatch = raw.match(/warcraftlogs\.com\/reports\/([A-Za-z0-9]{8,24})/i)
  if (urlMatch) return urlMatch[1]
  const bare = raw.match(/^[A-Za-z0-9]{8,24}$/)
  return bare ? raw : null
}

async function fetchFightEvents(code, fight, dataType, reportEndTime) {
  const out = []
  let startTime = fight.startTime
  const endTime = Math.max(reportEndTime, fight.endTime) + 1000
  const enemyDeaths = dataType === 'DeathsEnemies'
  for (let page = 0; page < 30; page++) {
    const data = await gql(enemyDeaths ? ENEMY_DEATHS_QUERY : EVENTS_QUERY, {
      code,
      fightID: [fight.id],
      dataType: enemyDeaths ? 'Deaths' : dataType,
      startTime,
      endTime,
      limit: 10000,
    })
    const paginator = data?.reportData?.report?.events
    if (!paginator) break
    const rows = Array.isArray(paginator.data) ? paginator.data : []
    for (const row of rows) {
      if (row && typeof row === 'object') {
        try {
          out.push(JSON.parse(row))
        } catch {
          // A row is usually a JSON string; if it is already parsed, keep it as is.
        }
      }
    }
    const next = paginator.nextPageTimestamp
    if (next == null || next <= startTime) break
    startTime = next
  }
  return out
}

const CLASS_BY_WCL = {
  warrior: 'Warrior',
  paladin: 'Paladin',
  hunter: 'Hunter',
  rogue: 'Rogue',
  priest: 'Priest',
  shaman: 'Shaman',
  mage: 'Mage',
  warlock: 'Warlock',
  druid: 'Druid',
}

const CLASS_BY_ID = {
  1: 'Warrior',
  2: 'Paladin',
  3: 'Hunter',
  4: 'Rogue',
  5: 'Priest',
  7: 'Shaman',
  8: 'Mage',
  9: 'Warlock',
  11: 'Druid',
}

function compactEvent(raw) {
  // Position and health live at the top level of the event (or under .resource on some responses).
  const res = raw.resource && typeof raw.resource === 'object' ? raw.resource : raw
  const x = Number(res.x ?? raw.x)
  const y = Number(res.y ?? raw.y)
  const hp = Number(res.hitPoints ?? raw.hitPoints)
  const mhp = Number(res.maxHitPoints ?? raw.maxHitPoints)
  const hasPos = Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0)
  const hasHp = Number.isFinite(hp) && Number.isFinite(mhp) && mhp > 0
  const actorRaw = Number(raw.resourceActor)
  const resourceSide = actorRaw === 1 ? 'source' : actorRaw === 2 ? 'target' : null
  // Warcraft Logs gives positions in hundredths of a yard on a rotated map frame.
  // World X = WCL y / 100, world Y = -WCL x / 100. That is the game's advanced
  // combat log world frame, which our maps and 3D meshes use.
  return {
    side: resourceSide,
    px: hasPos ? y / 100 : null,
    py: hasPos ? -x / 100 : null,
    hp: hasHp ? Math.max(0, Math.round(hp)) : null,
    mhp: hasHp ? Math.round(mhp) : null,
  }
}

function isCrit(ev) {
  if (ev.crit === true) return true
  const ht = Number(ev.hitType)
  return ht === 2 || ht === 4
}

export function buildReportFromWcl({ code, report, eventsByFight }) {
  const master = report.masterData || {}
  const abilities = new Map()
  for (const a of master.abilities || []) {
    if (a && a.gameID != null) abilities.set(Number(a.gameID), { name: a.name || 'Unknown', school: Number(a.type) || 0 })
  }
  const actors = new Map()
  for (const a of master.actors || []) {
    if (a && a.id != null) actors.set(Number(a.id), a)
  }
  const actorName = (id, fallback) => actors.get(Number(id))?.name || fallback || 'Unknown'

  // Resolve pet owners (chain up to a player). Friendly = player or pet of a player.
  const playerActors = new Map()
  const friendlyActors = new Map() // actorID -> owning player actorID
  for (const a of master.actors || []) {
    if (a && a.type === 'Player') {
      const cls = CLASS_BY_ID[Number(a.subType)] || (a.subType && CLASS_BY_WCL[String(a.subType).toLowerCase()]) || 'Unknown'
      playerActors.set(Number(a.id), {
        guid: 'wcl-player-' + a.id,
        name: a.name || 'Player ' + a.id,
        cls,
        color: CLASS_COLORS[cls] || CLASS_COLORS.Unknown,
        spec: null,
        ilvl: null,
      })
      friendlyActors.set(Number(a.id), Number(a.id))
    }
  }
  const ownerOf = (id, depth = 0) => {
    const a = actors.get(Number(id))
    if (!a || depth > 6) return null
    const owner = Number(a.petOwner)
    if (a.type === 'Player') return Number(a.id)
    if (Number.isFinite(owner) && owner > 0) {
      const up = ownerOf(owner, depth + 1)
      if (up != null) return up
    }
    return null
  }
  for (const a of master.actors || []) {
    if (!a || a.type === 'Player') continue
    const own = ownerOf(Number(a.id))
    if (own != null && playerActors.has(own)) friendlyActors.set(Number(a.id), own)
  }

  // Report fights: boss encounters first; if there are none, use the longest trash pulls.
  const allFights = (report.fights || []).filter((f) => f && f.endTime - f.startTime >= 1000)
  let fights = allFights.filter((f) => Number(f.encounterID) > 0)
  let trashOnly = false
  if (!fights.length) {
    trashOnly = true
    fights = [...allFights].sort((a, b) => b.endTime - b.startTime - (a.endTime - a.startTime)).slice(0, 8)
  }
  fights = fights.slice(0, 24)
  fights.sort((a, b) => a.startTime - b.startTime)
  if (!fights.length) throw new WclError('empty_report', 'This Warcraft Logs report has no fights to import.')

  const reportStart = Number(report.startTime) || fights[0].startTime
  const warnings = []
  if (trashOnly) warnings.push('This report has no boss encounters, so the longest trash pulls were imported.')
  else if (allFights.some((f) => Number(f.encounterID) === 0)) warnings.push('Trash pulls are skipped when a Warcraft Logs report is imported. Boss encounters and wipes are all here.')

  const reportPlayers = new Map()
  const outFights = []

  // A "Dungeons" report has no zone name of its own. The pull name carries the real
  // dungeon (for example "City of Dalaran"), so use it for the zone label.
  const GENERIC_ZONE = /^dungeons?$/i
  const zoneNameFor = (fight) => {
    const z = String(report.zone?.name || '').trim()
    if (z && !GENERIC_ZONE.test(z)) return z
    const fn = String(fight.name || '').trim()
    if (fn && !GENERIC_ZONE.test(fn) && !/^encounter$/i.test(fn)) return fn
    return z || 'Warcraft Logs'
  }

  fights.forEach((fight, fi) => {
    const fightStart = Number(fight.startTime)
    const fightEnd = Number(fight.endTime)
    const dur = Math.max(1, fightEnd - fightStart)
    const sec = dur / 1000

    // Merge and de-duplicate the raw events of the four WCL queries for this fight.
    const raw = eventsByFight[fight.id] || {}
    const merged = []
    const seen = new Set()
    for (const list of [raw.DamageDone, raw.DamageTaken, raw.Healing, raw.Casts, raw.Deaths, raw.DeathsEnemies]) {
      for (const ev of list || []) {
        if (!ev || typeof ev !== 'object') continue
        const key = `${ev.timestamp}|${ev.type}|${ev.sourceID}|${ev.targetID}|${ev.abilityGameID}|${ev.killingAbilityGameID}|${ev.amount}`
        if (seen.has(key)) continue
        seen.add(key)
        const ts = Number(ev.timestamp)
        if (!Number.isFinite(ts) || ts < fightStart - 1500 || ts > fightEnd + 1500) continue
        merged.push(ev)
      }
    }
    merged.sort((a, b) => Number(a.timestamp) - Number(b.timestamp))

    // Participants in this fight (players + pets credited to owners).
    const appeared = new Set()
    for (const ev of merged) {
      for (const id of [ev.sourceID, ev.targetID]) {
        const own = friendlyActors.get(Number(id))
        if (own != null) appeared.add(own)
      }
    }
    const participants = new Map()
    for (const ownId of appeared) {
      const p = playerActors.get(ownId)
      if (!p) continue
      participants.set(p.guid, { guid: p.guid, name: p.name, cls: p.cls, color: p.color, pet: false })
      reportPlayers.set(p.guid, p)
    }
    const friendlyUnit = (actorId) => {
      const ownId = friendlyActors.get(Number(actorId))
      if (ownId == null) return null
      const p = playerActors.get(ownId)
      if (!p) return null
      if (!participants.has(p.guid)) participants.set(p.guid, { guid: p.guid, name: p.name, cls: p.cls, color: p.color, pet: false })
      return participants.get(p.guid)
    }
    const isFriendly = (actorId) => friendlyActors.has(Number(actorId))

    const dmgAgg = new Map()
    const healAgg = new Map()
    const castAgg = new Map()
    const lastHitOn = new Map()
    const recaps = new Map()
    const enemyNames = new Map()
    const enemyTaken = new Map()
    const enemyDealt = new Map()
    const rawDeaths = []
    const enemyDeaths = []
    const bossKills = []
    const friendlyDeathGuids = new Set()
    const deathInfo = new Map() // actorID -> latest killing blow info from WCL death events

    for (const ev of merged) {
      const ts = Number(ev.timestamp)
      const tRel = ts - fightStart
      const srcId = Number(ev.sourceID)
      const dstId = Number(ev.targetID)
      const abilityId = Number(ev.abilityGameID)
      const ability = abilities.get(abilityId)
      const type = String(ev.type || '')

      if (type === 'death') {
        const killingId = Number(ev.killingAbilityGameID)
        const killing = abilities.get(killingId)
        deathInfo.set(dstId, { tRel, ability: killing?.name || null, killerId: Number.isFinite(srcId) && srcId > 0 ? srcId : null })
        continue
      }

      if (srcId === dstId && type !== 'heal') continue

      if (type === 'damage') {
        const amount = Math.round(Number(ev.amount) || 0)
        if (amount <= 0) continue
        if (isFriendly(srcId) && !isFriendly(dstId)) {
          const atk = friendlyUnit(srcId)
          if (!atk) continue
          const spellName = ability?.name || 'Melee'
          const crit = isCrit(ev)
          let row = dmgAgg.get(atk.guid)
          if (!row) {
            row = { total: 0, abilities: new Map() }
            dmgAgg.set(atk.guid, row)
          }
          row.total += amount
          const key = abilityId + '|' + spellName
          let ab = row.abilities.get(key)
          if (!ab) {
            ab = { id: abilityId, name: spellName, school: ability?.school || 0, total: 0, hits: 0, crits: 0, maxHit: 0 }
            row.abilities.set(key, ab)
          }
          ab.total += amount
          ab.hits++
          if (crit) ab.crits++
          if (amount > ab.maxHit) ab.maxHit = amount
          if (crit && amount > (row._critMax || 0)) row._critMax = amount
          enemyTaken.set(dstId, (enemyTaken.get(dstId) || 0) + amount)
          if (!enemyNames.has(dstId)) enemyNames.set(dstId, actorName(dstId, ev.targetName))
          lastHitOn.set(dstId, { tRel, srcId, srcName: atk.name, srcFriendly: true, ability: spellName, amount })
        } else if (!isFriendly(srcId) && isFriendly(dstId)) {
          const victim = friendlyUnit(dstId)
          if (!victim) continue
          const spellName = ability?.name || 'Melee'
          enemyDealt.set(srcId, (enemyDealt.get(srcId) || 0) + amount)
          if (!enemyNames.has(srcId)) enemyNames.set(srcId, actorName(srcId, ev.sourceName))
          lastHitOn.set(dstId, { tRel, srcId, srcName: actorName(srcId, ev.sourceName), srcFriendly: false, ability: spellName, amount })
          let arr = recaps.get(victim.guid)
          if (!arr) {
            arr = []
            recaps.set(victim.guid, arr)
          }
          arr.push({ tRel, srcName: actorName(srcId, ev.sourceName), ability: spellName, amount })
        }
      } else if (type === 'heal') {
        if (!isFriendly(srcId) || !isFriendly(dstId)) continue
        const amount = Math.round(Number(ev.amount) || 0)
        if (amount <= 0) continue
        const healer = friendlyUnit(srcId)
        const target = friendlyUnit(dstId)
        if (!healer || !target) continue
        const spellName = ability?.name || 'Heal'
        const crit = isCrit(ev)
        let row = healAgg.get(healer.guid)
        if (!row) {
          row = { total: 0, overheal: 0, abilities: new Map() }
          healAgg.set(healer.guid, row)
        }
        row.total += amount
        row.overheal += Math.round(Number(ev.overheal) || 0)
        const key = abilityId + '|' + spellName
        let ab = row.abilities.get(key)
        if (!ab) {
          ab = { id: abilityId, name: spellName, school: ability?.school || 0, total: 0, hits: 0, crits: 0, maxHit: 0, overheal: 0 }
          row.abilities.set(key, ab)
        }
        ab.total += amount
        ab.hits++
        if (crit) ab.crits++
        if (amount > ab.maxHit) ab.maxHit = amount
        ab.overheal += Math.round(Number(ev.overheal) || 0)
      } else if (type === 'cast') {
        if (!isFriendly(srcId)) continue
        const caster = friendlyUnit(srcId)
        if (!caster || caster.pet) continue
        // Count only casts from real players, not from their pets.
        if (!playerActors.has(Number(srcId))) continue
        const spellName = ability?.name
        if (!spellName) continue
        let m = castAgg.get(caster.guid)
        if (!m) {
          m = new Map()
          castAgg.set(caster.guid, m)
        }
        m.set(spellName, (m.get(spellName) || 0) + 1)
      }
    }

    const buildMeters = (agg) => {
      let totalAll = 0
      for (const r of agg.values()) totalAll += r.total
      const rows = []
      for (const [guid, r] of agg) {
        const u = participants.get(guid)
        if (!u || r.total <= 0) continue
        const abilitiesOut = [...r.abilities.values()]
          .map((a) => ({
            id: a.id,
            name: a.name,
            school: a.school,
            total: a.total,
            hits: a.hits,
            crits: a.crits,
            maxHit: a.maxHit,
            overheal: a.overheal || 0,
            pct: r.total ? (a.total / r.total) * 100 : 0,
          }))
          .sort((a, b) => b.total - a.total)
        rows.push({
          guid,
          name: u.name,
          cls: u.cls,
          color: u.color,
          pet: !!u.pet,
          total: r.total,
          overheal: r.overheal || 0,
          pct: totalAll ? (r.total / totalAll) * 100 : 0,
          perSecond: Math.round(r.total / sec),
          abilities: abilitiesOut,
        })
      }
      rows.sort((a, b) => b.total - a.total)
      return { rows, totalAll }
    }

    const dmgMeters = buildMeters(dmgAgg)
    const healMeters = buildMeters(healAgg)

    const castRows = []
    for (const [guid, m] of castAgg) {
      const u = participants.get(guid)
      if (!u) continue
      const list = [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      castRows.push({ guid, name: u.name, cls: u.cls, color: u.color, total: list.reduce((s, a) => s + a.count, 0), abilities: list })
    }
    castRows.sort((a, b) => b.total - a.total)

    // Primary enemy
    let primaryGuid = null
    let primaryScore = -1
    for (const [id, tot] of enemyTaken) {
      if (tot > primaryScore) {
        primaryScore = tot
        primaryGuid = id
      }
    }
    if (primaryGuid == null) {
      for (const [id, tot] of enemyDealt) {
        if (tot > primaryScore) {
          primaryScore = tot
          primaryGuid = id
        }
      }
    }
    const engaged = new Set([...enemyTaken.keys(), ...enemyDealt.keys()])

    // Replay unit indices: players first, creatures lazily.
    const units = []
    const unitIdx = new Map() // "p:<playerGuid>" or "c:<actorId>"
    for (const u of participants.values()) {
      unitIdx.set('p:' + u.guid, units.length)
      units.push({ guid: u.guid, name: u.name, cls: u.cls, color: u.color, kind: 'player', pet: !!u.pet, boss: false })
    }
    const creatureIdx = (actorId) => {
      const key = 'c:' + actorId
      let i = unitIdx.get(key)
      if (i === undefined) {
        i = units.length
        unitIdx.set(key, i)
        units.push({
          guid: 'wcl-npc-' + actorId,
          name: actorName(actorId, enemyNames.get(actorId)),
          cls: 'Unknown',
          color: '#E0492F',
          kind: 'creature',
          pet: false,
          boss: actorId === primaryGuid || /^boss$/i.test(String(actors.get(Number(actorId))?.subType || '')),
        })
      }
      return i
    }
    const resolveUnit = (actorId) => {
      const ownId = friendlyActors.get(Number(actorId))
      if (ownId != null) {
        const p = playerActors.get(ownId)
        const i = p ? unitIdx.get('p:' + p.guid) : undefined
        return i === undefined ? null : i
      }
      return creatureIdx(Number(actorId))
    }

    const spellList = []
    const spellMap = new Map()
    const spellIdx = (nm) => {
      const key = nm || ''
      let i = spellMap.get(key)
      if (i === undefined) {
        i = spellList.length
        spellMap.set(key, i)
        spellList.push(key)
      }
      return i
    }

    const rEvents = []
    const tracks = {}
    const hpTracks = {}
    const addTrack = (unit, tRel, px, py) => {
      if (px == null || py == null) return
      let tr = tracks[unit]
      if (!tr) {
        tr = []
        tracks[unit] = tr
      }
      const n = tr.length
      if (n >= 3 && tr[n - 2] === px && tr[n - 1] === py) return
      tr.push(Math.round(tRel), Math.round(px * 100) / 100, Math.round(py * 100) / 100)
    }
    const addHp = (unit, tRel, hp, mhp) => {
      if (hp == null || mhp == null) return
      let tr = hpTracks[unit]
      if (!tr) {
        tr = []
        hpTracks[unit] = tr
      }
      const n = tr.length
      if (n >= 3 && tr[n - 2] === hp && tr[n - 1] === mhp) return
      tr.push(Math.round(tRel), hp, mhp)
    }

    for (const ev of merged) {
      const ts = Number(ev.timestamp)
      const tRel = ts - fightStart
      const type = String(ev.type || '')
      const srcId = Number(ev.sourceID)
      const dstId = Number(ev.targetID)
      const amount = Math.round(Number(ev.amount) || 0)
      const abilityId = Number(ev.abilityGameID)
      const ability = abilities.get(abilityId)
      const info = compactEvent(ev)

      // Positions: resourceActor 1 = source, 2 = target.
      if (info.px != null) {
        const actorId = info.side === 'source' ? srcId : info.side === 'target' ? dstId : null
        if (actorId != null && actorId > 0) {
          const unit = resolveUnit(actorId)
          if (unit != null) {
            addTrack(unit, tRel, info.px, info.py)
            addHp(unit, tRel, info.hp, info.mhp)
          }
        }
      }

      if (type === 'damage') {
        if (srcId === dstId || amount <= 0) continue
        const sFriendly = isFriendly(srcId)
        const dFriendly = isFriendly(dstId)
        if (sFriendly && !dFriendly) {
          const s = resolveUnit(srcId)
          if (s == null) continue
          const d = creatureIdx(dstId)
          rEvents.push([tRel, 0, s, d, amount, spellIdx(ability?.name || 'Melee'), isCrit(ev) ? 1 : 0])
        } else if (!sFriendly && dFriendly) {
          const s = creatureIdx(srcId)
          const d = resolveUnit(dstId)
          if (d == null) continue
          rEvents.push([tRel, 0, s, d, amount, spellIdx(ability?.name || 'Melee'), isCrit(ev) ? 1 : 0])
        }
      } else if (type === 'heal') {
        if (!isFriendly(srcId) || !isFriendly(dstId) || amount <= 0) continue
        const s = resolveUnit(srcId)
        const d = resolveUnit(dstId)
        if (s == null || d == null) continue
        rEvents.push([tRel, 1, s, d, amount, spellIdx(ability?.name || 'Heal'), isCrit(ev) ? 1 : 0])
      } else if (type === 'death') {
        if (isFriendly(dstId)) {
          const unit = friendlyUnit(dstId)
          if (!unit) continue
          const di = deathInfo.get(dstId) || {}
          const deadIdx = unitIdx.get('p:' + unit.guid)
          if (deadIdx == null) continue
          friendlyDeathGuids.add(unit.guid)
          let killerIdx = -1
          let killerName = null
          let abilityName = di.ability || null
          const lh = lastHitOn.get(dstId)
          if (di.killerId != null && !Number.isNaN(di.killerId)) {
            killerIdx = di.killerId > 0 ? resolveUnit(di.killerId) ?? -1 : -1
            killerName = di.killerId > 0 ? actorName(di.killerId) : null
          } else if (lh && Math.abs(tRel - lh.tRel) <= 20000) {
            killerIdx = resolveUnit(lh.srcId) ?? -1
            killerName = lh.srcName
            abilityName = lh.ability
          }
          const rec = (recaps.get(unit.guid) || []).filter((r) => r.tRel >= tRel - 8000 && r.tRel <= tRel)
          const grouped = new Map()
          for (const r of rec) {
            const k = r.ability + '|' + r.srcName
            let g = grouped.get(k)
            if (!g) {
              g = { ability: r.ability, source: r.srcName, total: 0, hits: 0 }
              grouped.set(k, g)
            }
            g.total += r.amount
            g.hits++
          }
          const recapTotal = [...grouped.values()].reduce((s, g) => s + g.total, 0)
          const recap = [...grouped.values()]
            .sort((a, b) => b.total - a.total)
            .slice(0, 5)
            .map((g) => ({ ...g, pct: recapTotal ? (g.total / recapTotal) * 100 : 0 }))
          const lhAmount = lh && Math.abs(tRel - lh.tRel) <= 20000 ? lh.amount : 0
          rawDeaths.push({
            t: Math.max(0, tRel),
            guid: unit.guid,
            name: unit.name,
            cls: unit.cls,
            color: unit.color,
            killerGuid: null,
            killer: killerName,
            killerFriendly: false,
            ability: abilityName,
            amount: killerName ? lhAmount : 0,
            recapTotal,
            recap,
          })
          rEvents.push([tRel, 2, killerIdx, deadIdx, 0, spellIdx(abilityName || ''), 1])
        } else {
          const di = deathInfo.get(dstId) || {}
          if (!enemyNames.has(dstId)) enemyNames.set(dstId, actorName(dstId, ev.targetName))
          const lh = lastHitOn.get(dstId)
          let killerId = di.killerId != null && di.killerId > 0 ? di.killerId : null
          let killerFriendly = killerId != null ? isFriendly(killerId) : false
          let abilityName = di.ability || null
          if (killerId == null && lh && Math.abs(tRel - lh.tRel) <= 20000) {
            killerId = lh.srcId
            killerFriendly = lh.srcFriendly
            abilityName = lh.ability
          }
          const deadActor = actors.get(Number(dstId))
          if (deadActor && /^boss$/i.test(String(deadActor.subType || ''))) {
            const bossName = actorName(dstId, ev.targetName)
            if (!bossKills.some((b) => b.name === bossName)) bossKills.push({ name: bossName, t: Math.max(0, tRel) })
          }
          const deadIdx = creatureIdx(dstId)
          const killerIdx = killerId != null ? resolveUnit(killerId) ?? -1 : -1
          enemyDeaths.push({
            guid: 'wcl-npc-' + dstId,
            name: actorName(dstId, ev.targetName),
            killerGuid: killerId,
            killerName: killerId != null ? actorName(killerId) : null,
            killerFriendly,
            ability: abilityName,
            tRel,
            deadIdx,
            killerIdx,
            spellIdx: spellIdx(abilityName || ''),
          })
        }
      }
    }

    // Enemy death replay events get their unit indices from the creatures registered above.
    for (const d of enemyDeaths) {
      rEvents.push([d.tRel, 2, d.killerIdx, d.deadIdx, 0, d.spellIdx, 0])
    }
    rEvents.sort((a, b) => a[0] - b[0])

    const deathRows = rawDeaths.map((d) => ({ ...d, recapPct: d.recapTotal ? 100 : 0 })).sort((a, b) => a.t - b.t)

    const isBoss = Number(fight.encounterID) > 0
    const primaryDied = [...enemyDeaths].some((d) => d.guid === 'wcl-npc-' + primaryGuid)
    let status
    if (isBoss) status = fight.kill === true ? 'kill' : fight.kill === false ? 'wipe' : primaryDied ? 'kill' : 'partial'
    else if (primaryDied) status = 'clear'
    else status = friendlyDeathGuids.size > 0 && friendlyDeathGuids.size >= participants.size ? 'wipe' : 'partial'

    outFights.push({
      id: 'f' + (fi + 1),
      index: fi + 1,
      name: fight.name || 'Encounter',
      subtitle: engaged.size > 1 && !isBoss ? `${engaged.size} enemies` : null,
      kind: isBoss ? 'boss' : 'trash',
      encounterId: Number(fight.encounterID) || null,
      startTime: reportStart + fightStart,
      durationMs: dur,
      zone: zoneNameFor(fight),
      status,
      bossKills: bossKills.sort((a, b) => a.t - b.t),
      totals: {
        damage: dmgMeters.totalAll,
        healing: healMeters.totalAll,
        dps: Math.round(dmgMeters.totalAll / sec),
        hps: Math.round(healMeters.totalAll / sec),
        deaths: deathRows.length,
        enemyDeaths: enemyDeaths.length,
        players: [...participants.values()].filter((u) => !u.pet).length,
      },
      damage: dmgMeters.rows,
      healing: healMeters.rows,
      deaths: deathRows,
      casts: castRows,
      replay: {
        durationMs: dur,
        units,
        spells: spellList,
        events: rEvents,
        tracks,
        hpTracks,
        primaryGuid: primaryGuid != null ? 'wcl-npc-' + primaryGuid : null,
      },
    })
  })

  let zone = report.zone?.name || report.title || 'Warcraft Logs'
  if (GENERIC_ZONE.test(zone) && outFights.length) zone = outFights[0].zone
  const players = [...reportPlayers.values()]
  const startTime = outFights.length ? outFights[0].startTime : reportStart
  const last = outFights[outFights.length - 1]
  const endTime = last ? last.startTime + last.durationMs : reportStart
  const hasTracks = outFights.some((f) => Object.keys(f.replay.tracks).length > 0)
  if (!hasTracks) warnings.push('Warcraft Logs returned no position data for these pulls, so the 3D replay has no map to draw.')

  return {
    title: zone,
    zone,
    build: 'Warcraft Logs',
    advanced: hasTracks,
    source: 'warcraftlogs',
    wclCode: code,
    startTime,
    endTime,
    durationMs: Math.max(0, endTime - startTime),
    players,
    fights: outFights,
    warnings,
  }
}

export async function importWclReport(codeInput) {
  const code = extractCode(codeInput)
  if (!code) throw new WclError('bad_request', 'That does not look like a Warcraft Logs report code or link.')
  const meta = await gql(REPORT_META_QUERY, { code })
  const report = meta?.reportData?.report
  if (!report) throw new WclError('not_found', 'No public Warcraft Logs report was found with that code.')

  const allFights = (report.fights || []).filter((f) => f && f.endTime - f.startTime >= 1000)
  let selected = allFights.filter((f) => Number(f.encounterID) > 0)
  if (!selected.length) selected = [...allFights].sort((a, b) => b.endTime - b.startTime - (a.endTime - a.startTime)).slice(0, 8)
  selected = selected.slice(0, 24).sort((a, b) => a.startTime - b.startTime)
  if (!selected.length) throw new WclError('empty_report', 'This Warcraft Logs report has no fights to import.')

  const reportEnd = Number(report.endTime) || 0
  const eventsByFight = {}
  for (const fight of selected) {
    eventsByFight[fight.id] = {}
    for (const dataType of ['DamageDone', 'DamageTaken', 'Healing', 'Casts', 'Deaths', 'DeathsEnemies']) {
      eventsByFight[fight.id][dataType] = await fetchFightEvents(code, fight, dataType, reportEnd)
    }
  }
  return buildReportFromWcl({ code, report, eventsByFight })
}

/* ------------------------------------------------------------------ */
/* Import in small steps (runs in the browser to avoid Worker limits) */
/* ------------------------------------------------------------------ */

const IMPORT_DATA_TYPES = ['DamageDone', 'DamageTaken', 'Healing', 'Casts', 'Deaths', 'DeathsEnemies']
// Cloudflare Workers allow 50 subrequests per request. 8 pages keeps every call safe.
const IMPORT_MAX_PAGES = 8

/** Report details and the fight list, with only the master data fields the report builder needs. */
export async function wclImportMeta(codeInput) {
  const code = extractCode(codeInput)
  if (!code) throw new WclError('bad_request', 'That does not look like a Warcraft Logs report code or link.')
  const meta = await gql(REPORT_META_QUERY, { code })
  const report = meta?.reportData?.report
  if (!report) throw new WclError('not_found', 'No public Warcraft Logs report was found with that code.')
  const master = report.masterData || {}
  return {
    report: {
      code,
      title: report.title || null,
      startTime: Number(report.startTime) || 0,
      endTime: Number(report.endTime) || 0,
      zone: report.zone ? { id: Number(report.zone.id) || 0, name: report.zone.name || '' } : null,
      fights: (report.fights || []).map((f) => ({
        id: f.id,
        name: f.name || 'Encounter',
        encounterID: Number(f.encounterID) || 0,
        kill: f.kill === true ? true : f.kill === false ? false : null,
        startTime: Number(f.startTime) || 0,
        endTime: Number(f.endTime) || 0,
        maps: (f.maps || []).map((m) => ({ id: Number(m.id) || 0 })),
      })),
      masterData: {
        abilities: (master.abilities || []).filter((a) => a && a.gameID != null).map((a) => ({ gameID: Number(a.gameID), name: a.name || 'Unknown', type: a.type })),
        actors: (master.actors || []).filter((a) => a && a.id != null).map((a) => ({ id: Number(a.id), name: a.name || 'Unknown', type: a.type, subType: a.subType, petOwner: a.petOwner })),
      },
    },
  }
}

/** Keeps only the event fields the report builder reads, so pages stay small. */
function slimEvent(raw) {
  const e = {}
  if (raw.type != null) e.type = raw.type
  const ts = Number(raw.timestamp)
  if (Number.isFinite(ts)) e.timestamp = ts
  if (raw.sourceID != null) e.sourceID = Number(raw.sourceID)
  if (raw.targetID != null) e.targetID = Number(raw.targetID)
  if (raw.abilityGameID != null) e.abilityGameID = Number(raw.abilityGameID)
  if (raw.amount != null) e.amount = Number(raw.amount)
  if (raw.overheal != null) e.overheal = Number(raw.overheal)
  if (raw.crit === true) e.crit = true
  if (raw.hitType != null) e.hitType = Number(raw.hitType)
  if (raw.killingAbilityGameID != null) e.killingAbilityGameID = Number(raw.killingAbilityGameID)
  if (raw.resourceActor != null) e.resourceActor = Number(raw.resourceActor)
  const res = raw.resource && typeof raw.resource === 'object' ? raw.resource : raw
  const x = res.x ?? raw.x
  const y = res.y ?? raw.y
  const hp = res.hitPoints ?? raw.hitPoints
  const mhp = res.maxHitPoints ?? raw.maxHitPoints
  if (x != null) e.x = Number(x)
  if (y != null) e.y = Number(y)
  if (hp != null) e.hitPoints = Number(hp)
  if (mhp != null) e.maxHitPoints = Number(mhp)
  return e
}

/** One batch of events for a single pull and data type. Call again with next until it is null. */
export async function wclImportEvents({ code, fightID, dataType, startTime, endTime }) {
  const clean = extractCode(code)
  if (!clean) throw new WclError('bad_request', 'That does not look like a Warcraft Logs report code or link.')
  if (!IMPORT_DATA_TYPES.includes(dataType)) throw new WclError('bad_request', 'Unknown event type.')
  const fightId = Number(fightID)
  if (!Number.isFinite(fightId)) throw new WclError('bad_request', 'Missing pull id.')
  let start = Number(startTime)
  if (!Number.isFinite(start)) throw new WclError('bad_request', 'Missing start time.')
  const end = Number(endTime)
  const events = []
  let next = null
  const enemyDeaths = dataType === 'DeathsEnemies'
  for (let page = 0; page < IMPORT_MAX_PAGES; page++) {
    const data = await gql(enemyDeaths ? ENEMY_DEATHS_QUERY : EVENTS_QUERY, {
      code: clean,
      fightID: [fightId],
      dataType: enemyDeaths ? 'Deaths' : dataType,
      startTime: start,
      endTime: Number.isFinite(end) ? end : start + 3600000,
      limit: 10000,
    })
    const paginator = data?.reportData?.report?.events
    if (!paginator) break
    const rows = Array.isArray(paginator.data) ? paginator.data : []
    for (const row of rows) {
      let ev = row
      if (typeof row === 'string') {
        try {
          ev = JSON.parse(row)
        } catch {
          ev = null
        }
      }
      if (ev && typeof ev === 'object') events.push(slimEvent(ev))
    }
    const n = paginator.nextPageTimestamp
    if (n == null || Number(n) <= start) {
      next = null
      break
    }
    next = Number(n)
    start = next
  }
  return { events, next }
}

/* ------------------------------------------------------------------ */
/* User login (OAuth authorization code flow)                         */
/* ------------------------------------------------------------------ */

const AUTHORIZE_URL = 'https://www.warcraftlogs.com/oauth/authorize'
const USER_API_URL = 'https://www.warcraftlogs.com/api/v2/user'

/** Where to send the browser to start "Log in with Warcraft Logs". */
export function wclAuthorizeUrl({ redirectUri, state }) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: WCL_CONFIG.clientId,
    redirect_uri: redirectUri,
    state,
  })
  return `${AUTHORIZE_URL}?${q.toString()}`
}

async function tokenRequest(params) {
  if (!wclConfigured()) {
    throw new WclError('not_configured', 'Warcraft Logs import is not set up yet. Add WCL_CLIENT_ID and WCL_CLIENT_SECRET to the project secrets.')
  }
  const basic = btoa(`${WCL_CONFIG.clientId}:${WCL_CONFIG.clientSecret}`)
  let res
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    })
  } catch (err) {
    throw new WclError('unreachable', 'Could not reach Warcraft Logs: ' + (err && err.message ? err.message : String(err)))
  }
  if (!res.ok) throw new WclError('auth_failed', `Warcraft Logs refused the sign-in (HTTP ${res.status}).`)
  return await res.json()
}

/** Turns the code from the callback into a user access token. */
export async function wclExchangeCode({ code, redirectUri }) {
  return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri })
}

export async function wclRefreshToken(refreshToken) {
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })
}

async function userGql(accessToken, query, variables) {
  let res
  try {
    res = await fetch(USER_API_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
  } catch (err) {
    throw new WclError('unreachable', 'Could not reach Warcraft Logs: ' + (err && err.message ? err.message : String(err)))
  }
  if (res.status === 401) throw new WclError('expired', 'Warcraft Logs sign-in expired. Log in again.')
  if (res.status === 429) throw new WclError('rate_limited', 'Warcraft Logs rate limit reached. Wait a little and try again.')
  if (!res.ok) throw new WclError('api_error', `Warcraft Logs answered with HTTP ${res.status}.`)
  let json
  try {
    json = await res.json()
  } catch {
    throw new WclError('api_error', 'Warcraft Logs sent an unreadable answer.')
  }
  if (Array.isArray(json.errors) && json.errors.length) {
    throw new WclError('api_error', String(json.errors[0]?.message || 'Unknown Warcraft Logs error'))
  }
  return json.data
}

/** The signed-in user and their own reports (private and public). */
export async function wclUserReports(accessToken) {
  const info = await userGql(accessToken, 'query { userData { currentUser { id name } } }')
  const user = info?.userData?.currentUser
  if (!user) throw new WclError('auth_failed', 'Warcraft Logs did not return a user for this sign-in.')
  let reports = []
  try {
    const data = await userGql(
      accessToken,
      'query ($userID: Int!) { reportData { reports(userID: $userID, limit: 100) { data { code title startTime endTime zone { id name } } } } }',
      { userID: user.id },
    )
    // List every report on the user's account. WoW Forever zones do not always carry a
    // zone id, so a strict zone filter hides the user's own Forever runs.
    reports = normalizeReports(data?.reportData?.reports?.data, false)
  } catch (err) {
    if (err instanceof WclError && err.code === 'expired') throw err
    reports = []
  }
  return { user: { id: user.id, name: user.name || 'Warcraft Logs user' }, reports }
}

export default { setWclConfig, wclConfigured, searchWcl, importWclReport, buildReportFromWcl, wclAuthorizeUrl, wclExchangeCode, wclRefreshToken, wclUserReports, WclError, RULESETS }
