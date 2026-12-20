// Report builder for Warcraft Logs reports. Runs in the browser so that big imports
// do not hit the Cloudflare Worker limits (50 subrequests, 128 MB memory).
// Keep in sync with buildReportFromWcl in server/wcl.js.
import { CLASS_COLORS } from '../../../../worker/parse.js'
import { mapInfo, nameInfo } from '../../../../worker/maps.js'

// Find the Forever instance for a Warcraft Logs zone name or map id.
function resolveZoneMap(zoneName, zoneId) {
  const byId = zoneId ? mapInfo(zoneId) : null
  if (byId) return { name: byId.name, mapIds: [byId.mapId] }
  if (!zoneName) return null
  const info = nameInfo(String(zoneName).trim())
  if (info) return { name: info.name, mapIds: [info.mapId] }
  return null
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

const GENERIC_ZONE = /^dungeons?$/i

// Warcraft Logs Forever zone ids -> our map ids. The report zone name normally
// matches an instance name first; this is the fallback when the name differs.
const WCL_FOREVER_ZONE_MAPS = { 3001: 249, 3002: 2981, 3003: 3052 }

// Find the real dungeon for a Warcraft Logs fight. Forever dungeon reports only say
// "Dungeons" in the zone field, so try the pull name, then the WCL zone id, then the
// WCL map ids (2959000 is map 2959 with a variant suffix).
function resolveWclZone(report, fight) {
  const names = [fight.name, GENERIC_ZONE.test(String(report.zone?.name || '')) ? null : report.zone?.name, report.title]
  for (const nm of names) {
    if (!nm) continue
    const zm = resolveZoneMap(String(nm), null)
    if (zm) return zm
  }
  const zoneMap = WCL_FOREVER_ZONE_MAPS[Number(report.zone?.id)]
  if (zoneMap) {
    const zm = resolveZoneMap(null, zoneMap)
    if (zm) return zm
  }
  for (const m of fight.maps || []) {
    const id = Number(m && m.id)
    if (!Number.isFinite(id) || id <= 0) continue
    for (const cand of [id, Math.floor(id / 1000)]) {
      if (cand > 0) {
        const zm = resolveZoneMap(null, cand)
        if (zm) return zm
      }
    }
  }
  return null
}

function buildReportFromWcl({ code, report, eventsByFight }) {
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
  if (!fights.length) throw new Error('This Warcraft Logs report has no fights to import.')

  const reportStart = Number(report.startTime) || fights[0].startTime
  const warnings = []
  if (trashOnly) warnings.push('This report has no boss encounters, so the longest trash pulls were imported.')
  else if (allFights.some((f) => Number(f.encounterID) === 0)) warnings.push('Trash pulls are skipped when a Warcraft Logs report is imported. Boss encounters and wipes are all here.')

  const reportPlayers = new Map()
  const outFights = []

  fights.forEach((fight, fi) => {
    const fightZone = resolveWclZone(report, fight)
    const zoneName = fightZone?.name || (report.zone?.name && !GENERIC_ZONE.test(report.zone.name) ? report.zone.name : null) || String(fight.name || '').trim() || report.zone?.name || 'Warcraft Logs'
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
    const spellIds = []
    const spellMap = new Map()
    const spellIdx = (nm, id) => {
      const key = nm || ''
      let i = spellMap.get(key)
      if (i === undefined) {
        i = spellList.length
        spellMap.set(key, i)
        spellList.push(key)
        spellIds.push(Number.isFinite(Number(id)) ? Number(id) : 0)
      } else if (!spellIds[i] && Number.isFinite(Number(id)) && Number(id) > 0) {
        spellIds[i] = Number(id)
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
          rEvents.push([tRel, 0, s, d, amount, spellIdx(ability?.name || 'Melee', abilityId), isCrit(ev) ? 1 : 0])
        } else if (!sFriendly && dFriendly) {
          const s = creatureIdx(srcId)
          const d = resolveUnit(dstId)
          if (d == null) continue
          rEvents.push([tRel, 0, s, d, amount, spellIdx(ability?.name || 'Melee', abilityId), isCrit(ev) ? 1 : 0])
        }
      } else if (type === 'heal') {
        if (!isFriendly(srcId) || !isFriendly(dstId) || amount <= 0) continue
        const s = resolveUnit(srcId)
        const d = resolveUnit(dstId)
        if (s == null || d == null) continue
        rEvents.push([tRel, 1, s, d, amount, spellIdx(ability?.name || 'Heal', abilityId), isCrit(ev) ? 1 : 0])
      } else if (type === 'cast') {
        if (!isFriendly(srcId) || !playerActors.has(srcId)) continue
        const spellName = ability?.name
        if (!spellName) continue
        const castUnit = resolveUnit(srcId)
        if (castUnit == null) continue
        const castTarget = dstId > 0 ? (isFriendly(dstId) ? resolveUnit(dstId) ?? -1 : creatureIdx(dstId)) : -1
        rEvents.push([tRel, 4, castUnit, castTarget, 0, spellIdx(spellName, abilityId), 0])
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
      zone: zoneName,
      zoneId: fightZone && fightZone.mapIds.length ? fightZone.mapIds[0] : null,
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
        spellIds,
        events: rEvents,
        tracks,
        hpTracks,
        primaryGuid: primaryGuid != null ? 'wcl-npc-' + primaryGuid : null,
      },
    })
  })

  let zone = report.zone?.name || report.title || 'Warcraft Logs'
  if (outFights.length && outFights[0].zone) zone = outFights[0].zone
  else if (GENERIC_ZONE.test(zone) && outFights.length) zone = outFights[0].zone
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

export { buildReportFromWcl }
