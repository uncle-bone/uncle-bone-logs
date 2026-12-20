// WoW Forever spell data for /api/v1/wowdb/spell/:id.
// Reads the compact spell index (spell-index.json, built by scripts/build-spell-index.mjs)
// once per worker isolate and builds the WoWSpell JSON the frontend expects.

const SCHOOLS = [
  { value: 0, string: 'Physical' },
  { value: 1, string: 'Holy' },
  { value: 2, string: 'Fire' },
  { value: 3, string: 'Nature' },
  { value: 4, string: 'Frost' },
  { value: 16, string: 'Shadow' },
  { value: 64, string: 'Arcane' },
]

const POWERS = ['Mana', 'Rage', 'Focus', 'Energy', 'Happiness', 'Health']
const CLASS_SETS = ['Generic', 'Paladin', 'Hunter', 'Mage', 'Warrior', 'Warlock', 'Priest', 'Druid', 'Rogue', 'Shaman', 'Unknown', 'Item']

let indexPromise = null
let extraPromise = null

function assetJson(env, origin, file) {
  if (!env.ASSETS) return Promise.resolve(null)
  // Static assets only answer on the site's own origin.
  const base = origin || 'https://uncle-bone-logs-59oqis.freebuff.site'
  return env.ASSETS.fetch(new Request(new URL(file, base).toString()))
    .then((res) => (res.ok ? res.json() : null))
}

function loadIndex(env, origin) {
  if (!indexPromise) {
    indexPromise = assetJson(env, origin, '/spell-index.json').catch((err) => {
      indexPromise = null
      throw err
    })
  }
  return indexPromise
}

// WoW Forever custom spells are not in the Spell.dbc copy. They are stored as
// the full WoWSpell JSON returned by the live Chronicle API.
function loadExtra(env, origin) {
  if (!extraPromise) {
    extraPromise = assetJson(env, origin, '/extra-spells.json').catch(() => null)
  }
  return extraPromise
}

const mask = (mask, string) => ({ mask, string })
const zeroRadius = { ID: 0, Radius: 0, RadiusPerLevel: 0, RadiusMin: 0, RadiusMax: 0 }
const zeroEffect = () => [0, 1, 2].map(() => ({ value: 0, string: 'None' }))

function buildSpell(index, id) {
  const row = index.spells[String(id)]
  if (!row) return null
  const [
    name, subtext, iconId, castIdx, durIdx, rangeIdx, gcdMs, startRecCat,
    schoolIdx, spellLevel, baseLevel, maxLevel, powerType, manaCost, classSet, description,
  ] = row
  const iconName = index.icons[String(iconId)] || ''
  const iconOk = iconName && iconName !== 'Temp' ? iconName : ''
  const cast = index.casts[String(castIdx)] || [0, 0, 0]
  const dur = index.durs[String(durIdx)] || [0, 0, 0]
  const range = index.ranges[String(rangeIdx)] || [0, 0, 0, '']
  return {
    id: Number(id),
    name: { '0': name },
    subtext: { '0': subtext || '' },
    description: { '0': description || '' },
    aura_description: { '0': '' },
    spell_icon: { ID: iconOk ? iconId : 0, TextureFilename: iconOk },
    active_icon: { ID: 0, TextureFilename: '' },
    max_level: maxLevel,
    base_level: baseLevel,
    spell_level: spellLevel,
    category: { ID: 0, Flags: 0, UsesPerWeek: 0, Name: '', MaxCharges: 0, ChargeRecoveryTime: 0, TypeMask: 0 },
    max_target_level: 0,
    school: SCHOOLS[schoolIdx] || SCHOOLS[0],
    spell_priority: 0,
    stance_bar_order: 0,
    proc_type_mask: mask(0, ''),
    proc_flags: mask(0, 'None'),
    proc_chance: 0,
    proc_charges: 0,
    speed: 0,
    dispel_type: { value: 0, string: 'None' },
    aura_interrupt_flags: mask(0, 'AuraInterruptFlags(0)'),
    modal_next_spell: 0,
    interrupt_flags: mask(0, 'InterruptFlags(0)'),
    cumulative_aura: 0,
    mechanic: { value: 0, string: 'None' },
    defense_type: { value: 0, string: 'None' },
    caster_aura_state: { value: 0, string: 'None' },
    target_aura_state: { value: 0, string: 'None' },
    max_targets: 0,
    target_creature_type: mask(0, 'TargetCreatureType(0)'),
    requires_spell_focus: { ID: 0, Name: '' },
    power_type: { value: powerType, string: POWERS[powerType] || 'None' },
    mana_cost: manaCost,
    mana_cost_pct: 0,
    mana_cost_per_level: 0,
    mana_per_second: 0,
    reagent: [0, 0, 0, 0, 0, 0, 0, 0],
    reagent_count: [0, 0, 0, 0, 0, 0, 0, 0],
    casting_time: { ID: castIdx, Base: cast[0], PerLevel: cast[1], Minimum: cast[2] },
    recovery_time: 0,
    start_recovery_category: startRecCat,
    start_recovery_time: Math.max(0, gcdMs || 0) * 1e6,
    category_recovery_time: 0,
    range: { ID: rangeIdx, RangeMin: range[0], RangeMax: range[1], Flags: range[2], Name: range[3] },
    duration: { ID: durIdx, Duration: dur[0], DurationPerLevel: dur[1], MaxDuration: dur[2] },
    attributes: { blocks: [0, 0, 0, 0, 0, 0, 0, 0, 0], string: '' },
    targets: mask(0, 'TargetFlags(0)'),
    spell_class_set: { value: classSet, string: CLASS_SETS[classSet] || '' },
    spell_class_mask: 0,
    equipped_item_inv_types: mask(0, 'EquippedItemInvTypes(0)'),
    equipped_item_class: { value: -1, string: 'EquippedItemClass(-1)' },
    equipped_item_subclass: 0,
    prevention_type: { value: 0, string: 'None' },
    effect: zeroEffect(),
    effect_die_sides: [0, 0, 0],
    effect_real_points_per_level: [0, 0, 0],
    effect_base_points: [0, 0, 0],
    effect_mechanic: [0, 0, 0],
    effect_radius: [zeroRadius, zeroRadius, zeroRadius],
    effect_aura: zeroEffect(),
    effect_aura_period: [0, 0, 0],
    effect_amplitude: [0, 0, 0],
    effect_chain_targets: [0, 0, 0],
    effect_item_type: [0, 0, 0],
    effect_misc_value: [0, 0, 0],
    effect_trigger_spell: [0, 0, 0],
    effect_points_per_combo: [0, 0, 0],
    effect_base_dice: [0, 0, 0],
    effect_dice_per_level: [0, 0, 0],
    effect_chain_amplitude: [0, 0, 0],
    implicit_target_a: zeroEffect(),
    implicit_target_b: zeroEffect(),
    effects: [],
    powers: [],
    totems_id: 0,
    totem: [],
    cast_ui: 0,
    required_aura_vision: 0,
    min_faction_id: 0,
    min_reputation: 0,
    spell_visual_id: [],
    damage_type: 0,
    attack_outcome: 0,
  }
}

export async function getSpell(env, id, origin) {
  const n = Number(id)
  if (!Number.isInteger(n) || n <= 0) return null
  const index = await loadIndex(env, origin)
  const spell = index ? buildSpell(index, n) : null
  const extra = await loadExtra(env, origin)
  const custom = extra && extra[String(n)] ? extra[String(n)] : null
  // Spells in the index with the placeholder "Temp" icon take the icon (and
  // description, if the index has none) from extra-spells.json when present.
  if (spell && spell.spell_icon.TextureFilename) return spell
  if (spell && custom) {
    return {
      ...spell,
      spell_icon: custom.spell_icon || spell.spell_icon,
      subtext: custom.subtext && custom.subtext['0'] ? custom.subtext : spell.subtext,
      description: custom.description && custom.description['0'] ? custom.description : spell.description,
      start_recovery_time: custom.start_recovery_time || spell.start_recovery_time,
    }
  }
  return spell || custom
}
