// Converts a parsed Uncle Bone report (+ raw fight events) into Chronicle's
// instance JSON and protobuf event streams, so the Chronicle frontend
// (panels, timeline, 3D replay map) works on our data.
import { buildStreamBytes, encoders, HIT, primarySchool, schoolsFromMask } from './cproto.js'
import { canonicalName, mapInfo } from './maps.js'

export const ICON_BASE_URL = 'https://icons.chronicleclassic.com/forever'

const ZERO_GUID = '0x0000000000000000'

/* ---------------------------------------------------------------- GUIDs */

function fnv24(raw) {
  let h = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h & 0xffffff
}

function hex16(big) {
  return '0x' + big.toString(16).toUpperCase().padStart(16, '0')
}

export function createGuidNormalizer() {
  const rawToValue = new Map()
  const valueToRaw = new Map()

  function normalize(raw) {
    let s = String(raw == null ? '' : raw).trim()
    if (!s || s === 'nil' || s === '0' || s === '0000000000000000' || s === ZERO_GUID) return ZERO_GUID
    if (s.startsWith('0x') || s.startsWith('0X')) {
      const hex = s.slice(2).toUpperCase().replace(/[^0-9A-F]/g, '').padStart(16, '0').slice(-16)
      return '0x' + hex
    }
    const cached = rawToValue.get(s)
    if (cached !== undefined) return hex16(cached)

    const parts = s.split('-')
    if (parts[0] === 'Player' && parts.length === 3) {
      const server = parseInt(parts[1], 10) & 0xffff
      const id = parseInt(parts[2], 16) & 0xffffffff
      const value = (BigInt(server) << 32n) | BigInt(id)
      rawToValue.set(s, value)
      valueToRaw.set(value.toString(), s)
      return hex16(value)
    }
    if (parts.length >= 7) {
      let high = 0xf130n
      if (parts[0] === 'Pet') high = 0xf140n
      else if (parts[0] === 'Vehicle') high = 0xf150n
      else if (parts[0] === 'GameObject' || parts[0] === 'Corpse') high = 0xf110n
      const entry = parseInt(parts[parts.length - 2], 10) & 0xffffff
      const prefix = (high << 48n) | (BigInt(entry) << 24n)
      const start = fnv24(s)
      for (let off = 0; off < 0x1000000; off++) {
        const candidate = prefix | BigInt((start + off) & 0xffffff)
        const key = candidate.toString()
        if (valueToRaw.has(key)) continue
        rawToValue.set(s, candidate)
        valueToRaw.set(key, s)
        return hex16(candidate)
      }
    }
    // Unknown GUID format: keep it stable and creature-like so it is never read as a player.
    const value = (0xf130n << 48n) | BigInt(fnv24(s))
    rawToValue.set(s, value)
    valueToRaw.set(value.toString(), s)
    return hex16(value)
  }

  return normalize
}

/** NPC entry from a modern world GUID such as Creature-0-7102-33-86563-3527-00007B8569. */
export function entryFromRawGuid(raw) {
  const parts = String(raw || '').split('-')
  if (parts.length >= 7 && parts[0] !== 'Player') {
    const n = parseInt(parts[parts.length - 2], 10)
    return Number.isFinite(n) ? n : 0
  }
  if (String(raw || '').startsWith('0x') && raw.length === 18) {
    try {
      const hex = raw.slice(2)
      const high = parseInt(hex.slice(0, 4), 16)
      if ((high & 0xf0) === 0x30 || (high & 0xf0) === 0x40) {
        return parseInt(hex.slice(4, 10), 16)
      }
    } catch {
      /* ignore */
    }
  }
  return 0
}

const HERO_CLASS = {
  Warrior: 'WARRIOR',
  Paladin: 'PALADIN',
  Hunter: 'HUNTER',
  Rogue: 'ROGUE',
  Priest: 'PRIEST',
  Shaman: 'SHAMAN',
  Mage: 'MAGE',
  Warlock: 'WARLOCK',
  Druid: 'DRUID',
  DeathKnight: 'DEATHKNIGHT',
  Unknown: 'UNKNOWN',
}

const POWER_TYPES = ['mana', 'rage', 'focus', 'energy', 'happiness']

/* ------------------------------------------------------------- events */

const AURA_STATES = {
  apply: { application: 1, state: 1, transition: 1 },
  refresh: { application: 1, state: 3, transition: 2 },
  remove: { application: 2, state: 2, transition: 4 },
}

const KILL_TYPE = {
  kill: 'clean',
  clear: 'clean',
  wipe: 'wipe',
  partial: 'partial',
}

function iso(ms) {
  return new Date(ms).toISOString()
}

// UnitClassification.unitType from a normalized GUID: 1 player, 2 creature,
// 3 object, 4 vehicle.
function unitTypeOf(g) {
  const hi = g.slice(2, 6).toUpperCase()
  if (hi.slice(0, 2) === '00') return 1
  if (hi === 'F110') return 3
  if (hi === 'F150') return 4
  return 2
}

/**
 * Builds the Chronicle instance JSON and uncompressed stream bytes.
 * `chrons` is the per-fight raw data captured by parseLog.
 */
export function buildChronicle(report, chrons, id) {
  const norm = createGuidNormalizer()
  const players = {}
  for (const p of report.players || []) {
    if (!p || !p.guid) continue
    players[norm(p.guid)] = {
      name: p.name || 'Player',
      class: HERO_CLASS[p.cls] || 'UNKNOWN',
      race: 'Unknown',
      level: 60,
    }
  }

  const units = {}
  const capabilities = new Set()
  const encounters = []
  const streamBuckets = new Map() // type -> [{ encounterID, firstTimestamp, msgs }]

  const addUnit = (rawGuid, name, ownerRaw) => {
    if (!rawGuid) return
    const g = norm(rawGuid)
    if (g === ZERO_GUID || players[g]) return
    const existing = units[g]
    const entry = entryFromRawGuid(rawGuid)
    if (!existing) {
      units[g] = { name: name || 'Enemy', entry: entry || 0 }
    } else {
      if (!existing.name || existing.name === 'Enemy') existing.name = name || existing.name
      if (!existing.entry && entry) existing.entry = entry
    }
    if (ownerRaw && units[g].owner === undefined) {
      const og = norm(ownerRaw)
      if (og !== ZERO_GUID && og !== g) units[g].owner = og
    }
  }

  let encounterMapId = 0
  for (const ch of chrons) {
    for (const u of ch.units || []) addUnit(u.guid, u.name, ch.ownerOf ? ch.ownerOf.get(u.guid) : null)
    for (const p of ch.players || []) addUnit(p.guid, p.name, null)

    // Player-owned pets and totems: add them as units with an owner so the
    // frontend can fold their damage into the owner's row.
    const friendlyPets = []
    if (ch.ownerOf instanceof Map) {
      for (const [rawPet, rawOwner] of ch.ownerOf) {
        const pg = norm(rawPet)
        const og = norm(rawOwner)
        if (pg === ZERO_GUID || og === ZERO_GUID || pg === og || !players[og]) continue
        const pname = (ch.unitNames instanceof Map && ch.unitNames.get(rawPet)) || 'Pet'
        friendlyPets.push({ guid: pg, owner: og })
        addUnit(rawPet, pname, rawOwner)
      }
    }

    const encounterId = ch.id
    const start = ch.start
    encounterMapId = ch.mapId || 0
    const events = []

    const push = (t, type, ev) => {
      ev.t = t
      events.push(ev)
    }

    // Unit classifications at the start of the fight. The frontend reads pet
    // and totem owners from this stream (UnitState), so pet damage is counted
    // for its owner in the Damage Done meter and other panels.
    const classified = new Set()
    const classify = (target, unitType, affiliation, owner) => {
      if (!target || target === ZERO_GUID || classified.has(target)) return
      classified.add(target)
      const ev = { type: 'unit_classification', target, unitType, affiliation }
      if (owner) ev.owner = owner
      push(start, 'unit_classification', ev)
    }
    for (const p of ch.players || []) {
      const g = norm(p.guid)
      if (players[g]) classify(g, 1, 1)
    }
    for (const pet of friendlyPets) classify(pet.guid, unitTypeOf(pet.guid), 1, pet.owner)
    for (const u of ch.units || []) {
      if (u.kind !== 'creature') continue
      const g = norm(u.guid)
      if (!players[g]) classify(g, unitTypeOf(g), 2)
    }

    const addSnapshot = (e) => {
      if (!e || e.px == null || e.py == null || !e.ig) return
      const unit = norm(e.ig)
      if (unit === ZERO_GUID) return
      // The log's advanced block holds the UI map ID (for example 1416 for
      // Dalaran), not the instance map ID (2959). Positions keep the log's
      // UI map ID, as Chronicle does. The encounter's map_id comes from the
      // zone change line.
      const mapId = Number(e.mapId) > 0 ? Number(e.mapId) : encounterMapId
      if (e.facing != null && Number.isFinite(e.facing)) {
        push(e.t, 'unit_position', { type: 'unit_position', unit, x: e.px, y: e.py, mapId, facing: e.facing })
      } else {
        push(e.t, 'unit_position', { type: 'unit_position', unit, x: e.px, y: e.py, mapId })
      }
      if (e.hp != null && e.mhp != null && e.mhp > 0) {
        capabilities.add('unit-position')
        capabilities.add('unit-resources')
        const res = {
          type: 'unit_resources',
          unit,
          currentHealth: Math.max(0, e.hp),
          maximumHealth: e.mhp,
          absorb: e.absorb || 0,
          powerType: POWER_TYPES[e.ptype] || '',
          currentPower: e.cp || 0,
          maximumPower: e.mp || 0,
          attackPower: e.ap || 0,
          spellPower: e.sp || 0,
          armor: e.armor || 0,
          unitLevel: e.lvl != null && e.lvl > 0 ? e.lvl : null,
        }
        push(e.t, 'unit_resources', res)
      }
    }

    const spellData = (id, name) => (id ? { id, name: name || 'Unknown' } : null)

    // Timed events: damage, heal, cast success, deaths.
    for (const e of ch.fe || []) {
      addSnapshot(e)
      if (e.kind === 'dmg') {
        if (!e.dst) continue
        const caster = e.src ? norm(e.src) : ZERO_GUID
        let hitType = HIT.Hit
        if (e.crit) hitType |= HIT.Crit
        if (e.periodic) hitType |= HIT.Periodic
        if (!e.spellId) hitType |= HIT.MainHand
        push(e.t, 'damage', {
          type: 'damage',
          caster,
          target: norm(e.dst),
          sourceName: e.spellName || 'Melee',
          hitType,
          amount: e.amount || 0,
          school: primarySchool(e.school),
          schools: schoolsFromMask(e.school),
          spellData: spellData(e.spellId, e.spellName),
          overkill: 0,
        })
      } else if (e.kind === 'heal') {
        if (!e.src || !e.dst || e.amount <= 0) continue
        let hitType = HIT.Hit
        if (e.crit) hitType |= HIT.Crit
        if (e.periodic) hitType |= HIT.Periodic
        capabilities.add('overheal')
        push(e.t, 'heal', {
          type: 'heal',
          caster: norm(e.src),
          target: norm(e.dst),
          sourceName: e.spellName || 'Heal',
          amount: e.amount || 0,
          overheal: e.overheal || 0,
          absorbed: 0,
          hitType,
          school: primarySchool(e.school),
          schools: schoolsFromMask(e.school),
          spellData: spellData(e.spellId, e.spellName),
        })
      } else if (e.kind === 'cast') {
        if (!e.src || !e.spellName) continue
        const caster = norm(e.src)
        const target = e.dst ? norm(e.dst) : ZERO_GUID
        const spell = { id: e.spellId || 0, name: e.spellName }
        push(e.t, 'cast', { type: 'cast', caster, action: 1, target, spell })
        push(e.t, 'spell_go', {
          type: 'spell_go',
          caster,
          target,
          spellData: spellData(e.spellId, e.spellName) || { id: 0, name: e.spellName },
          numHits: 1,
          numMisses: 0,
        })
      }
    }

    // Auras, interrupts, dispels and their position snapshots.
    for (const e of ch.xe || []) {
      if (e.kind === 'aura') {
        if (!e.dst || !e.spellName) continue
        const st = AURA_STATES[e.state] || AURA_STATES.apply
        push(e.t, 'aura', {
          type: 'aura',
          target: norm(e.dst),
          spellName: e.spellName,
          currentAmount: 1,
          application: st.application,
          state: st.state,
          transition: st.transition,
          isBuff: !!e.buff,
          caster: e.src ? norm(e.src) : ZERO_GUID,
          spellData: spellData(e.spellId, e.spellName),
        })
      } else if (e.kind === 'interrupt') {
        if (!e.src || !e.dst) continue
        capabilities.add('interrupt')
        const sMask = e.extraSchool || e.school || 0
        push(e.t, 'interrupt', {
          type: 'interrupt',
          caster: norm(e.src),
          target: norm(e.dst),
          spellName: e.extraSpellName || e.spellName || 'Interrupted',
          extraSpellId: e.extraSpellId || 0,
          extraSchool: primarySchool(sMask),
          extraSchools: schoolsFromMask(sMask),
        })
      } else if (e.kind === 'dispel' || e.kind === 'steal') {
        if (!e.src || !e.dst) continue
        push(e.t, 'dispel', {
          type: 'dispel',
          caster: norm(e.src),
          target: norm(e.dst),
          spellData: { id: e.extraSpellId || e.spellId || 0, name: e.extraSpellName || e.spellName || 'Dispel' },
          dispelType: 0,
        })
      }
      addSnapshot(e)
    }

    // Cast starts -> spell_start.
    for (const e of ch.cs || []) {
      if (!e.src || !e.spellName) continue
      push(e.t, 'spell_start', {
        type: 'spell_start',
        caster: norm(e.src),
        target: e.dst ? norm(e.dst) : ZERO_GUID,
        spellData: { id: e.spellId || 0, name: e.spellName },
        castFlags: 0,
        castTimeMilli: 0,
        channelTimeMilli: 0,
        spellType: 0,
      })
    }

    // Deaths: players first, then enemies.
    for (const d of ch.rawDeaths || []) {
      const tAbs = start + d.t
      const target = norm(d.guid)
      if (target === ZERO_GUID) continue
      const killer = d.killerGuid ? norm(d.killerGuid) : null
      const attribution = d.ability
        ? {
            caster: killer || ZERO_GUID,
            target,
            sourceName: d.ability,
            hitType: HIT.Hit,
            amount: d.amount || 0,
            overkill: 0,
            school: 0,
            schools: [],
          }
        : null
      push(tAbs, 'slain', { type: 'slain', target, caster: killer, attribution })
    }
    for (const d of ch.enemyDeaths || []) {
      const tAbs = start + d.t
      const target = norm(d.guid)
      if (target === ZERO_GUID) continue
      const killer = d.killerGuid ? norm(d.killerGuid) : null
      const attribution = d.ability
        ? {
            caster: killer || ZERO_GUID,
            target,
            sourceName: d.ability,
            hitType: HIT.Hit,
            amount: 0,
            overkill: 0,
            school: 0,
            schools: [],
          }
        : null
      push(tAbs, 'slain', { type: 'slain', target, caster: killer, attribution })
    }

    // Sort all events by time (stable) and assign one shared index per encounter.
    for (let i = 0; i < events.length; i++) events[i]._o = i
    events.sort((a, b) => a.t - b.t || a._o - b._o)

    const byType = new Map()
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]
      const encode = encoders[ev.type]
      if (!encode) continue
      ev.meta = { index: i, offsetMilli: Math.max(0, Math.round(ev.t - start)) }
      const bytes = encode(ev)
      let arr = byType.get(ev.type)
      if (!arr) {
        arr = []
        byType.set(ev.type, arr)
      }
      arr.push(bytes)
    }
    for (const [type, msgs] of byType) {
      let list = streamBuckets.get(type)
      if (!list) {
        list = []
        streamBuckets.set(type, list)
      }
      list.push({ encounterID: encounterId, firstTimestamp: start, msgs })
    }

    // Encounter JSON.
    const hostileSeen = new Set()
    const hostiles = []
    for (const u of ch.units || []) {
      if (u.kind !== 'creature') continue
      const g = norm(u.guid)
      if (g === ZERO_GUID || hostileSeen.has(g)) continue
      hostileSeen.add(g)
      hostiles.push({ id: g, boss: !!u.boss || u.guid === ch.primaryGuid, periods: [] })
    }
    encounters.push({
      id: encounterId,
      instance_id: id,
      boss: !!ch.isBoss,
      name: ch.name || 'Encounter',
      map_id: encounterMapId,
      kill_type: KILL_TYPE[ch.status] || 'clean',
      start_time: iso(start),
      end_time: iso(ch.end),
      difficulty: '',
      hostiles,
      phases: [],
    })
  }

  const streams = {}
  for (const [type, buckets] of streamBuckets) streams[type] = buildStreamBytes(buckets)

  const firstStart = chrons.length ? chrons[0].start : report.startTime || Date.now()
  const lastEnd = chrons.length ? chrons[chrons.length - 1].end : report.endTime || firstStart
  const recorder = (report.players || [])[0]
  const map = mapInfo(encounterMapId)
  const playerCount = Object.keys(players).length

  const instance = {
    id,
    slug: id,
    realm_id: '00000000-0000-0000-0000-000000000000',
    realm_name: 'WoW Forever',
    server_name: 'WoW Forever',
    dataset_id: null,
    icon_base_url: ICON_BASE_URL,
    log_group_id: id,
    upload_source: 'web',
    owner_ads_free: true,
    unlisted: false,
    repairs: [],
    name: map?.name || canonicalName(report.title || report.zone, encounterMapId) || 'WoW Forever',
    start_time: iso(firstStart),
    end_time: iso(lastEnd),
    capabilities: [...capabilities],
    format: 'v22-cleu',
    flavor: ['vanilla', 'wow-forever'],
    versions: report.build ? { build: String(report.build) } : {},
    recorder_name: recorder?.name || '',
    recorder_guid: recorder?.guid ? norm(recorder.guid) : ZERO_GUID,
    difficulty_name: '',
    max_players: playerCount || map?.maxPlayers || 0,
    dynamic_difficulty: 0,
    position_coordinate_space: 'world',
    encounters,
    units,
    players,
    names_by_entry: {},
  }

  return { instance, streams }
}

export default { buildChronicle, createGuidNormalizer, ICON_BASE_URL }
