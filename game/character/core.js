'use strict';

// =============================================================
// EMBER AND ASH — CHARACTER
// Handles creation phases, stat calculation, XP, leveling,
// free point allocation, and resource recalculation.
// No AI calls. No database calls. Pure game logic.
// =============================================================

const {
  BACKGROUNDS,
  MAGICAL_BACKGROUNDS,
  REGIONS,
  STARTING_ENVIRONMENTS,
  GEAR_QUALITIES,
  STARTING_GEAR,
  STARTING_SPELLS,
  MAX_LEVEL,
  CLASS_LEVEL_XP,
  PROF_LEVEL_XP,
  CLASSES,
  PROFESSIONS,
  BUILD_MODS,
  BUILD_KEYWORDS,
  AGE_BANDS,
  NSFW_KEYWORDS,
  BACKGROUND_KEYWORDS,
  FREEFORM_SKILL_CONFIG,
} = require('../constants');

const {
  clampResources,
  isInCreation
} = require('../state');

const {
  detectCraftingIntent,
  buildCraftedGearItem
} = require('./crafting');

const {
  parseCustomStartingGear
} = require('./custom-gear');

const {
  spendFreePoint: spendFreePointHelper,
  getHPLabel,
  getStaminaLabel,
  getReputationLabel,
  buildCharacterPanelData: buildCharacterPanelDataHelper
} = require('./panel-and-points');


// =============================================
// XP & LEVELING
// =============================================
// There is no final level — see ./xp.js for the unbounded curve. Levels
// 1–100 cost exactly what they always did; beyond that each level costs
// dramatically more. XP values may be decimal strings at very high levels.
const XP = require('./xp');
const getXPForLevel   = XP.getXPForLevel;
const getPlayerLevel  = XP.getPlayerLevel;
const getXPToNextLevel = XP.getXPToNextLevel;

/**
 * Single entry point for awarding character XP (kills, quests, etc.).
 * Handles level-ups: free points + resource recalculation.
 * Returns a levelUp event object or null.
 */
function grantXP(state, amount, { classXP = false } = {}) {
  const gain = Math.max(0, Math.floor(amount || 0));
  if (gain <= 0) return null;
  const prevLevel = getPlayerLevel(state.totalXP || 0);
  state.totalXP   = XP.addXP(state.totalXP || 0, gain);
  if (classXP) state.classXP = Math.min(Number.MAX_SAFE_INTEGER, (state.classXP || 0) + gain);
  const newLevel  = getPlayerLevel(state.totalXP);
  if (newLevel <= prevLevel) return null;
  const pts        = newLevel - prevLevel;
  state.freePoints = (state.freePoints || 0) + pts;
  recalculateResources(state);
  // A level-up is a second wind: top up a share of the new maximums.
  state.hp      = Math.min(state.maxHp,      state.hp      + Math.ceil(state.maxHp * 0.25));
  state.stamina = Math.min(state.maxStamina, state.stamina + Math.ceil(state.maxStamina * 0.25));
  return { type: 'levelUp', prevLevel, newLevel, freePointsAwarded: pts };
}

/**
 * Base stats plus stat mods from equipped, usable gear.
 * Gear mods are never written into state.stats, so equipping and
 * unequipping can't permanently inflate or drain attributes.
 */
function getEffectiveStats(state) {
  const stats = { ...(state.stats || {}) };
  const level = getPlayerLevel(state.totalXP || 0);
  // Age shapes the body and mind (youth grows, age trades vigour for wisdom).
  if (state.character && typeof state.character.bodyAge === 'number') {
    for (const [stat, val] of Object.entries(require('../chronicle').ageModifiers(state))) {
      stats[stat] = Math.max(1, (stats[stat] || 0) + val);
    }
  }
  for (const slot of ['weapon', 'armor']) {
    const item = state.gear && state.gear[slot];
    if (!item || !item.statMods || level < (item.levelReq || 1)) continue;
    for (const [stat, val] of Object.entries(item.statMods)) {
      stats[stat] = (stats[stat] || 0) + (Number(val) || 0);
    }
  }
  return stats;
}

function getProfessionLevel(profXP) {
  if (!profXP || profXP <= 0) return 1;
  for (let i = PROF_LEVEL_XP.length - 1; i >= 1; i--) {
    if (profXP >= PROF_LEVEL_XP[i]) return i;
  }
  return 1;
}


// =============================================
// RESOURCE CALCULATION
// Always derive max values from current stats + level.
// Call recalculateResources any time stats or level changes.
// =============================================
function calculateMaxHP(vit, level) {
  // With base-10 stats, halved coefficient keeps HP in a similar range to old base-5 system
  return vit * 5 + level * 3;
}

// Mana comes from whichever mind the caster draws on: study (INT),
// faith (WIS) or force of personality (CHA). Wizards and clerics are
// unchanged; warlocks, sorcerers and bards (CHA casters) no longer run dry.
function calculateMaxMana(int_, wis, level, cha = 0) {
  const best = Math.max(int_, wis, cha);
  const rest = int_ + wis + cha - best;
  return Math.max(int_ * 3 + wis * 2, best * 3 + Math.round(rest * 0.6)) + level * 2;
}

function calculateMaxStamina(vit, dex, level) {
  return vit * 3 + dex * 2 + level * 2;
}

function recalculateResources(state) {
  const s     = getEffectiveStats(state);
  const level = getPlayerLevel(state.totalXP || 0);

  // Some trades harden the body (woodsman).
  const newMaxHp      = Math.round(calculateMaxHP(s.vit, level) * require('../profession-perks').combatMods(state, null).hp);
  const newMaxMana    = calculateMaxMana(s.int, s.wis, level, s.cha);
  const newMaxStamina = calculateMaxStamina(s.vit, s.dex, level);

  // Scale current values proportionally if max changed
  if (state.maxHp > 0) {
    state.hp = Math.round((state.hp / state.maxHp) * newMaxHp);
  }
  if (state.maxMana > 0) {
    state.mana = Math.round((state.mana / state.maxMana) * newMaxMana);
  }
  if (state.maxStamina > 0) {
    state.stamina = Math.round((state.stamina / state.maxStamina) * newMaxStamina);
  }

  state.maxHp      = newMaxHp;
  state.maxMana    = newMaxMana;
  state.maxStamina = newMaxStamina;

  return clampResources(state);
}


// =============================================
// PHYSICAL / NSFW DETECTION UTILITIES
// =============================================

/**
 * Detects a build type from free-form description text.
 * When multiple build keywords match, returns the most extreme (highest str mod).
 * Defaults to 'average' if nothing detected.
 */
function detectBuild(text) {
  const t       = text.toLowerCase();
  let   matches = [];

  for (const [keyword, buildKey] of Object.entries(BUILD_KEYWORDS)) {
    if (t.includes(keyword)) matches.push(buildKey);
  }

  if (matches.length === 0) return 'average';
  if (matches.length === 1) return matches[0];

  // Multiple matches: prefer highest absolute str modifier (most extreme build)
  return matches.reduce((best, key) => {
    const bestMod = Math.abs((BUILD_MODS[best] || BUILD_MODS.average).str);
    const thisMod = Math.abs((BUILD_MODS[key]  || BUILD_MODS.average).str);
    return thisMod > bestMod ? key : best;
  }, matches[0]);
}

/**
 * Checks whether a description contains NSFW content.
 * Returns true if any trigger keyword is found.
 * The caller is responsible for setting state.nsfwEnabled.
 */
function detectNSFW(text) {
  const t = text.toLowerCase();
  return NSFW_KEYWORDS.some(kw => t.includes(kw));
}

/**
 * Tries to match free-form background text to a known background key.
 * Checks BACKGROUND_KEYWORDS phrases in order of specificity (longer phrases win).
 * Returns a background key string or null if no match.
 */
function detectBackgroundFreeform(text, availableKeys) {
  const t = text.toLowerCase();

  // Sort categories by longest phrase first to prefer specific matches
  const entries = Object.entries(BACKGROUND_KEYWORDS);

  for (const [bgKey, phrases] of entries) {
    if (availableKeys && !availableKeys.includes(bgKey)) continue;
    // Sort phrases longest-first within each category
    const sorted = [...phrases].sort((a, b) => b.length - a.length);
    for (const phrase of sorted) {
      if (t.includes(phrase)) return bgKey;
    }
  }
  return null;
}

function normalizeSentence(text, ending = '.') {
  return String(text || '').trim().replace(/[.!?]+$/g, '') + ending;
}


// =============================================
// STAT CALCULATION FROM BACKGROUND + AGE + BUILD
// Design intent: a neutral adult at prime age with average
// build starts at 10 in every stat. Backgrounds, age, and
// build shift from that baseline.
// =============================================
function calculateStats(age, backgroundKey, buildKey) {
  const base   = 10;  // neutral, prime-age, average-build person = 10 across the board
  const bg     = BACKGROUNDS[backgroundKey];
  const build  = BUILD_MODS[buildKey || 'average'] || BUILD_MODS.average;
  const statKeys = ['str', 'dex', 'vit', 'int', 'wis', 'cha'];
  const stats  = {};

  // 1. Base + background mods
  statKeys.forEach(s => {
    stats[s] = base + (bg.mods[s] || 0);
  });

  // 2. Age band modifiers
  const ageBand = AGE_BANDS.find(b => age >= b.min && age <= b.max) || AGE_BANDS[1]; // default Prime
  const ageMods = (ageBand && ageBand.mods) ? ageBand.mods : {};
  statKeys.forEach(s => {
    stats[s] += (ageMods[s] || 0);
  });

  // 3. Build modifiers
  statKeys.forEach(s => {
    stats[s] += (build[s] || 0);
  });

  // Floor at 1 — no stat can reach zero
  statKeys.forEach(s => { if (stats[s] < 1) stats[s] = 1; });

  return stats;
}


// =============================================
// BACKGROUND FILTERING
// Returns all backgrounds (regular + magical) valid for given age/gender.
// =============================================
function getAvailableBackgrounds(age, gender) {
  const allBackgrounds = { ...BACKGROUNDS };
  return Object.entries(allBackgrounds).filter(([, bg]) => {
    if (bg.minAge !== null && age < bg.minAge) return false;
    if (bg.maxAge !== null && age > bg.maxAge) return false;
    if (bg.genderReq !== null && gender.toLowerCase() !== bg.genderReq) return false;
    return true;
  });
}


// =============================================
// GEAR BUILDER
// =============================================
function buildGearItem(src, isArmor) {
  if (!src) return null;
  const q = GEAR_QUALITIES[Math.max(0, Math.min(src.tier, GEAR_QUALITIES.length - 1))];
  const weaponBonus = typeof src.weaponBonus === 'number' ? src.weaponBonus : q.weaponBonus;
  const armorLevel = typeof src.armorLevel === 'number' ? src.armorLevel : q.armorLevel;
  return {
    name:        src.name,
    quality:     q.label,
    tier:        q.tier,
    levelReq:    q.levelReq,
    weaponBonus: isArmor ? 0 : weaponBonus,
    armorLevel:  isArmor ? armorLevel : 0,
    statMods:    src.statMods  || null,
    isCrafted:   src.isCrafted || false,
    sellBonus:   src.sellBonus || 0,
    craftedBy:   src.craftedBy || null,
    durability:  typeof src.durability === 'number' ? src.durability : 100
  };
}

function getStartingGear(backgroundKey) {
  // Universal base items — every character starts with these
  // Clothing provides 1 armor each (shirt + trousers + shoes = 3 total clothing armor)
  const universalClothing = [
    'basic linen shirt (1 armor)',
    'plain trousers (1 armor)',
    'worn leather shoes (1 armor)',
  ];

  // Universal fallback knife — overridden if background provides a better weapon
  const universalKnife = { name:'simple belt knife', tier:0 };

  const src = STARTING_GEAR[backgroundKey];

  // Use background weapon if one exists; otherwise the universal knife
  const weaponSrc = (src && src.weapon) ? src.weapon : universalKnife;
  const weapon    = buildGearItem(weaponSrc, false);
  const armor     = (src && src.armor) ? buildGearItem(src.armor, true) : null;

  // Clothing armor: always 3 points (shirt 1 + trousers 1 + shoes 1)
  // Stored separately from armor slot so players can wear both
  const clothingArmor = 3;

  const inv = [...universalClothing, 'waterskin'];

  // Ranged weapon (currently: Hunter background)
  if (src && src.ranged) {
    const rq = GEAR_QUALITIES[Math.min(src.ranged.tier, GEAR_QUALITIES.length - 1)];
    inv.push(`${src.ranged.name} (${rq.label}) — range 20m, damage 1–2`);
  }

  // Soldiers and guards get a shield note
  const shieldBackgrounds = new Set(['soldier', 'guard', 'guardchild', 'mercenary']);
  if (shieldBackgrounds.has(backgroundKey)) {
    inv.push('battered wooden shield (2 armor, 1 hand)');
  }

  return { weapon, armor, clothingArmor, inventory: inv };
}

/**
 * Returns the starting spell data for a background, or null.
 */
function getStartingSpell(backgroundKey) {
  const bg = BACKGROUNDS[backgroundKey];
  if (!bg || !bg.isMagical || !bg.startingSpell) return null;
  return STARTING_SPELLS[bg.startingSpell] || null;
}

function getActiveWeapon(state) {
  const level = getPlayerLevel(state.totalXP || 0);
  const w     = state.gear && state.gear.weapon;
  return (w && level >= w.levelReq) ? w : null;
}

function getActiveArmor(state) {
  const level = getPlayerLevel(state.totalXP || 0);
  const a     = state.gear && state.gear.armor;
  return (a && level >= a.levelReq) ? a : null;
}


// =============================================
// CHARACTER CREATION — PHASE PROCESSORS
// Each function takes (state, input) and returns
// { state, prompt, done, error }
// =============================================

// =============================================
// CHARACTER CREATION — PHASE PROCESSORS
//
// Phase 1: Name, age, gender
// Phase 2: Physical description (height, build, features) + NSFW detection
// Phase 3: Background — list selection OR free-form description
// Phase 4: Starting environment (forest / plains / village / city)
// Phase 5: Done
//
// Each function: (state, input) → { state, prompt, done, error }
// =============================================

// -----------------------------------------------
// Phase 1: Name, age, gender
// -----------------------------------------------
const FALLBACK_NAMES = {
  female: ['Alda', 'Bryn', 'Dara', 'Faye', 'Hana', 'Lena', 'Nell', 'Sela', 'Wren', 'Isolde'],
  male:   ['Cael', 'Eamon', 'Gil', 'Iver', 'Orrin', 'Rafe', 'Tam', 'Vik', 'Corin', 'Hale'],
  any:    ['Ash', 'Bryn', 'Jem', 'Kit', 'Wren', 'Sorrel', 'Rowan', 'Quill', 'Lark', 'Marlow']
};

function processPhase1(state, input) {
  const ageMatch = input.match(/\b([1-9]\d?)\b/);
  const age      = ageMatch ? parseInt(ageMatch[1]) : null;

  if (!age || age < 10 || age > 90) {
    return {
      state,
      prompt: 'Please provide your age (10–90).\nExample: "My name is Dara, I am 26 years old and female."',
      done:  false,
      error: true
    };
  }

  // Gender detection
  const t = input.toLowerCase();
  let gender = 'other';
  if ((t.includes('male') && !t.includes('female')) || t.includes(' man') || t.includes(' boy') || t.includes(' lad')) {
    gender = 'male';
  } else if (t.includes('female') || t.includes('woman') || t.includes('girl') || t.includes('lass')) {
    gender = 'female';
  }

  // Name: grab first capitalized word that isn't a common non-name
  const NON_NAMES = new Set(['I','My','The','A','An','Age','Male','Female','Man','Woman','Boy','Girl','Other','Year','Years','Old','Am','Is','Name','And','Called','Named']);
  const words     = input.match(/\b[A-Z][a-z]{1,}/g) || [];
  let nameWord    = words.find(w => !NON_NAMES.has(w));
  // "my name is dara" — a name given without a capital still counts.
  if (!nameWord) {
    const said = input.match(/\b(?:name\s+is|named|called|name's)\s+([a-z][a-z'-]{1,})/i);
    if (said && !NON_NAMES.has(said[1].charAt(0).toUpperCase() + said[1].slice(1).toLowerCase())) nameWord = said[1].charAt(0).toUpperCase() + said[1].slice(1);
  }
  // Everyone in the chronicle has a name. If none was given, the world
  // supplies one (a nameless character used to crash the death handler).
  const givenName = !!nameWord;
  if (!nameWord) {
    const pool = gender === 'female' ? FALLBACK_NAMES.female : gender === 'male' ? FALLBACK_NAMES.male : FALLBACK_NAMES.any;
    nameWord = pool[Math.floor(Math.random() * pool.length)];
  }
  const name      = nameWord;

  state.creation.name   = name;
  state.creation.age    = age;
  state.creation.gender = gender;
  state.creation.phase  = 2;

  const gLabel  = gender === 'other' ? 'Unknown gender' : gender.charAt(0).toUpperCase() + gender.slice(1);
  const nameLine = givenName ? `${name}. ` : `You gave no name, so folk will call you ${name}. `;

  // Determine available age-band label
  const ageBand = AGE_BANDS.find(b => age >= b.min && age <= b.max) || { label: 'Prime' };

  const prompt = `${nameLine}${gLabel}, age ${age} — ${ageBand.label}.\n\n` +
    `Now tell me what I can see.\n\n` +
    `Describe your height, build, and anything that makes you recognizable — ` +
    `scars, tattoos, unusual features, your eyes, your hair, your hands.\n\n` +
    `There is no wrong answer. Be as brief or detailed as you like.\n\n` +
    `Example: "Six feet tall, lean and long-armed, pale skin, dark eyes, a healed burn scar across my left cheek."\n` +
    `Example: "Short and broad, red beard, missing two fingers on my right hand, eyes that are too close together."`;

  return { state, prompt, done: false, error: false };
}


// -----------------------------------------------
// Phase 2: Physical description, build detection, NSFW check
// -----------------------------------------------
function processPhase2(state, input) {
  if (input.trim().length < 4) {
    return {
      state,
      prompt: 'Give me something to work with — even a single sentence.\nExample: "Average height, stocky, grey eyes."',
      done:  false,
      error: true
    };
  }

  // NSFW detection — any explicit content in description enables mature scenes
  // Adult content is never enabled for characters under 18.
  const nsfwDetected = detectNSFW(input);
  if (nsfwDetected && (state.creation.age || 0) >= 18) {
    state.nsfwEnabled = true;
  }

  // Build detection
  const buildKey       = detectBuild(input);
  const buildData      = BUILD_MODS[buildKey];
  const buildLabel     = buildKey
    ? buildKey.charAt(0).toUpperCase() + buildKey.slice(1)
    : 'Average';

  state.creation.physicalDescription = input.trim();
  state.creation.buildKey            = buildKey;
  state.creation.phase               = 3;

  // Prepare background list
  const available = getAvailableBackgrounds(state.creation.age, state.creation.gender);
  state.creation.availableBackgrounds = available.map(([key]) => key);

  // Group backgrounds for display: standard vs magical
  const standardBgs = available.filter(([, bg]) => !bg.isMagical);
  const magicalBgs  = available.filter(([, bg]) =>  bg.isMagical);

  let bgLines = standardBgs.map(([, bg], i) => `${i + 1}. **${bg.label}** — ${bg.desc}`).join('\n');
  if (magicalBgs.length > 0) {
    bgLines += '\n\n*✦ Magical Backgrounds (grant a starting spell):*\n';
    bgLines += magicalBgs.map(([, bg], i) =>
      `${standardBgs.length + i + 1}. **${bg.label}** *(${bg.startingSpell === 'mana_bolt' ? 'Mana Bolt' : 'Divine Bolt'})* — ${bg.desc}`
    ).join('\n');
  }

  const buildDesc = buildData ? ` ${buildLabel} build.` : '';

  const normalizedDesc = normalizeSentence(input, '.');

  const prompt =
    `${normalizedDesc}${buildDesc}\n\n` +
    `Now — what shaped you before this moment?\n\n` +
    `Select a background from the list, type its number or name, ` +
    `or describe your history in your own words and I will place you.\n\n` +
    bgLines;

  return { state, prompt, done: false, error: false };
}


// -----------------------------------------------
// Phase 3: Background — list selection or free-form
// -----------------------------------------------
function processPhase3(state, input) {
  const availKeys    = state.creation.availableBackgrounds || [];
  const availEntries = availKeys.map(key => [key, BACKGROUNDS[key]]);
  const t            = input.toLowerCase().trim();
  let chosenKey      = null;

  // 1. Try number selection — only when the input is a selection like
  //    "3", "#3", "number 3" or "option 3", not free text such as
  //    "I served 10 years in the army".
  const numMatch = input.trim().match(/^(?:#|no\.?\s*|number\s+|option\s+|background\s+)?(\d+)[.!)]?$/i);
  if (numMatch) {
    const idx = parseInt(numMatch[1]) - 1;
    if (idx >= 0 && idx < availEntries.length) chosenKey = availEntries[idx][0];
  }

  // 2. Try exact key or label match
  if (!chosenKey) {
    for (const [k, bg] of availEntries) {
      if (t.includes(k) || t.includes(bg.label.toLowerCase())) {
        chosenKey = k;
        break;
      }
    }
  }

  // 3. Try partial word match on label
  if (!chosenKey) {
    for (const [k, bg] of availEntries) {
      const words = bg.label.toLowerCase().split(/[\s'\/]+/);
      if (words.some(w => w.length > 3 && t.includes(w))) {
        chosenKey = k;
        break;
      }
    }
  }

  // 4. Free-form keyword detection — Primal Hunter style
  if (!chosenKey) {
    chosenKey = detectBackgroundFreeform(input, availKeys);
  }

  if (!chosenKey) {
    const standardBgs = availEntries.filter(([, bg]) => !bg.isMagical);
    const magicalBgs  = availEntries.filter(([, bg]) =>  bg.isMagical);
    let bgLines = standardBgs.map(([, bg], i) => `${i + 1}. ${bg.label} — ${bg.desc}`).join('\n');
    if (magicalBgs.length > 0) {
      bgLines += '\n\n✦ Magical:\n' + magicalBgs.map(([, bg], i) =>
        `${standardBgs.length + i + 1}. ${bg.label} — ${bg.desc}`).join('\n');
    }
    return {
      state,
      prompt: `I could not place that. Type a number, a background name, or describe your history in more detail.\n\n${bgLines}`,
      done:  false,
      error: true
    };
  }

  state.creation.background = chosenKey;
  state.creation.phase      = 4;

  // =============================================
  // CUSTOM GEAR DETECTION
  // If the player described specific gear in their freeform
  // background description, parse and store it for Phase 4.
  // =============================================
  const customGear = parseCustomStartingGear(input);
  if (customGear) {
    state.creation.customGear = customGear;
  }

  const bg = BACKGROUNDS[chosenKey];
  const spellNote = bg.isMagical
    ? `\n\n*You carry the first spell of your kind: ${bg.startingSpell === 'mana_bolt' ? 'Mana Bolt' : 'Divine Bolt'}.*`
    : '';

  // Environment selection prompt
  const envLines = Object.entries(STARTING_ENVIRONMENTS).map(([key, env], i) => {
    const danger  = `Lv${env.monsterLevel[0]}–${env.monsterLevel[1]}`;
    const pop     = env.populationCount;
    const beast   = Math.round(env.beastChance * 100);
    const ambush  = Math.round(env.ambushChance * 100);
    return (
      `${i + 1}. **${env.label}** (Danger: ${danger})\n` +
      `   Population: ${pop}\n` +
      `   Beast encounters: ${beast}% | Ambush chance: ${ambush}%\n` +
      `   "${env.desc}"`
    );
  }).join('\n\n');

  const prompt =
    `${normalizeSentence(bg.label, '.')}${spellNote}\n\n` +
    `One final question — where does your story begin?\n\n` +
    `${envLines}\n\n` +
    `Type a number or the name of your starting environment.`;

  return { state, prompt, done: false, error: false };
}


// -----------------------------------------------
// Phase 4: Starting environment — build character — begin
// -----------------------------------------------
function processPhase4(state, input) {
  const envEntries = Object.entries(STARTING_ENVIRONMENTS);
  const t          = input.toLowerCase().trim();
  let chosenEnvKey = null;

  // Number match (selection-style input only)
  const numMatch = input.trim().match(/^(?:#|no\.?\s*|number\s+|option\s+)?(\d+)[.!)]?$/i);
  if (numMatch) {
    const idx = parseInt(numMatch[1]) - 1;
    if (idx >= 0 && idx < envEntries.length) chosenEnvKey = envEntries[idx][0];
  }

  // Name match
  if (!chosenEnvKey) {
    for (const [k, env] of envEntries) {
      if (t.includes(k) || t.includes(env.label.toLowerCase())) {
        chosenEnvKey = k;
        break;
      }
    }
  }

  // Keyword fallback
  if (!chosenEnvKey) {
    const keywordMap = {
      deep_forest:   ['forest','wood','woods','trees','deep forest','wilderness','wild'],
      open_plains:   ['plains','plain','grassland','fields','open','road','travel'],
      small_village: ['village','town','hamlet','settlement','small town','community'],
      bustling_city: ['city','urban','metropolis','capital','port','harbour','harbor'],
    };
    for (const [k, words] of Object.entries(keywordMap)) {
      if (words.some(w => t.includes(w))) { chosenEnvKey = k; break; }
    }
  }

  if (!chosenEnvKey) {
    const envLines = envEntries.map(([, env], i) => `${i + 1}. ${env.label} — ${env.desc}`).join('\n\n');
    return {
      state,
      prompt: `I didn't recognize that starting location. Type the number or name.\n\n${envLines}`,
      done:  false,
      error: true
    };
  }

  const env       = STARTING_ENVIRONMENTS[chosenEnvKey];
  const age       = state.creation.age;
  const gender    = state.creation.gender;
  const bgKey     = state.creation.background;
  const buildKey  = state.creation.buildKey || 'average';
  const name      = state.creation.name || null;

  // ---- Build character ----
  state.character = {
    name,
    age,
    gender,
    background:          bgKey,
    startingEnvironment: chosenEnvKey,
    // Primary region for the named-region system — derived from environment
    region:              env.mapsToRegions[0] || 'thornwick',
    description:         state.creation.physicalDescription || '',
    buildKey,
  };

  state.stats           = calculateStats(age, bgKey, buildKey);
  state.totalXP         = 0;
  state.classXP         = 0;
  state.profXP          = 0;
  state.freePoints      = 0;
  state.combatClass     = null;
  state.classLevel      = 0;
  state.profession      = null;
  state.professionLevel = 0;
  state.actionProgress  = {};
  state.inCombat        = false;
  state.currentEnemy    = null;
  state.deathCount      = 0;
  state.deathLocation   = null;
  state.shopOpen        = false;
  state.sceneContext    = 'neutral';
  state.storySummary    = '';
  state.nsfwEnabled     = age >= 18 ? (state.nsfwEnabled || false) : false;
  state.coin            = env.startingCoin || 150;
  state.lastSettlement  = state.character.region;
  state.visitedRegions  = [state.character.region];
  state.freeformSkills  = {};  // tracks player-invented skills and their use count

  // =============================================
  // STARTING GEAR
  // Priority: Custom gear from freeform description > Background defaults
  // =============================================
  const customGear = state.creation.customGear;
  
  if (customGear) {
    // Player defined their own gear in the background description
    // Use what they specified, fill gaps with basics
    
    // Weapon: use custom if specified, otherwise background default
    if (customGear.weapon) {
      state.gear = { 
        weapon: buildGearItem(customGear.weapon, false), 
        armor: null 
      };
    } else {
      const defaultGear = getStartingGear(bgKey);
      state.gear = { weapon: defaultGear.weapon, armor: null };
    }
    
    // Armor: use custom if specified
    if (customGear.armor) {
      state.gear.armor = buildGearItem(customGear.armor, true);
    }
    
    // Inventory: start with custom items, add basics if not mentioned
    const customInv = customGear.inventory || [];
    const hasWaterskin = customInv.some(i => i.toLowerCase().includes('waterskin') || i.toLowerCase().includes('canteen') || i.toLowerCase().includes('flask'));
    const hasClothing = customInv.some(i => 
      i.toLowerCase().includes('shirt') || 
      i.toLowerCase().includes('tunic') || 
      i.toLowerCase().includes('clothes') ||
      i.toLowerCase().includes('trousers') ||
      i.toLowerCase().includes('pants')
    );
    
    state.inventory = [...customInv];
    
    // Add basics only if player didn't mention them
    if (!hasClothing) {
      state.inventory.push('basic linen shirt', 'plain trousers', 'worn leather shoes');
    }
    if (!hasWaterskin) {
      state.inventory.push('waterskin');
    }
    
    state.clothingArmor = 3; // Basic clothing protection
    
  } else {
    // No custom gear - use background defaults
    const startGear        = getStartingGear(bgKey);
    state.gear             = { weapon: startGear.weapon, armor: startGear.armor };
    state.clothingArmor    = startGear.clothingArmor || 3;
    state.inventory        = startGear.inventory;
  }

  // Starting spell for magical backgrounds
  const startSpell = getStartingSpell(bgKey);
  state.spells     = startSpell ? [startSpell] : [];
  state.reputation = {};

  // Starting resources
  const s          = state.stats;
  state.maxHp      = calculateMaxHP(s.vit, 1);
  state.hp         = state.maxHp;
  state.maxMana    = calculateMaxMana(s.int, s.wis, 1);
  state.mana       = state.maxMana;
  state.maxStamina = calculateMaxStamina(s.vit, s.dex, 1);
  state.stamina    = state.maxStamina;

  state.creation.phase = 5;
  state.showStatScreen = true;

  return {
    state,
    prompt:         null,
    done:           true,
    error:          false,
    environmentKey: chosenEnvKey,
    regionKey:      state.character.region,
  };
}


// =============================================
// CREATION ROUTER
// Routes input to correct phase processor.
// =============================================
function processCreationInput(state, input) {
  const phase = state.creation.phase;
  if (phase === 1) return processPhase1(state, input);
  if (phase === 2) return processPhase2(state, input);
  if (phase === 3) return processPhase3(state, input);
  if (phase === 4) return processPhase4(state, input);
  return { state, prompt: null, done: true, error: false };
}


// =============================================
// LEVELING UP
// Called from the event processor when XP crosses a threshold.
// Returns { levelsGained, freePointsAwarded, resourcesUpdated }
// =============================================
function processLevelUp(state) {
  const before    = XP.toBig(state.totalXP || 0) - XP.toBig(state.pendingXP || 0);
  const prevLevel = getPlayerLevel(before > 0n ? before.toString() : 0);
  const newLevel  = getPlayerLevel(state.totalXP || 0);

  if (newLevel <= prevLevel) return null;

  const levelsGained = newLevel - prevLevel;
  state.freePoints   = (state.freePoints || 0) + levelsGained;

  // Recalculate max resources for new level
  recalculateResources(state);

  return {
    levelsGained,
    prevLevel,
    newLevel,
    freePointsAwarded: levelsGained
  };
}


// =============================================
// CLASS LEVEL UP
// =============================================
function processClassLevelUp(state) {
  if (!state.combatClass || !state.classXP) return null;

  const prevClsLvl = state.classLevel || 1;
  let newClsLvl    = prevClsLvl;

  while (
    newClsLvl < CLASS_LEVEL_XP.length - 1 &&
    state.classXP >= CLASS_LEVEL_XP[newClsLvl + 1]
  ) {
    newClsLvl++;
  }

  if (newClsLvl <= prevClsLvl) return null;

  state.classLevel = newClsLvl;
  const cls        = CLASSES[state.combatClass];

  if (cls) {
    for (const [stat, bonus] of Object.entries(cls.statPerLevel)) {
      state.stats[stat] = (state.stats[stat] || 5) + bonus;
    }
    recalculateResources(state);
  }

  return {
    className:  cls ? cls.label : state.combatClass,
    prevLevel:  prevClsLvl,
    newLevel:   newClsLvl,
    bonuses:    cls ? cls.statPerLevel : {}
  };
}


// =============================================
// PROFESSION LEVEL UP
// =============================================
function processProfessionLevelUp(state) {
  if (!state.profession) return null;

  const prevProfLvl = state.professionLevel || 1;
  const newProfLvl  = getProfessionLevel(state.profXP || 0);

  if (newProfLvl <= prevProfLvl) return null;

  state.professionLevel = newProfLvl;
  const prof            = PROFESSIONS[state.profession];
  const lvlData         = prof ? prof.levels[Math.min(newProfLvl, prof.levels.length) - 1] : null;

  if (lvlData) {
    for (const [stat, bonus] of Object.entries(lvlData.statBonus)) {
      state.stats[stat] = (state.stats[stat] || 5) + bonus;
    }
    recalculateResources(state);
  }

  return {
    profName:  prof ? prof.label : state.profession,
    newLevel:  newProfLvl,
    rankLabel: lvlData ? lvlData.label : '',
    bonuses:   lvlData ? lvlData.statBonus : {}
  };
}


// =============================================
// FREE POINT SPENDING
// =============================================
function spendFreePoint(state, input) {
  return spendFreePointHelper(state, input, recalculateResources);
}


// =============================================
// STATUS LABELS
// Used by narrative and UI panels.
// =============================================
function buildCharacterPanelData(state) {
  return buildCharacterPanelDataHelper(state, {
    getPlayerLevel,
    getEffectiveStats,
    getXPToNextLevel,
    BACKGROUNDS,
    REGIONS
  });
}


module.exports = {
  // XP & levels
  getXPForLevel,
  getPlayerLevel,
  grantXP,
  getEffectiveStats,
  getXPToNextLevel,
  getProfessionLevel,

  // Resources
  calculateMaxHP,
  calculateMaxMana,
  calculateMaxStamina,
  recalculateResources,

  // Stats
  calculateStats,
  getAvailableBackgrounds,

  // Physical / detection utilities
  detectBuild,
  detectNSFW,
  detectBackgroundFreeform,

  // Gear
  buildGearItem,
  buildCraftedGearItem,
  detectCraftingIntent,
  getStartingGear,
  getStartingSpell,
  getActiveWeapon,
  getActiveArmor,

  // Creation
  processCreationInput,
  processPhase1,
  processPhase2,
  processPhase3,
  processPhase4,

  // Progression
  processLevelUp,
  processClassLevelUp,
  processProfessionLevelUp,
  spendFreePoint,

  // Labels
  getHPLabel,
  getStaminaLabel,
  getReputationLabel,

  // UI
  buildCharacterPanelData
};