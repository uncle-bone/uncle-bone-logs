// Uncle Bone Logs — combat log parser for World of Warcraft: Forever.
// Built for WoWCombatLog v22 with Advanced Combat Logging on (positions + HP are
// read from the advanced block of each event). Logs with Advanced Combat Logging
// off are read too, without positions.

import { buildChronicle } from './chronicle.js'

export const CLASS_COLORS = {
  Warrior: '#C79C6E',
  Paladin: '#F58CBA',
  Hunter: '#ABD473',
  Rogue: '#FFF569',
  Priest: '#F0F0F5',
  Shaman: '#2E8BFF',
  Mage: '#3FC7EB',
  Warlock: '#9B87F5',
  Druid: '#FF7C0A',
  Unknown: '#C9B38A',
}

// Forever COMBATANT_INFO spec ids that are known. Unknown ids fall back to spell hints.
const SPEC_CLASS = {
  1482: 'Mage',
  1484: 'Druid',
  1485: 'Hunter',
  1486: 'Paladin',
  1487: 'Priest',
  1488: 'Rogue',
  1489: 'Shaman',
  1490: 'Warlock',
}

const CLS_HINTS = [
  ['Mage', ['Frostbolt', 'Fireball', 'Flamestrike', 'Arcane Missiles', 'Polymorph', 'Frost Nova', 'Fire Blast', 'Arcane Explosion', 'Blizzard', 'Scorch', 'Pyroblast', 'Ice Lance', 'Cone of Cold', 'Arcane Intellect']],
  ['Rogue', ['Sinister Strike', 'Eviscerate', 'Garrote', 'Backstab', 'Rupture', 'Slice and Dice', 'Ambush', 'Cheap Shot', 'Gouge', 'Blade Flurry', 'Hemorrhage', 'Adrenaline Rush', 'Kidney Shot', 'Expose Armor']],
  ['Shaman', ['Lightning Bolt', 'Healing Wave', 'Lesser Healing Wave', 'Flame Shock', 'Earth Shock', 'Frost Shock', 'Chain Lightning', 'Healing Stream', 'Searing Totem', 'Stoneskin Totem', 'Rockbiter', 'Windfury', 'Chain Heal', 'Healing Stream Totem']],
  ['Paladin', ['Judgement', 'Seal of', 'Consecration', 'Holy Strike', 'Flash of Light', 'Holy Light', 'Blessing of', 'Retribution Aura', 'Hammer of', 'Lay on Hands', 'Divine Shield', 'Exorcism']],
  ['Druid', ['Claw', 'Rake', 'Rejuvenation', 'Regrowth', 'Faerie Fire', 'Maul', 'Shred', 'Cat Form', 'Bear Form', 'Healing Touch', 'Moonfire', 'Wrath', 'Thorns', 'Feral Charge', 'Mark of the Wild', 'Rip']],
  ['Warrior', ['Heroic Strike', 'Execute', 'Rend', 'Sunder Armor', 'Thunder Clap', 'Whirlwind', 'Overpower', 'Shield Block', 'Taunt', 'Bloodrage', 'Battle Shout', 'Cleave', 'Shield Slam', 'Revenge']],
  ['Priest', ['Shadow Word', 'Power Word', 'Renew', 'Flash Heal', 'Mind Blast', 'Smite', 'Shadow Protection', 'Fortitude', 'Dispel Magic', 'Mana Burn', 'Power Word: Shield', 'Holy Fire']],
  ['Warlock', ['Shadow Bolt', 'Corruption', 'Immolate', 'Curse of', 'Drain Life', 'Hellfire', 'Rain of Fire', 'Searing Pain', 'Agony', 'Summon Imp', 'Summon Voidwalker', 'Life Tap', 'Fear']],
  ['Hunter', ['Auto Shot', 'Aimed Shot', 'Arcane Shot', 'Serpent Sting', "Hunter's Mark", 'Multi-Shot', 'Concussive Shot', 'Wing Clip', 'Rapid Fire', 'Mend Pet', 'Arcane Shot', 'Volley']],
]

const EMPTY_GUID = '0000000000000000'
const emptyGuid = (g) => !g || g === EMPTY_GUID || g === '0'
const isPlayerGuid = (g) => typeof g === 'string' && g.startsWith('Player-')
const isFriendlyFlags = (f) => (parseInt(f, 16) & 0x7) !== 0

// Line head: "11/16/2026 22:58:27.3961  EVENT,..." or with a UTC offset such as "12/17/2026 20:21:27.004-8  EVENT,...".
const RE_LINE = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:\s?[+-]\d{1,2}(?::?\d{2})?)?\s+(.+)$/

function cleanText(s) {
  if (s == null) return null
  const t = String(s).trim()
  if (!t || t === 'nil') return null
  return t
}

// WoW Forever logs write a character name as "First-Last-Ruleset-Region"
// (for example "Velinna-Featherbow-Normal-EU"); the game shows the dash between
// first name and surname as a space ("Velinna Featherbow"). Older or other
// realms use "Name-Realm-Ruleset-Region". Strip the last two parts and join the
// remaining name parts with spaces.
function charName(s) {
  const t = cleanText(s)
  if (!t) return null
  const parts = t.replace(/-+$/, '').split('-').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return t
  if (parts.length <= 3) return parts[0]
  // Retail-style labels are Name-Realm-Region; Forever labels are First-Last-Realm-Region.
  if (parts[1].toLowerCase() === 'realm') return parts[0]
  const nameParts = parts.slice(0, -2)
  return nameParts.length ? nameParts.join(' ') : parts[0]
}

function nameOf(raw, guid) {
  return isPlayerGuid(guid) ? charName(raw) || cleanText(raw) : cleanText(raw)
}

function splitCsv(line) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else quoted = false
      } else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

function meanIlvl(gear) {
  if (!gear || gear[0] !== '[') return null
  const slots = []
  let depth = 0
  let cur = ''
  const body = gear.slice(1, gear.lastIndexOf(']'))
  for (const ch of body) {
    if (ch === '(') {
      if (depth === 0) cur = ''
      depth++
    }
    if (depth > 0) cur += ch
    if (ch === ')') {
      depth--
      if (depth === 0) slots.push(cur)
    }
  }
  let sum = 0
  let n = 0
  slots.forEach((slot, idx) => {
    if (idx === 3 || idx === 18) return // shirt and tabard
    const m = /^\((\d+),(\d+)/.exec(slot)
    if (!m) return
    const itemId = Number(m[1])
    const ilvl = Number(m[2])
    if (itemId > 0 && ilvl > 0) {
      sum += ilvl
      n++
    }
  })
  return n ? Math.round((sum / n) * 10) / 10 : null
}

function lowerBound(arr, t) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid].t < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

function upperBound(arr, t) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid].t <= t) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function parseLog(text, opts = {}) {
  const idleGapMs = opts.idleGapMs ?? 8000
  const tailMs = opts.tailMs ?? 2500

  const lines = String(text).split(/\r?\n/)
  const events = [] // combat events (dmg / heal / cast / death / kill / summon)
  const castStarts = [] // SPELL_CAST_START lines: cast bars and casting icons in the 3D replay
  const markers = [] // zone / encounter markers
  const combatants = []
  let advanced = true
  let sawHeader = false
  let buildVersion = null
  let headerBuild = null

  // Pending swing lines for twin pairing (order independent).
  const pendingSwing = new Map() // key -> timestamps of SWING_DAMAGE already counted
  const pendingLanded = new Map() // key -> timestamps of SWING_DAMAGE_LANDED already counted

  const takePending = (map, key, t) => {
    const q = map.get(key)
    if (!q) return false
    const i = q.findIndex((ts) => Math.abs(ts - t) <= 600)
    if (i < 0) return false
    q.splice(i, 1)
    if (!q.length) map.delete(key)
    return true
  }
  const addPending = (map, key, t) => {
    const q = map.get(key)
    if (q) q.push(t)
    else map.set(key, [t])
  }

  const advInt = (v) => {
    // Forever can send parallel primary/secondary values like "3|4"; keep the primary.
    const s = String(v == null ? '' : v)
    const i = s.indexOf('|')
    const n = Number(i >= 0 ? s.slice(0, i) : s)
    return Number.isFinite(n) ? Math.trunc(n) : 0
  }
  const readAdv = (f, a) => {
    if (!advanced) return { ig: null, og: null, px: null, py: null, hp: null, mhp: null, mapId: 0, facing: null, absorb: 0, ptype: 0, cp: 0, mp: 0, lvl: 0, ap: 0, sp: 0, armor: 0 }
    const px = Number(f[a + 14])
    const py = Number(f[a + 15])
    const hasPos = Number.isFinite(px) && Number.isFinite(py) && (px !== 0 || py !== 0)
    const hp = advInt(f[a + 2])
    const mhp = advInt(f[a + 3])
    const hasHp = mhp > 0
    const facingRaw = Number(f[a + 17])
    return {
      ig: emptyGuid(f[a]) ? null : f[a],
      og: emptyGuid(f[a + 1]) ? null : f[a + 1],
      px: hasPos ? Math.round(px * 100) / 100 : null,
      py: hasPos ? Math.round(py * 100) / 100 : null,
      hp: hasHp ? Math.max(0, hp) : null,
      mhp: hasHp ? mhp : null,
      mapId: advInt(f[a + 16]),
      facing: Number.isFinite(facingRaw) && String(f[a + 17] || '') !== '' ? facingRaw : null,
      absorb: Math.max(0, advInt(f[a + 7])),
      ptype: advInt(f[a + 10]),
      cp: advInt(f[a + 11]),
      mp: advInt(f[a + 12]),
      lvl: advInt(f[a + 18]),
      ap: advInt(f[a + 4]),
      sp: advInt(f[a + 5]),
      armor: advInt(f[a + 6]),
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const m = RE_LINE.exec(line)
    if (!m) continue
    const year = m[3] ? Number(m[3]) : 2026
    const ms = m[7] ? Math.round(Number('0.' + m[7]) * 1000) : 0
    const t = Date.UTC(year, Number(m[1]) - 1, Number(m[2]), Number(m[4]), Number(m[5]), Number(m[6]), Math.min(999, ms))
    const f = splitCsv(m[8])
    const ev = f[0]
    if (!ev) continue

    if (ev === 'COMBAT_LOG_VERSION') {
      if (!sawHeader) {
        sawHeader = true
        const v = cleanText(f[3])
        advanced = v !== '0'
        headerBuild = cleanText(f[5])
      }
      buildVersion = cleanText(f[5]) || buildVersion
      continue
    }
    if (ev === 'ZONE_CHANGE') {
      markers.push({ t, type: 'zone', zone: cleanText(f[2]) || 'Unknown', zoneId: Number(f[1]) || 0, instanceId: f[1], difficulty: f[3] })
      continue
    }
    if (ev === 'ENCOUNTER_START') {
      markers.push({ t, type: 'encStart', id: Number(f[1]) || 0, name: cleanText(f[2]) || 'Encounter' })
      continue
    }
    if (ev === 'ENCOUNTER_END') {
      markers.push({ t, type: 'encEnd', id: Number(f[1]) || 0, name: cleanText(f[2]) || 'Encounter', success: f[5] === '1' })
      continue
    }
    if (ev === 'COMBATANT_INFO') {
      combatants.push({ guid: f[1], spec: Number(f[25]) || null, ilvl: meanIlvl(f[28]) })
      continue
    }
    if (ev === 'SPELL_SUMMON') {
      events.push({
        t,
        kind: 'summon',
        src: f[1],
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: cleanText(f[6]),
      })
      continue
    }
    if (ev === 'UNIT_DIED') {
      events.push({ t, kind: 'death', dst: f[5], dstName: nameOf(f[6], f[5]), dstFriendly: isFriendlyFlags(f[7]) })
      continue
    }
    if (ev === 'PARTY_KILL') {
      events.push({
        t,
        kind: 'kill',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
      })
      continue
    }
    if (ev === 'SPELL_CAST_START') {
      const spellName = cleanText(f[10])
      if (!spellName) continue
      castStarts.push({
        t,
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName,
        school: Number(f[11]) || 0,
      })
      continue
    }
    if (ev === 'SPELL_CAST_SUCCESS') {
      const spellName = cleanText(f[10])
      if (!spellName) continue
      events.push({
        t,
        kind: 'cast',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName,
        school: Number(f[11]) || 0,
        ...readAdv(f, 12),
      })
      continue
    }
    if (ev === 'SPELL_INTERRUPT') {
      events.push({
        t,
        kind: 'interrupt',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName: cleanText(f[10]) || 'Unknown',
        school: Number(f[11]) || 0,
        ...readAdv(f, 12),
      })
      continue
    }
    if (ev === 'SPELL_DISPEL' || ev === 'SPELL_STOLEN' || ev === 'SPELL_DISPEL_FAILED') {
      events.push({
        t,
        kind: ev === 'SPELL_DISPEL_FAILED' ? 'dispelFail' : ev === 'SPELL_STOLEN' ? 'steal' : 'dispel',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName: cleanText(f[10]) || 'Dispel',
        school: Number(f[11]) || 0,
        extraSpellId: Number(f[12]) || 0,
        extraSpellName: cleanText(f[13]) || '',
        extraSchool: Number(f[14]) || 0,
        ...readAdv(f, 15),
      })
      continue
    }
    if (
      ev === 'SPELL_AURA_APPLIED' ||
      ev === 'SPELL_AURA_REFRESH' ||
      ev === 'SPELL_AURA_REMOVED' ||
      ev === 'SPELL_AURA_APPLIED_DOSE' ||
      ev === 'SPELL_AURA_REMOVED_DOSE'
    ) {
      const spellName = cleanText(f[10])
      if (!spellName) continue
      const state = ev === 'SPELL_AURA_REMOVED' ? 'remove' : ev === 'SPELL_AURA_APPLIED' ? 'apply' : 'refresh'
      events.push({
        t,
        kind: 'aura',
        state,
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName,
        school: Number(f[11]) || 0,
        buff: (cleanText(f[12]) || 'BUFF').toUpperCase() === 'BUFF',
        ...readAdv(f, 13),
      })
      continue
    }

    const spellDmg = ev === 'SPELL_DAMAGE' || ev === 'SPELL_PERIODIC_DAMAGE' || ev === 'RANGE_DAMAGE' || ev === 'DAMAGE_SHIELD' || ev === 'SPELL_BUILDING_DAMAGE'
    if (spellDmg) {
      const base = advanced ? 31 : 12
      const amt = Math.round(Number(f[base]) || 0)
      if (amt <= 0) continue
      events.push({
        t,
        kind: 'dmg',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName: cleanText(f[10]) || 'Unknown',
        school: Number(advanced ? f[34] : f[15]) || 0,
        amount: amt,
        crit: Number(f[advanced ? 38 : 19]) === 1,
        periodic: ev === 'SPELL_PERIODIC_DAMAGE',
        ...readAdv(f, 12),
      })
      continue
    }

    if (ev === 'SWING_DAMAGE' || ev === 'SWING_DAMAGE_LANDED') {
      const base = advanced ? 28 : 9
      const amt = Math.round(Number(f[base]) || 0)
      if (amt <= 0) continue
      const key = `${f[1]}|${f[5]}|${amt}`
      if (ev === 'SWING_DAMAGE_LANDED') {
        if (takePending(pendingSwing, key, t)) continue // twin of an already counted swing
        addPending(pendingLanded, key, t)
      } else {
        if (takePending(pendingLanded, key, t)) {
          // landed line came first and was counted; this swing is its twin
          continue
        }
        addPending(pendingSwing, key, t)
      }
      events.push({
        t,
        kind: 'dmg',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: 0,
        spellName: 'Melee',
        school: Number(f[advanced ? 31 : 12]) || 1,
        amount: amt,
        crit: Number(f[advanced ? 35 : 16]) === 1,
        ...readAdv(f, 9),
      })
      continue
    }

    if (ev === 'ENVIRONMENTAL_DAMAGE') {
      const base = advanced ? 29 : 10
      const amt = Math.round(Number(f[base]) || 0)
      if (amt <= 0) continue
      const envType = cleanText(f[advanced ? 28 : 9]) || 'Environment'
      events.push({
        t,
        kind: 'dmg',
        src: f[1],
        srcName: nameOf(f[2], f[1]) || envType,
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: 0,
        spellName: envType,
        school: Number(f[advanced ? 32 : 13]) || 0,
        amount: amt,
        crit: false,
        ...readAdv(f, 9),
      })
      continue
    }

    if (ev === 'SPELL_HEAL' || ev === 'SPELL_PERIODIC_HEAL') {
      const base = advanced ? 31 : 12
      const amt = Math.round(Number(f[base]) || 0)
      if (amt <= 0) continue
      events.push({
        t,
        kind: 'heal',
        src: f[1],
        srcName: nameOf(f[2], f[1]),
        srcFriendly: isFriendlyFlags(f[3]),
        dst: f[5],
        dstName: nameOf(f[6], f[5]),
        dstFriendly: isFriendlyFlags(f[7]),
        spellId: Number(f[9]) || 0,
        spellName: cleanText(f[10]) || 'Heal',
        school: Number(f[11]) || 0,
        amount: amt,
        overheal: Math.round(Number(f[base + 2]) || 0),
        crit: Number(f[advanced ? 35 : 16]) === 1,
        periodic: ev === 'SPELL_PERIODIC_HEAL',
        ...readAdv(f, 12),
      })
    }
  }

  events.sort((a, b) => a.t - b.t)
  castStarts.sort((a, b) => a.t - b.t)
  markers.sort((a, b) => a.t - b.t)
  // Auras, interrupts and dispels: fight analysis only (not combat segments).
  const extraTimed = events.filter(
    (e) => e.kind === 'aura' || e.kind === 'interrupt' || e.kind === 'dispel' || e.kind === 'steal' || e.kind === 'dispelFail',
  )

  // ---------------------------------------------------------------- players
  const players = new Map() // guid -> { guid, name, cls, color, spec, ilvl }
  const ensurePlayer = (guid, name) => {
    if (!isPlayerGuid(guid)) return null
    let p = players.get(guid)
    if (!p) {
      p = { guid, name: null, cls: 'Unknown', color: CLASS_COLORS.Unknown, spec: null, ilvl: null }
      players.set(guid, p)
    }
    if (!p.name && name) p.name = name
    return p
  }
  for (const c of combatants) {
    const p = ensurePlayer(c.guid, null)
    if (!p) continue
    if (c.spec) p.spec = c.spec
    if (c.ilvl != null) p.ilvl = c.ilvl
  }
  for (const e of events) {
    if (e.kind === 'summon' || e.kind === 'kill') {
      if (e.src && e.srcFriendly && isPlayerGuid(e.src)) ensurePlayer(e.src, null)
      continue
    }
    if (e.src && isPlayerGuid(e.src) && e.srcFriendly) ensurePlayer(e.src, e.srcName)
    if (e.dst && isPlayerGuid(e.dst) && e.dstFriendly) ensurePlayer(e.dst, e.dstName)
  }

  for (const p of players.values()) {
    if (p.spec && SPEC_CLASS[p.spec]) p.cls = SPEC_CLASS[p.spec]
  }

  // Class hints from ability names for players whose spec id we do not know.
  const unknown = [...players.values()].filter((p) => p.cls === 'Unknown')
  if (unknown.length) {
    const hintNames = new Map(unknown.map((p) => [p.guid, new Set()]))
    for (const e of events) {
      if ((e.kind === 'dmg' || e.kind === 'heal' || e.kind === 'cast') && e.srcFriendly && hintNames.has(e.src)) {
        hintNames.get(e.src).add(e.spellName)
      }
    }
    for (const p of unknown) {
      const names = [...(hintNames.get(p.guid) || [])]
      let best = null
      let bestScore = 0
      for (const [cls, keys] of CLS_HINTS) {
        let score = 0
        for (const n of names) {
          if (keys.some((k) => n.toLowerCase().includes(k.toLowerCase()))) score++
        }
        if (score > bestScore) {
          bestScore = score
          best = cls
        }
      }
      if (best) p.cls = best
    }
  }
  for (const p of players.values()) {
    p.color = CLASS_COLORS[p.cls] || CLASS_COLORS.Unknown
    if (!p.name) p.name = 'Player ' + p.guid.slice(-4)
  }

  // ------------------------------------------------------- pet / totem owners
  const ownerOf = new Map() // pet guid -> owner player guid
  for (const e of events) {
    if (e.kind === 'summon' && e.srcFriendly && e.dst && !emptyGuid(e.dst) && players.has(e.src)) ownerOf.set(e.dst, e.src)
    else if (e.og && e.ig && !isPlayerGuid(e.ig) && players.has(e.og)) ownerOf.set(e.ig, e.og)
  }
  // Names of every unit seen in the log (used for pet units in the replay data).
  const unitNames = new Map()
  for (const e of events) {
    if (e.src && e.srcName && !unitNames.has(e.src)) unitNames.set(e.src, e.srcName)
    if (e.dst && e.dstName && !unitNames.has(e.dst)) unitNames.set(e.dst, e.dstName)
  }
  const shamans = [...players.values()].filter((p) => p.cls === 'Shaman')
  if (shamans.length === 1) {
    const shaman = shamans[0]
    for (const e of events) {
      if (e.kind === 'summon' || e.kind === 'kill') continue
      for (const [guid, rawName, fr] of [
        [e.src, e.srcName, e.srcFriendly],
        [e.dst, e.dstName, e.dstFriendly],
      ]) {
        if (!guid || emptyGuid(guid) || isPlayerGuid(guid) || players.has(guid)) continue
        if (!fr || ownerOf.has(guid)) continue
        if (rawName && /totem/i.test(rawName)) ownerOf.set(guid, shaman.guid)
      }
    }
  }

  // ------------------------------------------------------------------ zones
  const zoneMarkers = markers.filter((m) => m.type === 'zone')
  const zoneAt = (t) => {
    let z = null
    for (const m of zoneMarkers) {
      if (m.t <= t) z = m.zone
      else break
    }
    return z
  }
  const zoneIdAt = (t) => {
    let id = null
    for (const m of zoneMarkers) {
      if (m.t <= t) id = m.zoneId || null
      else break
    }
    return id
  }
  const nextZoneAfter = (t) => {
    for (const z of zoneMarkers) if (z.t > t) return z.t
    return Infinity
  }

  // --------------------------------------------------------------- segments
  const timed = events.filter((e) => e.kind === 'dmg' || e.kind === 'heal' || e.kind === 'cast' || e.kind === 'death')
  const combatTimes = timed.map((e) => e.t)

  const encStarts = markers.filter((m) => m.type === 'encStart')
  const encEnds = markers.filter((m) => m.type === 'encEnd')
  const usedEnds = new Set()
  const blocks = []
  for (const s of encStarts) {
    let end = encEnds.find((m) => !usedEnds.has(m) && m.t >= s.t && m.id === s.id && m.name === s.name)
    if (!end) end = encEnds.find((m) => !usedEnds.has(m) && m.t >= s.t && m.t - s.t < 6 * 3600 * 1000)
    if (end) usedEnds.add(end)
    blocks.push({
      kind: 'boss',
      encounterId: s.id,
      name: s.name,
      start: s.t,
      endMarkerT: end ? end.t : null,
      success: end ? end.success : null,
    })
  }
  blocks.sort((a, b) => a.start - b.start)

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const nextBlockStart = i + 1 < blocks.length ? blocks[i + 1].start : Infinity
    const nextBoundary = Math.min(nextBlockStart, nextZoneAfter(b.start))
    if (b.endMarkerT != null) {
      let end = b.endMarkerT
      const lim = Math.min(b.endMarkerT + tailMs, nextBoundary - 1)
      for (const t of combatTimes) {
        if (t < b.start) continue
        if (t > lim) break
        if (t > end) end = t
      }
      b.end = end
    } else {
      // Log ends (or reload happens) mid-encounter: follow until an idle gap or boundary.
      let end = b.start
      for (const t of combatTimes) {
        if (t < b.start) continue
        if (t >= nextBoundary) break
        if (t - end > idleGapMs) break
        end = t
      }
      b.end = Math.max(end, b.start + 1000)
    }
  }

  const inBlock = (t) => {
    for (const b of blocks) {
      if (t < b.start) return false
      if (t <= b.end) return true
    }
    return false
  }
  const zoneChangedBetween = (a, b) => zoneMarkers.some((z) => z.t > a && z.t <= b)
  const blockBetween = (a, b) => blocks.some((bl) => bl.start > a && bl.start <= b)

  const activity = timed.filter(
    (e) =>
      !inBlock(e.t) &&
      ((e.kind === 'dmg' && (e.srcFriendly || e.dstFriendly)) ||
        (e.kind === 'death' && e.dstFriendly && players.has(e.dst))),
  )

  const pulls = []
  let cur = null
  for (const e of activity) {
    const z = zoneAt(e.t)
    if (
      cur &&
      e.t - cur.end <= idleGapMs &&
      z === cur.zone &&
      !zoneChangedBetween(cur.end, e.t) &&
      !blockBetween(cur.end, e.t)
    ) {
      cur.end = e.t
    } else {
      if (cur) pulls.push(cur)
      cur = { kind: 'pull', start: e.t, end: e.t, zone: z }
    }
  }
  if (cur) pulls.push(cur)

  // The killing blow and UNIT_DIED lines can land just after the last activity event.
  // Let each pull take in the next few seconds of events so the kill stays inside the pull.
  for (const p of pulls) {
    let e = p.end
    const lim = p.end + tailMs
    for (const t of combatTimes) {
      if (t < p.start) continue
      if (t > lim) break
      if (t > e) e = t
    }
    p.end = e
  }

  const segments = [...blocks, ...pulls].sort((a, b) => a.start - b.start)

  // ------------------------------------------------------------ build fights
  const spells = [] // report-wide spell dictionary is not used; kept per fight
  void spells

  function buildFight(seg, index) {
    const start = seg.start
    const end = seg.end
    const dur = Math.max(1, end - start)
    const sec = dur / 1000
    const fe = timed.slice(lowerBound(timed, start), upperBound(timed, end))
    const xe = extraTimed.slice(lowerBound(extraTimed, start), upperBound(extraTimed, end))
    const cs = castStarts.slice(lowerBound(castStarts, start), upperBound(castStarts, end))
    if (!fe.length) return null

    // Participants: every known player that appears in this fight.
    const appeared = new Set()
    for (const e of fe) {
      if (e.src && players.has(e.src)) appeared.add(e.src)
      if (e.dst && players.has(e.dst)) appeared.add(e.dst)
    }
    const participants = new Map()
    for (const p of players.values()) {
      if (appeared.has(p.guid)) participants.set(p.guid, { guid: p.guid, name: p.name, cls: p.cls, color: p.color, pet: false })
    }
    const petUnits = new Map()
    function friendlyUnit(guid, name) {
      if (!guid || emptyGuid(guid)) return null
      if (players.has(guid)) {
        const p = players.get(guid)
        if (!participants.has(guid)) participants.set(guid, { guid: p.guid, name: p.name, cls: p.cls, color: p.color, pet: false })
        return participants.get(guid)
      }
      const owner = ownerOf.get(guid)
      if (owner && players.has(owner)) {
        if (!participants.has(owner)) {
          const p = players.get(owner)
          participants.set(owner, { guid: p.guid, name: p.name, cls: p.cls, color: p.color, pet: false })
        }
        return participants.get(owner)
      }
      let u = petUnits.get(guid)
      if (!u) {
        u = { guid, name: name || 'Pet', cls: 'Unknown', color: CLASS_COLORS.Unknown, pet: true }
        petUnits.set(guid, u)
      }
      if (!participants.has(guid)) participants.set(guid, u)
      return u
    }

    const dmgAgg = new Map()
    const healAgg = new Map()
    const castAgg = new Map()
    const takenAgg = new Map() // player guid -> { total, bySource: Map(sourceKey -> { guid, name, total, abilities }) }
    const auraAgg = new Map() // player guid -> Map(spellKey -> { id, name, school, uptime, apps, start })
    const interrupts = []
    const dispels = []
    const lastHitOn = new Map()
    const recaps = new Map()
    const partyKill = new Map()
    const enemyNames = new Map()
    const enemyTaken = new Map()
    const enemyDealt = new Map()
    const rawDeaths = []
    const enemyDeaths = []
    const friendlyDeathGuids = new Set()

    function addDamage(atk, e) {
      let row = dmgAgg.get(atk.guid)
      if (!row) {
        row = { total: 0, abilities: new Map() }
        dmgAgg.set(atk.guid, row)
      }
      row.total += e.amount
      const key = e.spellId + '|' + e.spellName
      let ab = row.abilities.get(key)
      if (!ab) {
        ab = { id: e.spellId, name: e.spellName, school: e.school, total: 0, hits: 0, crits: 0, maxHit: 0 }
        row.abilities.set(key, ab)
      }
      ab.total += e.amount
      ab.hits++
      if (e.crit) ab.crits++
      if (e.amount > ab.maxHit) ab.maxHit = e.amount
    }
    function addHeal(srcUnit, e) {
      let row = healAgg.get(srcUnit.guid)
      if (!row) {
        row = { total: 0, overheal: 0, abilities: new Map() }
        healAgg.set(srcUnit.guid, row)
      }
      row.total += e.amount
      row.overheal += e.overheal || 0
      const key = e.spellId + '|' + e.spellName
      let ab = row.abilities.get(key)
      if (!ab) {
        ab = { id: e.spellId, name: e.spellName, school: e.school, total: 0, hits: 0, crits: 0, maxHit: 0, overheal: 0 }
        row.abilities.set(key, ab)
      }
      ab.total += e.amount
      ab.healHits = (ab.healHits || 0) + 1
      ab.hits = (ab.hits || 0) + 1
      if (e.crit) ab.crits++
      if (e.overheal) ab.overheal += e.overheal
      if (e.amount > ab.maxHit) ab.maxHit = e.amount
    }

    for (const e of fe) {
      if (e.kind === 'dmg') {
        if (!e.src || !e.dst || e.src === e.dst) continue
        if (e.srcFriendly) {
          if (isPlayerGuid(e.dst) && !players.has(e.dst)) continue // outsider player
          const atk = friendlyUnit(e.src, e.srcName)
          if (!atk || e.dstFriendly) continue
          addDamage(atk, e)
          enemyTaken.set(e.dst, (enemyTaken.get(e.dst) || 0) + e.amount)
          if (!enemyNames.has(e.dst)) enemyNames.set(e.dst, e.dstName || 'Enemy')
          lastHitOn.set(e.dst, { t: e.t, src: atk.guid, srcName: atk.name, srcFriendly: true, ability: e.spellName, amount: e.amount })
        } else if (e.dstFriendly && players.has(e.dst)) {
          enemyDealt.set(e.src, (enemyDealt.get(e.src) || 0) + e.amount)
          if (!enemyNames.has(e.src)) enemyNames.set(e.src, e.srcName || 'Enemy')
          lastHitOn.set(e.dst, { t: e.t, src: e.src, srcName: e.srcName || 'Enemy', srcFriendly: false, ability: e.spellName, amount: e.amount })
          let tr = takenAgg.get(e.dst)
          if (!tr) {
            tr = { total: 0, bySource: new Map() }
            takenAgg.set(e.dst, tr)
          }
          tr.total += e.amount
          const skey = e.src || 'env'
          let sr = tr.bySource.get(skey)
          if (!sr) {
            sr = { guid: e.src || '', name: e.srcName || 'Environment', total: 0, abilities: new Map() }
            tr.bySource.set(skey, sr)
          }
          sr.total += e.amount
          const akey = e.spellId + '|' + e.spellName
          let sab = sr.abilities.get(akey)
          if (!sab) {
            sab = { id: e.spellId, name: e.spellName, school: e.school, total: 0, hits: 0, crits: 0, maxHit: 0 }
            sr.abilities.set(akey, sab)
          }
          sab.total += e.amount
          sab.hits++
          if (e.crit) sab.crits++
          if (e.amount > sab.maxHit) sab.maxHit = e.amount
          let arr = recaps.get(e.dst)
          if (!arr) {
            arr = []
            recaps.set(e.dst, arr)
          }
          arr.push({ t: e.t, srcName: e.srcName || 'Enemy', ability: e.spellName, amount: e.amount })
        }
      } else if (e.kind === 'heal') {
        if (!e.srcFriendly || !e.dstFriendly || !players.has(e.dst)) continue
        if (e.amount <= 0) continue
        const healer = friendlyUnit(e.src, e.srcName)
        if (!healer) continue
        addHeal(healer, e)
      } else if (e.kind === 'cast') {
        if (!e.srcFriendly || !players.has(e.src)) continue
        let m = castAgg.get(e.src)
        if (!m) {
          m = new Map()
          castAgg.set(e.src, m)
        }
        const ckey = e.spellId + '|' + e.spellName
        const cur = m.get(ckey)
        if (cur) cur.count++
        else m.set(ckey, { id: e.spellId, name: e.spellName, school: e.school, count: 1 })
      } else if (e.kind === 'kill') {
        if (e.srcFriendly && players.has(e.src)) partyKill.set(e.dst, { t: e.t, src: e.src, srcName: players.get(e.src).name })
      } else if (e.kind === 'death') {
        if (e.dstFriendly) {
          if (!players.has(e.dst)) continue // pet or outsider
          friendlyDeathGuids.add(e.dst)
          const lh = lastHitOn.get(e.dst)
          const valid = lh && e.t - lh.t <= 20000 ? lh : null
          const rec = (recaps.get(e.dst) || []).filter((r) => r.t >= e.t - 8000 && r.t <= e.t)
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
          rawDeaths.push({
            t: e.t - start,
            guid: e.dst,
            killerGuid: valid && !valid.srcFriendly ? valid.src : null,
            killer: valid && !valid.srcFriendly ? valid.srcName : valid && valid.srcFriendly ? valid.srcName : null,
            killerFriendly: valid ? valid.srcFriendly : false,
            ability: valid ? valid.ability : null,
            amount: valid ? valid.amount : 0,
            recapTotal,
            recap,
          })
        } else if (e.dst && !emptyGuid(e.dst)) {
          if (!enemyNames.has(e.dst)) enemyNames.set(e.dst, e.dstName || 'Enemy')
          const pk = partyKill.get(e.dst)
          const lh = lastHitOn.get(e.dst)
          let killerGuid = null
          let killerName = null
          let killerFriendly = false
          let ability = null
          if (pk && Math.abs(e.t - pk.t) <= 1500) {
            killerGuid = pk.src
            killerName = pk.srcName
            killerFriendly = true
            ability = lh && lh.srcFriendly && lh.src === pk.src ? lh.ability : null
          } else if (lh && e.t - lh.t <= 20000) {
            killerGuid = lh.src
            killerName = lh.srcName
            killerFriendly = lh.srcFriendly
            ability = lh.ability
          }
          enemyDeaths.push({
            t: e.t - start,
            guid: e.dst,
            name: e.dstName || enemyNames.get(e.dst) || 'Enemy',
            killerGuid,
            killerName,
            killerFriendly,
            ability,
          })
        }
      }
    }

    // Auras (friendly buffs on players), interrupts and dispels.
    for (const e of xe) {
      if (e.kind === 'aura') {
        if (!e.buff || !e.srcFriendly || !e.dstFriendly || !players.has(e.dst)) continue
        let row = auraAgg.get(e.dst)
        if (!row) {
          row = new Map()
          auraAgg.set(e.dst, row)
        }
        const key = e.spellId + '|' + e.spellName
        let ar = row.get(key)
        if (!ar) {
          ar = { id: e.spellId, name: e.spellName, school: e.school, uptime: 0, apps: 0, start: null }
          row.set(key, ar)
        }
        if (e.state === 'apply') {
          if (ar.start == null) {
            ar.start = Math.max(start, e.t)
            ar.apps++
          }
        } else if (e.state === 'remove') {
          if (ar.start != null) {
            ar.uptime += Math.max(0, Math.min(end, e.t) - ar.start)
            ar.start = null
          }
        }
      } else if (e.kind === 'interrupt') {
        interrupts.push({
          t: e.t - start,
          srcGuid: e.src || '',
          srcName: e.srcFriendly ? players.get(e.src)?.name || e.srcName || 'Unknown' : e.srcName || 'Unknown',
          srcFriendly: !!e.srcFriendly,
          dstGuid: e.dst || '',
          dstName: players.get(e.dst)?.name || e.dstName || 'Unknown',
          dstFriendly: !!e.dstFriendly,
          spellId: e.spellId,
          spellName: e.spellName,
          school: e.school,
        })
      } else if (e.kind === 'dispel' || e.kind === 'steal' || e.kind === 'dispelFail') {
        if (e.kind === 'dispelFail') continue
        dispels.push({
          t: e.t - start,
          kind: e.kind,
          srcGuid: e.src || '',
          srcName: players.get(e.src)?.name || e.srcName || 'Unknown',
          srcFriendly: !!e.srcFriendly,
          dstGuid: e.dst || '',
          dstName: players.get(e.dst)?.name || e.dstName || 'Unknown',
          dstFriendly: !!e.dstFriendly,
          spellId: e.spellId,
          spellName: e.spellName,
          school: e.school,
          targetSpellId: e.extraSpellId,
          targetSpellName: e.extraSpellName,
          targetSchool: e.extraSchool,
        })
      }
    }
    for (const row of auraAgg.values()) {
      for (const ar of row.values()) {
        if (ar.start != null) {
          ar.uptime += Math.max(0, end - ar.start)
          ar.start = null
        }
      }
    }

    // ------------------------------------------------------------- meters
    const buildMeters = (agg) => {
      let totalAll = 0
      for (const r of agg.values()) totalAll += r.total
      const rows = []
      for (const [guid, r] of agg) {
        const u = participants.get(guid)
        if (!u || r.total <= 0) continue
        const abilities = [...r.abilities.values()]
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
          abilities,
        })
      }
      rows.sort((a, b) => b.total - a.total)
      return { rows, totalAll }
    }

    const dmgMeters = buildMeters(dmgAgg)
    const healMeters = buildMeters(healAgg)

    let takenTotal = 0
    for (const r of takenAgg.values()) takenTotal += r.total
    const takenRows = []
    for (const [guid, r] of takenAgg) {
      const u = participants.get(guid) || players.get(guid)
      if (!u || r.total <= 0) continue
      const sources = [...r.bySource.values()]
        .map((s) => ({
          guid: s.guid,
          name: s.name,
          total: s.total,
          pct: r.total ? (s.total / r.total) * 100 : 0,
          abilities: [...s.abilities.values()]
            .map((a) => ({ ...a, overheal: 0, pct: s.total ? (a.total / s.total) * 100 : 0 }))
            .sort((a, b) => b.total - a.total),
        }))
        .sort((a, b) => b.total - a.total)
      takenRows.push({
        guid,
        name: u.name,
        cls: u.cls,
        color: u.color,
        pet: !!u.pet,
        total: r.total,
        pct: takenTotal ? (r.total / takenTotal) * 100 : 0,
        perSecond: Math.round(r.total / sec),
        sources,
      })
    }
    takenRows.sort((a, b) => b.total - a.total)

    const buffRows = []
    for (const [guid, m] of auraAgg) {
      const u = participants.get(guid) || players.get(guid)
      if (!u) continue
      const auras = [...m.values()]
        .filter((a) => a.uptime > 0)
        .map((a) => ({
          id: a.id,
          name: a.name,
          school: a.school,
          uptimeMs: Math.round(a.uptime),
          pct: Math.min(100, (a.uptime / dur) * 100),
          apps: a.apps,
        }))
        .sort((a, b) => b.uptimeMs - a.uptimeMs)
      if (auras.length) buffRows.push({ guid, name: u.name, cls: u.cls, color: u.color, auras })
    }
    buffRows.sort((a, b) => b.auras.reduce((s, x) => s + x.uptimeMs, 0) - a.auras.reduce((s, x) => s + x.uptimeMs, 0))
    interrupts.sort((a, b) => a.t - b.t)
    dispels.sort((a, b) => a.t - b.t)

    const castRows = []
    for (const [guid, m] of castAgg) {
      const u = participants.get(guid)
      if (!u) continue
      const abilities = [...m.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      const total = abilities.reduce((s, a) => s + a.count, 0)
      castRows.push({ guid, name: u.name, cls: u.cls, color: u.color, total, abilities })
    }
    castRows.sort((a, b) => b.total - a.total)

    const deathRows = rawDeaths
      .map((d) => {
        const u = participants.get(d.guid) || players.get(d.guid)
        return {
          ...d,
          name: u?.name || d.guid,
          cls: u?.cls || 'Unknown',
          color: u?.color || CLASS_COLORS.Unknown,
          recapPct: d.recapTotal ? 100 : 0,
        }
      })
      .sort((a, b) => a.t - b.t)

    // Pull naming / status
    let primaryGuid = null
    let primaryScore = -1
    for (const [guid, tot] of enemyTaken) {
      if (tot > primaryScore) {
        primaryScore = tot
        primaryGuid = guid
      }
    }
    if (!primaryGuid) {
      for (const [guid, tot] of enemyDealt) {
        if (tot > primaryScore) {
          primaryScore = tot
          primaryGuid = guid
        }
      }
    }
    const engaged = new Set([...enemyTaken.keys(), ...enemyDealt.keys()])
    const primaryDied = enemyDeaths.some((d) => d.guid === primaryGuid)
    const isBoss = seg.kind === 'boss'

    const name = isBoss ? seg.name || 'Encounter' : enemyNames.get(primaryGuid) || 'Trash pull'
    let subtitle = null
    if (!isBoss && engaged.size > 1) subtitle = `${engaged.size} enemies`

    let status
    if (isBoss) {
      if (seg.success === true) status = 'kill'
      else if (seg.success === false) status = 'wipe'
      else status = primaryDied ? 'kill' : 'partial'
    } else if (primaryDied) status = 'clear'
    else {
      const playerCount = [...participants.values()].filter((u) => !u.pet).length
      status = playerCount > 0 && friendlyDeathGuids.size >= playerCount ? 'wipe' : 'partial'
    }

    if (!isBoss && dmgMeters.totalAll <= 0 && deathRows.length === 0) return null

    // ------------------------------------------------------------- replay
    const units = []
    const unitIdx = new Map()
    for (const u of participants.values()) {
      unitIdx.set(u.guid, units.length)
      units.push({ guid: u.guid, name: u.name, cls: u.cls, color: u.color, kind: 'player', pet: !!u.pet, boss: false })
    }
    const creatureIdx = (guid, nm) => {
      let i = unitIdx.get(guid)
      if (i === undefined) {
        i = units.length
        unitIdx.set(guid, i)
        units.push({
          guid,
          name: nm || enemyNames.get(guid) || 'Enemy',
          cls: 'Unknown',
          color: '#E0492F',
          kind: 'creature',
          pet: false,
          boss: guid === primaryGuid,
        })
      }
      return i
    }

    const spellList = []
    const spellInfo = [] // aligned with spellList: { id, school }
    const spellMap = new Map()
    const spellIdx = (nm, id, school) => {
      const key = nm || ''
      let i = spellMap.get(key)
      if (i === undefined) {
        i = spellList.length
        spellMap.set(key, i)
        spellList.push(key)
        spellInfo.push({ id: id || 0, school: school || 0 })
        return i
      }
      const info = spellInfo[i]
      if (!info.id && id) info.id = id
      if (!info.school && school) info.school = school
      return i
    }
    const BASIC_CASTS = new Set(['attack', 'auto shot', 'shoot', 'throw', 'wand', 'melee'])
    // Index of a unit that casts or is interrupted: players, their pets (as owner), and
    // creatures already in the fight (or the pull's main enemy).
    const castUnitIdx = (guid, nm, friendly) => {
      if (!guid || emptyGuid(guid)) return null
      if (friendly) {
        const owner = friendlyUnit(guid, nm)?.guid
        return owner != null ? unitIdx.get(owner) ?? null : null
      }
      if (guid === primaryGuid || unitIdx.has(guid) || enemyNames.has(guid)) return creatureIdx(guid, nm)
      return null
    }

    const rEvents = []
    const tracks = {} // unitIdx -> [t, x, y, ...]
    const hpTracks = {} // unitIdx -> [t, curHp, maxHp, ...]

    const positionTarget = (e) => {
      const ig = e.ig
      if (!ig) return null
      if (isPlayerGuid(ig)) {
        if (unitIdx.has(ig)) return unitIdx.get(ig)
        const owner = ownerOf.get(ig)
        if (owner && unitIdx.has(owner)) return unitIdx.get(owner)
        return null
      }
      if (unitIdx.has(ig)) return unitIdx.get(ig)
      const owner = ownerOf.get(ig)
      if (owner && unitIdx.has(owner)) return unitIdx.get(owner)
      // A friendly pet that never acted in this fight: skip it instead of making it a creature.
      if (e.src === ig && e.srcFriendly) return null
      if (e.dst === ig && e.dstFriendly) return null
      const nm = e.src === ig ? e.srcName : e.dst === ig ? e.dstName : enemyNames.get(ig)
      return creatureIdx(ig, nm)
    }
    const pushTrack = (idx, tRel, px, py) => {
      if (px == null || py == null) return
      let tr = tracks[idx]
      if (!tr) {
        tr = []
        tracks[idx] = tr
      }
      const n = tr.length
      if (n >= 3 && tr[n - 2] === px && tr[n - 1] === py) return
      tr.push(tRel, px, py)
    }
    const pushHp = (idx, tRel, hp, mhp) => {
      if (hp == null || mhp == null) return
      let tr = hpTracks[idx]
      if (!tr) {
        tr = []
        hpTracks[idx] = tr
      }
      const n = tr.length
      if (n >= 3 && tr[n - 2] === hp && tr[n - 1] === mhp) return
      tr.push(tRel, hp, mhp)
    }

    for (const e of fe) {
      const tRel = e.t - start
      if (e.px != null && e.ig) {
        const idx = positionTarget(e)
        if (idx != null) {
          pushTrack(idx, tRel, e.px, e.py)
          pushHp(idx, tRel, e.hp, e.mhp)
        }
      }
      if (e.kind === 'dmg') {
        if (!e.src || !e.dst || e.src === e.dst) continue
        let s = null
        let d = null
        if (e.srcFriendly) {
          if (isPlayerGuid(e.dst) && !players.has(e.dst)) continue
          if (e.dstFriendly) continue
          s = friendlyUnit(e.src, e.srcName)?.guid
          s = s != null ? unitIdx.get(s) : null
          if (s == null) continue
          d = creatureIdx(e.dst, e.dstName)
        } else {
          if (!e.dstFriendly || !players.has(e.dst)) continue
          s = creatureIdx(e.src, e.srcName)
          d = unitIdx.get(e.dst)
          if (d == null) continue
        }
        const flags = (e.crit ? 1 : 0) | (e.periodic ? 2 : 0)
        rEvents.push([tRel, 0, s, d, e.amount, spellIdx(e.spellName, e.spellId, e.school), flags])
      } else if (e.kind === 'heal') {
        if (!e.srcFriendly || !e.dstFriendly || !players.has(e.dst) || e.amount <= 0) continue
        const owner = friendlyUnit(e.src, e.srcName)?.guid
        const s = owner != null ? unitIdx.get(owner) : null
        const d = unitIdx.get(e.dst)
        if (s == null || d == null) continue
        const flags = (e.crit ? 1 : 0) | (e.periodic ? 2 : 0)
        rEvents.push([tRel, 1, s, d, e.amount, spellIdx(e.spellName, e.spellId, e.school), flags])
      } else if (e.kind === 'cast') {
        // Cast icons: players, pets (on their owner) and enemies in the fight.
        if (!e.spellName || BASIC_CASTS.has(e.spellName.toLowerCase())) continue
        const s = castUnitIdx(e.src, e.srcName, e.srcFriendly)
        if (s == null) continue
        let d = -1
        if (e.dst && !emptyGuid(e.dst)) {
          if (e.dst === e.src) d = s
          else if (e.dstFriendly) d = castUnitIdx(e.dst, e.dstName, true) ?? -1
          else if (unitIdx.has(e.dst)) d = unitIdx.get(e.dst)
          else if (e.dst === primaryGuid) d = creatureIdx(e.dst, e.dstName)
        }
        rEvents.push([tRel, 4, s, d, 0, spellIdx(e.spellName, e.spellId, e.school), 0])
      }
    }
    // Cast starts (code 6): cast bars on the unit token and casting icons. The
    // cast time is worked out in the browser from the matching cast that went
    // off (or the game's spell data). After the loop above so every enemy in
    // the fight already has a unit.
    for (const e of cs) {
      if (!e.spellName || BASIC_CASTS.has(e.spellName.toLowerCase())) continue
      const s = castUnitIdx(e.src, e.srcName, e.srcFriendly)
      if (s == null) continue
      rEvents.push([e.t - start, 6, s, -1, 0, spellIdx(e.spellName, e.spellId, e.school), 0])
    }
    for (const e of xe) {
      if (e.kind !== 'interrupt') continue
      const s = castUnitIdx(e.src, e.srcName, e.srcFriendly)
      if (s == null) continue
      let d = null
      if (e.dstFriendly) d = castUnitIdx(e.dst, e.dstName, true)
      else if (e.dst) d = castUnitIdx(e.dst, e.dstName, false)
      if (d == null) continue
      rEvents.push([e.t - start, 5, s, d, 0, spellIdx(e.spellName, e.spellId, e.school), 0])
    }

    for (const d of rawDeaths) {
      const dead = unitIdx.get(d.guid)
      if (dead == null) continue
      let killerIdx = -1
      if (d.killerGuid) {
        if (d.killerFriendly) {
          const owner = friendlyUnit(d.killerGuid, d.killer)?.guid
          const idx = owner != null ? unitIdx.get(owner) : null
          if (idx != null) killerIdx = idx
        } else if (!isPlayerGuid(d.killerGuid)) {
          killerIdx = creatureIdx(d.killerGuid, d.killer)
        }
      }
      rEvents.push([d.t, 2, killerIdx, dead, 0, spellIdx(d.ability || ''), 1])
    }
    for (const d of enemyDeaths) {
      const dead = creatureIdx(d.guid, d.name)
      let killerIdx = -1
      if (d.killerGuid) {
        if (d.killerFriendly) {
          const owner = friendlyUnit(d.killerGuid, d.killerName)?.guid
          const idx = owner != null ? unitIdx.get(owner) : null
          if (idx != null) killerIdx = idx
        } else if (!isPlayerGuid(d.killerGuid)) {
          killerIdx = creatureIdx(d.killerGuid, d.killerName)
        }
      }
      rEvents.push([d.t, 2, killerIdx, dead, 0, spellIdx(d.ability || ''), 0])
    }

    rEvents.sort((a, b) => a[0] - b[0])

    const replay = {
      durationMs: dur,
      units,
      spells: spellList,
      spellInfo,
      events: rEvents,
      tracks,
      hpTracks,
      primaryGuid,
    }

    // Raw data for the Chronicle-compatible instance + event streams.
    const chronUnits = units.slice()
    const knownChronUnits = new Set(chronUnits.map((u) => u.guid))
    for (const [g, nm] of enemyNames) {
      if (!knownChronUnits.has(g)) {
        knownChronUnits.add(g)
        chronUnits.push({ guid: g, name: nm || 'Enemy', cls: 'Unknown', color: '#E0492F', kind: 'creature', pet: false, boss: g === primaryGuid })
      }
    }
    for (const d of enemyDeaths) {
      if (!knownChronUnits.has(d.guid)) {
        knownChronUnits.add(d.guid)
        chronUnits.push({ guid: d.guid, name: d.name || 'Enemy', cls: 'Unknown', color: '#E0492F', kind: 'creature', pet: false, boss: d.guid === primaryGuid })
      }
    }

    return {
      __chron: {
        id: 'f' + index,
        name,
        isBoss,
        status,
        start,
        end,
        mapId: zoneIdAt(start) || 0,
        units: chronUnits,
        ownerOf,
        unitNames,
        primaryGuid,
        players: [...players.values()].map((p) => ({ guid: p.guid, name: p.name })),
        fe,
        xe,
        cs,
        rawDeaths,
        enemyDeaths,
      },
      id: 'f' + index,
      index,
      name,
      subtitle,
      kind: isBoss ? 'boss' : 'trash',
      encounterId: seg.encounterId ?? null,
      startTime: start,
      durationMs: dur,
      zone: seg.zone || zoneAt(start) || 'Unknown',
      zoneId: zoneIdAt(start),
      status,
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
      damageTaken: takenRows,
      buffs: buffRows,
      interrupts,
      dispels,
      deaths: deathRows,
      casts: castRows,
      replay,
    }
  }

  const fights = []
  const chrons = []
  for (const seg of segments) {
    const fight = buildFight(seg, fights.length + 1)
    if (fight) {
      if (fight.__chron) chrons.push(fight.__chron)
      delete fight.__chron
      fights.push(fight)
    }
  }

  // ----------------------------------------------------------- report meta
  const playerList = [...players.values()].map((p) => ({
    guid: p.guid,
    name: p.name,
    cls: p.cls,
    color: p.color,
    spec: p.spec,
    ilvl: p.ilvl,
  }))

  const zoneCounts = new Map()
  for (const f of fights) zoneCounts.set(f.zone, (zoneCounts.get(f.zone) || 0) + f.durationMs)
  let topZone = 'Unknown'
  let topZoneMs = -1
  for (const [z, ms] of zoneCounts) {
    if (ms > topZoneMs) {
      topZoneMs = ms
      topZone = z
    }
  }

  const startTime = fights.length ? fights[0].startTime : null
  const endTime = fights.length ? fights[fights.length - 1].startTime + fights[fights.length - 1].durationMs : null
  const warnings = []
  if (headerBuild === null && buildVersion === null) warnings.push('No COMBAT_LOG_VERSION header found. The log may be cut or from another game version.')
  if (!advanced) warnings.push('Advanced Combat Logging was off for this log. Positions for the 3D replay and some event data are missing.')

  const report = {
    title: topZone,
    zone: topZone,
    build: buildVersion || headerBuild || null,
    advanced,
    startTime,
    endTime,
    durationMs: startTime != null ? endTime - startTime : 0,
    players: playerList,
    fights,
    warnings,
  }
  if (opts.chronicle !== false && chrons.length) {
    try {
      report.chronicle = buildChronicle(report, chrons, opts.instanceId || (opts.reportId ? String(opts.reportId) : 'log'))
    } catch (err) {
      report.chronicleError = String(err && err.message ? err.message : err)
    }
  }
  return report
}

export default parseLog
