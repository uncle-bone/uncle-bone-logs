// Canonical WoW Forever instance table: map id -> name, type, raid size.
// Names match what Chronicle / Warcraft Logs call each instance.
// category: 'dungeon' (5-player) or 'raid'.

const DUNGEONS = [
  [33, 'Shadowfang Keep'],
  [34, 'The Stockade'],
  [36, 'Deadmines'],
  [43, 'Wailing Caverns'],
  [47, 'Razorfen Kraul'],
  [48, 'Blackfathom Deeps'],
  [70, 'Uldaman'],
  [90, 'Gnomeregan'],
  [109, 'Sunken Temple'],
  [129, 'Razorfen Downs'],
  [189, 'Scarlet Monastery'],
  [209, 'Zul\'Farrak'],
  [229, 'Blackrock Spire'],
  [230, 'Blackrock Depths'],
  [289, 'Scholomance'],
  [329, 'Stratholme'],
  [349, 'Maraudon'],
  [389, 'Ragefire Chasm'],
  [429, 'Dire Maul'],
  [2959, 'City of Dalaran'],
  [2970, 'The Drowned City'],
  [2974, 'Blackmaw Hold'],
  [2994, 'Alcaz Prison'],
  [2997, 'Darkspear Islands'],
  [2998, 'Excavation Site: Wetlands'],
  [2999, 'Ruins of Lordaeron'],
  [3001, 'The Shaper\'s Terrace'],
  [3039, 'Krol\'dok Stronghold'],
  [3065, 'The Hall of Thanes'],
]

const RAIDS = [
  [249, 'Onyxia\'s Lair', 40],
  [309, 'Zul\'Gurub', 20],
  [409, 'Molten Core', 40],
  [469, 'Blackwing Lair', 40],
  [509, 'Ruins of Ahn\'Qiraj', 20],
  [531, 'Temple of Ahn\'Qiraj', 40],
  [533, 'Naxxramas', 40],
  [2981, 'Hyjal Summit', 40],
  [3052, 'The Barrow Deeps', 20],
]

// Older names and zone names that map to a canonical instance name.
const ALIASES = {
  'dalaran': 'City of Dalaran',
  'deadmines': 'Deadmines',
  'the deadmines': 'Deadmines',
  'shadowfang keep': 'Shadowfang Keep',
  'blackrock depths': 'Blackrock Depths',
  'blackrock spire': 'Blackrock Spire',
  'onyxia': 'Onyxia\'s Lair',
  'onyxias lair': 'Onyxia\'s Lair',
  'molten core': 'Molten Core',
  'blackwing lair': 'Blackwing Lair',
  'zulgurub': 'Zul\'Gurub',
  'zul gurub': 'Zul\'Gurub',
  'ruins of ahnqiraj': 'Ruins of Ahn\'Qiraj',
  'ruins of ahn qiraj': 'Ruins of Ahn\'Qiraj',
  'temple of ahnqiraj': 'Temple of Ahn\'Qiraj',
  'temple of ahn qiraj': 'Temple of Ahn\'Qiraj',
  'naxxramas': 'Naxxramas',
  'hyjal summit': 'Hyjal Summit',
  'the barrow deeps': 'The Barrow Deeps',
  'barrow deeps': 'The Barrow Deeps',
  'the drowned city': 'The Drowned City',
  'excavation site wetlands': 'Excavation Site: Wetlands',
  'kroldok stronghold': 'Krol\'dok Stronghold',
  'blackmaw hold': 'Blackmaw Hold',
  'alcaz prison': 'Alcaz Prison',
  'darkspear islands': 'Darkspear Islands',
  'the shapers terrace': 'The Shaper\'s Terrace',
  'the hall of thanes': 'The Hall of Thanes',
  'ruins of lordaeron': 'Ruins of Lordaeron',
  'the stockade': 'The Stockade',
  'stormwind stockade': 'The Stockade',
  'wailing caverns': 'Wailing Caverns',
  'razorfen kraul': 'Razorfen Kraul',
  'razorfen downs': 'Razorfen Downs',
  'blackfathom deeps': 'Blackfathom Deeps',
  'gnomeregan': 'Gnomeregan',
  'scarlet monastery': 'Scarlet Monastery',
  'zulfarrak': 'Zul\'Farrak',
  'zul farrak': 'Zul\'Farrak',
  'scholomance': 'Scholomance',
  'stratholme': 'Stratholme',
  'maraudon': 'Maraudon',
  'ragefire chasm': 'Ragefire Chasm',
  'dire maul': 'Dire Maul',
  'sunken temple': 'Sunken Temple',
  'temple of atal\'hakkar': 'Sunken Temple',
  'uldaman': 'Uldaman',
}

const BY_ID = new Map()
for (const [id, name] of DUNGEONS) BY_ID.set(id, { mapId: id, name, category: 'dungeon', maxPlayers: 5 })
for (const [id, name, maxPlayers] of RAIDS) BY_ID.set(id, { mapId: id, name, category: 'raid', maxPlayers })

const BY_NAME = new Map()
for (const info of BY_ID.values()) BY_NAME.set(info.name.toLowerCase(), info)

export function mapInfo(mapId) {
  return BY_ID.get(Number(mapId)) || null
}

export function canonicalName(name, mapId) {
  const byMap = mapInfo(mapId)
  if (byMap) return byMap.name
  const raw = String(name || '').trim()
  if (!raw) return ''
  return nameInfo(raw)?.name || raw
}

/** Finds an instance by name. A missing or extra leading "The" still matches. */
export function nameInfo(name) {
  const key = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!key) return null
  const canonical = (ALIASES[key] || key).toLowerCase()
  return (
    BY_NAME.get(canonical) ||
    (canonical.startsWith('the ') ? BY_NAME.get(canonical.slice(4)) : BY_NAME.get('the ' + canonical)) ||
    null
  )
}

/** SupportedInstance[] for /api/v1/raidlogs/supported (category drives the Raids / Dungeons filter). */
export function supportedInstances() {
  return [...BY_ID.values()]
    .map((i) => ({ name: i.name, category: i.category }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
