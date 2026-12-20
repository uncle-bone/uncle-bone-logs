// Protobuf wire encoder for Chronicle's event streams (chronicle.proto, main branch).
// Pure JS: runs in the Cloudflare Worker, Node and the browser. No dependencies.

const te = new TextEncoder()

function varintBytes(n) {
  let v = typeof n === 'bigint' ? n : BigInt(Math.max(0, Math.trunc(Number(n) || 0)))
  const out = []
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  out.push(Number(v))
  return out
}

class W {
  constructor() {
    this.b = []
  }
  tag(field, wire) {
    this.b.push(...varintBytes((field << 3) | wire))
  }
  u(field, value) {
    if (value == null) return this
    this.tag(field, 0)
    this.b.push(...varintBytes(value))
    return this
  }
  // int32/int64 with possible negative values (two's complement 64-bit varint)
  i(field, value) {
    if (value == null) return this
    const n = Math.trunc(Number(value) || 0)
    this.tag(field, 0)
    if (n < 0) {
      let v = BigInt.asUintN(64, BigInt(n))
      this.b.push(...varintBytes(v))
    } else {
      this.b.push(...varintBytes(n))
    }
    return this
  }
  bool(field, value) {
    if (value == null) return this
    this.tag(field, 0)
    this.b.push(value ? 1 : 0)
    return this
  }
  dbl(field, value) {
    if (value == null || !Number.isFinite(value)) return this
    this.tag(field, 1)
    const buf = new ArrayBuffer(8)
    new DataView(buf).setFloat64(0, value, true)
    this.b.push(...new Uint8Array(buf))
    return this
  }
  str(field, value) {
    if (value == null) return this
    const s = String(value)
    if (!s) return this
    this.tag(field, 2)
    const bytes = te.encode(s)
    this.b.push(...varintBytes(bytes.length))
    for (let k = 0; k < bytes.length; k++) this.b.push(bytes[k])
    return this
  }
  bytes(field, value) {
    if (value == null) return this
    this.tag(field, 2)
    this.b.push(...varintBytes(value.length))
    for (let k = 0; k < value.length; k++) this.b.push(value[k])
    return this
  }
  end() {
    return new Uint8Array(this.b)
  }
}

// School enum in chronicle.proto: Unknown=0, None=1, Physical=2, Holy=3, Fire=4, Nature=5, Frost=6, Shadow=7, Arcane=8.
// WoW school bitmask bits: 1 physical, 2 holy, 4 fire, 8 nature, 16 frost, 32 shadow, 64 arcane.
export function schoolsFromMask(mask) {
  const out = []
  const n = Number(mask) || 0
  if (n & 1) out.push(2)
  if (n & 2) out.push(3)
  if (n & 4) out.push(4)
  if (n & 8) out.push(5)
  if (n & 16) out.push(6)
  if (n & 32) out.push(7)
  if (n & 64) out.push(8)
  return out
}

export function primarySchool(mask) {
  const s = schoolsFromMask(mask)
  return s.length ? s[0] : 0
}

// HitType bitmask constants (Chronicle hittype.go).
export const HIT = {
  OffHand: 0x1,
  Hit: 0x2,
  Crit: 0x4,
  PartialResist: 0x8,
  FullResist: 0x10,
  Miss: 0x20,
  PartialAbsorb: 0x40,
  FullAbsorb: 0x80,
  Glancing: 0x100,
  Crushing: 0x200,
  Evade: 0x400,
  Dodge: 0x800,
  Parry: 0x1000,
  Immune: 0x2000,
  Environment: 0x4000,
  Deflect: 0x8000,
  Interrupt: 0x10000,
  PartialBlock: 0x20000,
  FullBlock: 0x40000,
  Split: 0x80000,
  Reflect: 0x100000,
  Periodic: 0x200000,
  MainHand: 0x400000,
}

function encMeta(meta) {
  const w = new W()
  w.i(1, meta.index)
  w.i(2, meta.offsetMilli)
  if (meta.isSynthetic) w.bool(4, true)
  return w.end()
}

function encSpellData(spell) {
  if (!spell) return null
  const w = new W()
  w.i(1, spell.id || 0)
  w.str(2, spell.name || '')
  if (spell.attackOutcome) w.u(3, spell.attackOutcome)
  return w.end()
}

function encSpell(spell) {
  if (!spell) return null
  const w = new W()
  w.str(1, spell.name || '')
  w.i(2, spell.id || 0)
  return w.end()
}

// Per-stream message encoders. Each returns Uint8Array (not length-delimited).
export const encoders = {
  damage(ev) {
    const w = new W()
    if (ev.meta) w.bytes(1, encMeta(ev.meta))
    if (ev.caster && ev.caster !== '0x0000000000000000') w.str(3, ev.caster)
    w.str(4, ev.sourceName || '')
    w.str(5, ev.target || '')
    w.u(6, ev.hitType || 0)
    w.i(7, ev.amount || 0)
    w.u(8, ev.school || 0)
    const sd = encSpellData(ev.spellData)
    if (sd) w.bytes(10, sd)
    if (ev.overkill) w.i(11, ev.overkill)
    for (const s of ev.schools || []) w.u(12, s)
    return w.end()
  },
  heal(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(3, ev.caster || '')
    w.str(4, ev.target || '')
    w.str(5, ev.sourceName || '')
    w.i(6, ev.amount || 0)
    w.u(7, ev.hitType || 0)
    const sd = encSpellData(ev.spellData)
    if (sd) w.bytes(8, sd)
    w.u(9, ev.school || 0)
    w.i(10, ev.overheal || 0)
    w.i(11, ev.absorbed || 0)
    for (const s of ev.schools || []) w.u(12, s)
    return w.end()
  },
  cast(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.caster || '')
    w.u(3, ev.action || 1)
    if (ev.target && ev.target !== '0x0000000000000000') w.str(4, ev.target)
    const sp = encSpell(ev.spell)
    if (sp) w.bytes(5, sp)
    return w.end()
  },
  spell_go(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    const sd = encSpellData(ev.spellData)
    if (sd) w.bytes(3, sd)
    w.str(4, ev.caster || '')
    if (ev.target && ev.target !== '0x0000000000000000') w.str(5, ev.target)
    w.i(6, ev.numHits || 1)
    w.i(7, ev.numMisses || 0)
    return w.end()
  },
  spell_start(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    const sd = encSpellData(ev.spellData)
    if (sd) w.bytes(3, sd)
    w.str(4, ev.caster || '')
    if (ev.target && ev.target !== '0x0000000000000000') w.str(5, ev.target)
    w.i(6, ev.castFlags || 0)
    w.i(7, ev.castTimeMilli || 0)
    w.i(8, ev.channelTimeMilli || 0)
    w.i(9, ev.spellType || 0)
    return w.end()
  },
  aura(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.target || '')
    w.str(3, ev.spellName || '')
    w.i(4, ev.currentAmount || 1)
    w.u(5, ev.application || 0)
    w.u(6, ev.state || 0)
    const sd = encSpellData(ev.spellData)
    if (sd) w.bytes(7, sd)
    if (ev.isBuff) w.bool(8, true)
    if (ev.caster && ev.caster !== '0x0000000000000000') w.str(9, ev.caster)
    if (ev.transition) w.u(10, ev.transition)
    return w.end()
  },
  slain(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.target || '')
    if (ev.caster && ev.caster !== '0x0000000000000000') w.str(3, ev.caster)
    if (ev.attribution) w.bytes(4, encoders.damage(ev.attribution))
    return w.end()
  },
  interrupt(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.caster || '')
    w.str(3, ev.target || '')
    w.str(4, ev.spellName || '')
    if (ev.extraSpellId) w.i(5, ev.extraSpellId)
    w.u(6, ev.extraSchool || 0)
    for (const s of ev.extraSchools || []) w.u(7, s)
    return w.end()
  },
  dispel(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.caster || '')
    w.str(3, ev.target || '')
    const sd = encSpellData(ev.spellData)
    if (sd) w.bytes(4, sd)
    if (ev.dispelType) w.u(5, ev.dispelType)
    return w.end()
  },
  unit_position(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.unit || '')
    w.dbl(3, ev.x)
    w.dbl(4, ev.y)
    w.i(5, ev.mapId || 0)
    if (ev.facing != null) w.dbl(6, ev.facing)
    if (ev.z != null) w.dbl(7, ev.z)
    if (ev.floor != null) w.i(8, ev.floor)
    return w.end()
  },
  unit_resources(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.unit || '')
    w.i(3, ev.currentHealth || 0)
    w.i(4, ev.maximumHealth || 0)
    if (ev.absorb) w.i(5, ev.absorb)
    if (ev.powerType) w.str(6, ev.powerType)
    if (ev.currentPower) w.i(7, ev.currentPower)
    if (ev.maximumPower) w.i(8, ev.maximumPower)
    if (ev.attackPower) w.i(9, ev.attackPower)
    if (ev.spellPower) w.i(10, ev.spellPower)
    if (ev.armor) w.i(11, ev.armor)
    if (ev.unitLevel != null) w.i(12, ev.unitLevel)
    if (ev.averageItemLevel != null) w.i(13, ev.averageItemLevel)
    return w.end()
  },
  resurrection(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.source || '')
    w.str(3, ev.target || '')
    const sp = encSpell(ev.spell)
    if (sp) w.bytes(4, sp)
    return w.end()
  },
  unit_classification(ev) {
    const w = new W()
    w.bytes(1, encMeta(ev.meta))
    w.str(2, ev.target || '')
    w.i(3, ev.unitType || 0)
    w.i(4, ev.affiliation || 0)
    if (ev.owner) w.str(5, ev.owner)
    if (ev.controller) w.str(6, ev.controller)
    if (ev.spellId) w.i(7, ev.spellId)
    return w.end()
  },
}

/**
 * Builds the Chronicle stream payload for one stream type.
 * `encounters` is a list of { encounterID, firstTimestamp, messages: Array<{tAbs, event}> }.
 * Messages are sorted by index inside each encounter list (already in index order).
 */
export function buildStreamBytes(buckets) {
  // buckets: [{ encounterID, firstTimestamp, msgs: Uint8Array[] (in index order) }]
  const parts = []
  let total = 0
  const push = (arr) => {
    parts.push(arr)
    total += arr.length
  }
  for (const b of buckets) {
    if (!b.msgs.length) continue
    const idBytes = te.encode(b.encounterID)
    push(new Uint8Array(varintBytes(idBytes.length)))
    push(idBytes)
    push(new Uint8Array(varintBytes(b.firstTimestamp)))
    push(new Uint8Array(varintBytes(b.msgs.length)))
    let dataLen = 0
    const delimited = []
    for (const msg of b.msgs) {
      const prefix = new Uint8Array(varintBytes(msg.length))
      delimited.push(prefix, msg)
      dataLen += prefix.length + msg.length
    }
    push(new Uint8Array(varintBytes(dataLen)))
    for (const d of delimited) push(d)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

export async function gzipBytes(bytes) {
  const cs = new CompressionStream('gzip')
  const stream = new Blob([bytes]).stream().pipeThrough(cs)
  const buf = await new Response(stream).arrayBuffer()
  return new Uint8Array(buf)
}

export async function gunzipBytes(bytes) {
  const ds = new DecompressionStream('gzip')
  const stream = new Blob([bytes]).stream().pipeThrough(ds)
  const buf = await new Response(stream).arrayBuffer()
  return new Uint8Array(buf)
}
