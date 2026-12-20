// Builds app/chronicle/public/spell-index.json from the game data copy in this repo
// (permission: PERMISSIONS.md):
//   chronicle-1.0.0/assets/vanillaplus/Spell.dbc
//   chronicle-1.0.0/database/gamedb/chrondbc/dbcmem/vanillaplus/{spellicons,casttimes,spellduration,spellrange}.go
// Spell.dbc layout (173 fields per record, 1.12 / Forever):
//   0 id, 1 school, 6..14 attributes, 18 cast time index, 27 max level, 28 spell level,
//   29 base level, 30 duration index, 31 power type, 32 mana cost, 36 range index,
//   117 icon id, 120 name, 129 rank, 138 description, 157 start recovery category,
//   158 start recovery time (GCD, ms), 160 spell class set.
// Output shape: { icons, casts, durs, ranges, spells } where each spell is
//   [name, subtext, iconId, castIdx, durIdx, rangeIdx, gcdMs, startRecCat,
//    school, spellLevel, baseLevel, maxLevel, powerType, manaCost, classSet, description]
// Usage: node scripts/build-spell-index.mjs
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const DB = path.join(ROOT, 'chronicle-1.0.0', 'database', 'gamedb', 'chrondbc', 'dbcmem', 'vanillaplus')
const DBC = path.join(ROOT, 'chronicle-1.0.0', 'assets', 'vanillaplus', 'Spell.dbc')
const OUT = path.join(ROOT, 'app', 'chronicle', 'public', 'spell-index.json')

const buf = fs.readFileSync(DBC)
if (buf.toString('latin1', 0, 4) !== 'WDBC') throw new Error('not a WDBC file: ' + DBC)
const records = buf.readUInt32LE(4)
const fields = buf.readUInt32LE(8)
const recSize = buf.readUInt32LE(12)
const recStart = 20
const strStart = recStart + records * recSize
if (fields < 161) throw new Error(`unexpected Spell.dbc field count: ${fields}`)
const at = (r, i) => buf.readUInt32LE(recStart + r * recSize + i * 4)
const str = (ref) => {
  if (!ref) return ''
  const off = strStart + ref
  if (off < strStart || off >= buf.length) return ''
  const end = buf.indexOf(0, off)
  return buf.toString('utf8', off, end < 0 ? buf.length : end)
}

const icons = {}
for (const m of fs.readFileSync(path.join(DB, 'spellicons.go'), 'utf8').matchAll(/(\d+): \{ID: \d+, TextureFilename: "([^"]+)"\}/g)) {
  icons[m[1]] = m[2]
}
const casts = {}
for (const m of fs.readFileSync(path.join(DB, 'casttimes.go'), 'utf8').matchAll(/(\d+): \{ID: \d+, Base: (-?\d+), PerLevel: (-?\d+), Minimum: (-?\d+)\}/g)) {
  casts[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4])]
}
const durs = {}
for (const m of fs.readFileSync(path.join(DB, 'spellduration.go'), 'utf8').matchAll(/(\d+): \{ID: \d+, Duration: (-?\d+), DurationPerLevel: (-?\d+), MaxDuration: (-?\d+)\}/g)) {
  durs[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4])]
}
const ranges = {}
for (const m of fs.readFileSync(path.join(DB, 'spellrange.go'), 'utf8').matchAll(/(\d+): \{ID: \d+, RangeMin: (-?\d+), RangeMax: (-?\d+), Flags: (-?\d+), Name: "([^"]*)"\}/g)) {
  ranges[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4]), m[5]]
}

const spells = {}
let kept = 0
for (let r = 0; r < records; r++) {
  const id = at(r, 0)
  if (!id) continue
  const name = str(at(r, 120))
  if (!name) continue
  const desc = str(at(r, 138))
  spells[id] = [
    name,
    str(at(r, 129)),
    at(r, 117),
    at(r, 18),
    at(r, 30),
    at(r, 36),
    at(r, 158),
    at(r, 157),
    at(r, 1),
    at(r, 28),
    at(r, 29),
    at(r, 27),
    at(r, 31),
    at(r, 32),
    at(r, 160),
    // Tooltip placeholders need effect data; only keep plain descriptions.
    desc.includes('$') ? '' : desc,
  ]
  kept++
}

const out = { icons, casts, durs, ranges, spells }
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(out))
console.log(`spell-index.json: ${kept} spells, ${(fs.statSync(OUT).size / 1024 / 1024).toFixed(2)} MB`)
