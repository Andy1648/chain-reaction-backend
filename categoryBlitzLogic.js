// categoryBlitzLogic.js
// Pure game-state logic for Category Blitz - a SIMULTANEOUS, round-based
// party mode. There are no turns, no lives, and no elimination: every player
// races to type as many valid answers to the same category as they can
// during a timed round. After a fixed number of rounds, the highest
// cumulative score wins.
//
// This module is completely standalone - it deliberately does NOT import
// turn/timer/lives helpers from gameLogic.js, because none of that applies
// here. The room manager owns the wall-clock round timer; this file is just
// the pure rules operating on a plain game object.

// Answers are validated in TWO stages (hybrid validation):
//   1. Pre-generated accept-lists (a Set of valid lowercase answers per
//      category) - a fast, free, deterministic, offline Set lookup that
//      resolves the common answers instantly with no API call.
//   2. AI fallback (haikuValidator.js, Claude Haiku) - only consulted when an
//      answer ISN'T on the list, so creative/uncommon-but-valid answers still
//      get judged. It FAILS OPEN: the only reject is a genuine model "no"; every
//      infra failure (dead key, spent quota, timeout, rate cap) ACCEPTS, so a
//      broken judge never wrongly rejects valid answers. When no ANTHROPIC_API_KEY
//      is set the fallback is disabled and list-misses are accepted (list-only).
// The former Groq/Gemini fallback (aiValidator.js + gemini.js) was removed in
// chore/backend-cleanup - haikuValidator.js owns the AI fallback now.
// STEP 9 (Andy oct2) — LIST-ONLY. The two-stage hybrid above is retired: the curated, COMPLETE lists
// in blitzLists.json are the only thing that scores an answer, and a list-miss is rejected as
// 'not_on_list' ("NOT ON THE LIST"). The AI judge is no longer consulted in scoring. The categories in
// play are exactly the curated ones; the old accept-lists stay on disk for tooling only.
const CATEGORY_ANSWERS = require('./categoryAnswers');
const BLITZ_LISTS = require('./blitzLists');
const BLITZ_NOT = require('./blitzNot');

// CASE/TRIM-INSENSITIVE ACCEPT-LIST LOOKUP.
// Several CATEGORIES entries differ in case/whitespace from their categoryAnswers
// key (e.g. CATEGORIES has "Pixar Movies" but the list is keyed "Pixar movies"),
// so a direct CATEGORY_ANSWERS[category] read returned undefined and the whole
// category behaved as if it had a size-0 accept-list — every answer fell through to
// the AI judge. Rather than rename ~500 keys, we normalise the LOOKUP: build one
// index keyed by lowercase+trimmed+whitespace-collapsed category name. Case-variant
// keys that collide (e.g. both "Pixar Movies" and "Pixar movies" exist) are UNIONED
// into a single Set so no entries are lost.
const normalizeCategoryKey = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const ANSWERS_INDEX = new Map();
for (const [key, set] of Object.entries(CATEGORY_ANSWERS)) {
  const nk = normalizeCategoryKey(key);
  const existing = ANSWERS_INDEX.get(nk);
  if (existing) {
    for (const a of set) existing.add(a); // union case-variant lists
  } else {
    ANSWERS_INDEX.set(nk, new Set(set));
  }
}
/**
 * The accept-list Set for a category name, case/trim-insensitively, or null.
 * The normalized index (built once at load, unioning case variants) resolves the
 * real case-mismatch bug; the live CATEGORY_ANSWERS fallback covers exact-key
 * entries added AFTER load (e.g. a test injecting its own category), so this stays
 * a superset of the previous direct-index behaviour.
 */
function answersFor(category) {
  const curated = BLITZ_LISTS.listFor(category);
  if (curated) return new Set(curated.answers);
  return ANSWERS_INDEX.get(normalizeCategoryKey(category)) || CATEGORY_ANSWERS[category] || null;
}

/**
 * TOP-N (Andy oct17: "switch 'name as many as you can' to TOP blank answers"): a category's list IS its top answers,
 * so the client headlines "TOP 376" over PIZZA TOPPINGS. N is the list's canonical `size` (aliases like "cape verde" /
 * "cabo verde" are one answer), never answers.length. A NOT list (any real noun scores, blitzNot.js) used to send
 * `openList: true` ("TOP ∞"); Andy oct19 "NO MORE top infinite … a REALLY large number": it now sends the real count of
 * answers its judge accepts (blitzNot.poolSize, ~4.7k-10k). Display-only — scoring is unchanged. Spread into every
 * round_start payload; {} when nothing is known.
 */
function topNFor(category) {
  const curated = BLITZ_LISTS.listFor(category);
  if (curated && curated.mode === 'not') {
    const n = BLITZ_NOT.poolSize(category);
    return n > 0 ? { topN: n } : {};
  }
  const n = curated ? (curated.size || curated.keys.size) : (answersFor(category)?.size || 0);
  return n > 0 ? { topN: n } : {};
}

/**
 * THE BREAK BETWEEN ROUNDS (Andy oct19: "maybe add a second for every person … so people can read each others"; oct22,
 * with the round-break SHOWCASE: "S1 — 8s + 1.5s per player, max 18s"). The break is now the showcase — everyone's
 * answers side by side, the uniques, the score reveal, the lead changes — so it is long enough to actually read:
 * 8 s + 1.5 s per player (bots count: their answers are on the board too), capped at 18 s. Solo stays 5 s (no one to
 * compare against). round_end carries the value as `nextInMs`, so the client counts down the SAME number the server waits.
 */
const BREAK_SOLO_MS = 5000;
const BREAK_BASE_MS = 8000;
const BREAK_PER_PLAYER_MS = 1500;
const BREAK_MAX_MS = 18000;
function intermissionMs(playerCount) {
  const n = Math.max(1, Math.floor(Number(playerCount) || 1));
  if (n <= 1) return BREAK_SOLO_MS;
  return Math.min(BREAK_MAX_MS, BREAK_BASE_MS + BREAK_PER_PLAYER_MS * n);
}

/**
 * Everything round_start says about its category beyond the name: TOP N (above) and its PACK id (Andy oct17 "label
 * category too") so the client can headline "🍕 FOOD · TOP 376". Additive and display-only.
 */
function roundMeta(category) {
  const pack = BLITZ_LISTS.listFor(category)?.pack;
  return { ...topNFor(category), ...(pack ? { pack } : {}) };
}

/**
 * LIST-ONLY membership (STEP 9). A curated category answers from blitzLists; any other category that
 * still has an accept-list (tooling, tests injecting their own) is matched against that list with the
 * same answerKey normalisation. Never a judge.
 */
function listHas(category, answer) {
  if (BLITZ_LISTS.listFor(category)) return BLITZ_LISTS.onList(category, answer);
  const set = answersFor(category);
  if (!set || set.size === 0) return false;
  const k = BLITZ_LISTS.answerKey(answer);
  if (!k) return false;
  for (const a of set) if (BLITZ_LISTS.answerKey(a) === k) return true;
  return false;
}

const TOTAL_ROUNDS = 3;
// Host-selectable game lengths (set_rounds). The default stays TOTAL_ROUNDS; the
// Daily Challenge is always TOTAL_ROUNDS (one shared board).
const ROUND_OPTIONS = [3, 5, 10];
const MIN_PLAYERS_TO_START = 2;

// Every round is a flat 30 seconds, for every difficulty and for both solo and
// multiplayer. Difficulty no longer changes the clock - it only sets how many
// category rerolls a game gets (below). (Was 20s — the leeway pass gives players
// more time to think of answers.)
const ROUND_TIME_SECONDS = 30;

const VALID_DIFFICULTIES = ['easy', 'medium', 'hard'];

// Hard cap on submitted answer length (input hardening). Valid answers are
// <=3 short words by THE CATEGORY RULE below, so 60 chars is generous.
const MAX_ANSWER_LENGTH = 60;

// Category rerolls allowed PER GAME, by difficulty tier. The tiers are shown to
// players as HARD / CRAZY / HELL (see the frontend): easy -> HARD (5 rerolls),
// medium -> CRAZY (4), hard -> HELL (3). Fewer rerolls = harder. (Was 3/2/1 — the
// leeway pass gives more rerolls so a bad category is easier to escape.)
const REROLLS_BY_DIFFICULTY = { easy: 5, medium: 4, hard: 3 };

// ---- Daily Challenge -------------------------------------------------------
// A once-per-day solo Blitz where EVERYONE on the planet gets the same three
// categories: the picks are a pure function of the UTC date, so any two
// server instances (or a restart mid-day) agree. Day boundaries are UTC —
// integer day math, immune to DST/timezone weirdness. Day #1 = 2026-01-01 UTC.
const DAILY_EPOCH_UTC = Date.UTC(2026, 0, 1);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** { dayNumber, dateKey } for a wall-clock ms timestamp (defaults to now). */
function dailyInfo(nowMs = Date.now()) {
  const dayNumber = Math.floor((nowMs - DAILY_EPOCH_UTC) / MS_PER_DAY) + 1;
  const dateKey = new Date(nowMs).toISOString().slice(0, 10); // 'YYYY-MM-DD' (UTC)
  return { dayNumber, dateKey };
}

// Tiny deterministic PRNG (xmur3 string hash seeding mulberry32) so the day's
// category picks depend only on the dateKey — no Math.random anywhere here.
function hashString(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The day's TOTAL_ROUNDS categories as an ESCALATING RAMP: round 1 = a broad
 * (tier 1) category, round 2 = medium (tier 2), round 3 = niche (tier 3) — so
 * every player scores in round 1 and niche knowledge is an edge, not a wall.
 *
 * Fully deterministic: seeded only by dateKey (a fixed mulberry32 PRNG, no
 * Math.random), drawn over ALPHABETICALLY SORTED tier pools, so every player
 * worldwide gets the same three categories in the same order and the result
 * never depends on declaration/deploy order. Pack selections don't apply to the
 * daily (everyone plays the same board). Backfills from the full sorted pool in
 * the impossible case a tier is empty.
 */
function dailyCategories(dateKey) {
  const rng = mulberry32(hashString(`typeaword-daily:${dateKey}`));
  const picks = [];
  const drawFrom = (arr) => {
    const pool = arr.filter((c) => !picks.includes(c));
    if (pool.length === 0) return;
    picks.push(pool[Math.floor(rng() * pool.length)]);
  };
  for (const tier of [1, 2, 3]) drawFrom(TIER_POOLS[tier]);
  // Safety net: if any tier was empty, top up from the full sorted pool.
  const full = [...CATEGORIES].sort();
  while (picks.length < TOTAL_ROUNDS) {
    const before = picks.length;
    drawFrom(full);
    if (picks.length === before) break; // nothing left to draw
  }
  return picks;
}

// Categories with PERSONALITY - every one should make a player smirk, argue, or
// say "oh this is a good one". No boring trivia ("things that are green"). The
// prompt itself is the fun. Keys here MUST match categoryAnswers.js exactly.
//
// ============================  THE CATEGORY RULE  ============================
// A valid Category Blitz category MUST have a BOUNDED, finite-ish answer space
// where almost every valid answer is <=3 words (rare outliers ok). The answer is
// a NAMED THING (object, brand, character, food, place) — not a quote, excuse,
// reason, headline, or an open-ended action.
//   GOOD: "European capitals", "Marvel superheroes", "Pizza toppings", "NBA teams",
//         "Dog breeds", "SpongeBob characters" — bounded set, short noun answers.
//   BAD (never add): sentence/phrase answers ("Things teachers always say",
//        "Excuses for not texting back", "Florida man headlines"), open-ended /
//        effectively-infinite prompts ("Things you google at 3am", "What the dog
//        ate"), or anything where valid answers are routinely 4+ words.
// New categories (added by hand or generated by an AI step — see the generation
// prompt note below) MUST follow this rule. It is also enforced programmatically
// by the accept-list word-count filter just below the list, which DROPS any
// category whose answers routinely exceed the length cap — so a bad one can't
// silently slip back in.
// ============================================================================
const RAW_CATEGORIES = [
  // Oddly specific (junk-drawer objects, short nouns)
  'Things in your junk drawer', 'Gas station purchases at 2am',
  'Things on a CVS receipt', 'Things your mom has in her purse',
  'Things in a college dorm room', 'Smells in a middle school',
  "Things in a teacher's desk", 'Things you find between couch cushions',
  'Things in a hotel minibar', 'Things taped to a fridge',
  // Food but make it specific (food names, short)
  "McDonald's menu items", 'Things you dip in ranch',
  'Foods that are better cold the next day', "Gas station food you'd actually eat",
  'Things you put on toast', 'School cafeteria foods',
  "Foods that shouldn't exist but do", 'Things at a buffet nobody touches',
  'Midnight snack choices', "Foods you eat with your hands but probably shouldn't",
  // Pop culture (named, bounded sets)
  'SpongeBob characters', 'Minecraft mobs', 'Pokemon from Gen 1',
  'Fortnite skins', 'Mario power-ups and items',
  'Disney villains', 'Pixar movies', 'Things in Hogwarts', 'Roblox games',
  // Debatable / funny — kept ONLY where answers are short named things
  "Things you shouldn't microwave", "Things that shouldn't be a sport but are",
  // Brands & specific knowledge (named, bounded)
  'Shoe brands', 'Car brands', 'Fast food chains', 'Apps on your phone right now',
  'Things in an Amazon package', 'Things in a Costco', 'YouTube video categories',
  'Things with a drive-through', 'Subscription services',
  'Things that come in a vending machine',
  // Curated expansion batch (accept-lists in categoryAnswers/gen1-gen5.js).
  "Things in a divorced dad's apartment", 'Ways to die in Minecraft',
  'Things confiscated by a teacher', "Things in a 2010 kid's bedroom",
  'Things at a middle school dance', "Things in an emo kid's room (2008)",
  // Clean rapid-fire batch (accept-lists in categoryAnswers/gen6.js).
  'Pizza toppings', 'Dog breeds', 'Candy bars', 'Ice cream flavors',
  'Cereal brands', 'Soda brands', 'Superheroes', 'Halloween costumes',
  'Sports', 'Musical instruments', 'Starbucks drinks', 'NBA teams',
  'Disney movies', 'Anime shows', 'Chip & snack brands', 'Video games',
  'Zoo animals', 'Breakfast foods', 'Board games', 'Types of pasta',
  // gen7 batch (night/categories-generate): 103 machine-filtered bounded
  // categories — answers <=3 words, named things. Accept-lists in
  // categoryAnswers/gen7.js; generated + filtered by gen7-generate.js.
  "European capitals",
  "African countries",
  "Asian countries",
  "US states",
  "Famous landmarks",
  "Jungle animals",
  "Ocean animals",
  "Birds",
  "Insects",
  "Cat breeds",
  "Dinosaurs",
  "Farm animals",
  "Trees",
  "Flowers",
  "Fruits",
  "Vegetables",
  "Types of cheese",
  "Cocktails",
  "Coffee drinks",
  "Sushi types",
  "Italian dishes",
  "Cooking methods",
  "Disney princesses",
  "Simpsons characters",
  "Horror movies",
  "Pixar characters",
  "Action movie stars",
  "Famous wizards",
  "Mario characters",
  "Street Fighter characters",
  "Pokemon types",
  "Naruto characters",
  "Dragon Ball characters",
  "One Piece characters",
  "Among Us colors",
  "Chess pieces",
  "Card games",
  "Music genres",
  "String instruments",
  "Beatles songs",
  "Famous DJs",
  "Rappers",
  "Olympic sports",
  "NFL teams",
  "Soccer clubs",
  "Tennis terms",
  "Martial arts",
  "Things on a golf course",
  "Baseball positions",
  "Water sports",
  "Body parts",
  "Weather phenomena",
  "Gemstones",
  "Shapes",
  "Greek gods",
  "Norse gods",
  "Egyptian gods",
  "Mythical creatures",
  "US presidents",
  "Famous painters",
  "Kitchen utensils",
  "Tools in a toolbox",
  "Office supplies",
  "Musical genres of dance",
  "Things with wheels",
  "Camping gear",
  "Phone brands",
  "Clothing brands",
  "Airlines",
  "Social media apps",
  "Colors",
  "Languages",
  "Zodiac signs",
  "Months of the year",
  // gen8 batch (cb-category-refine): 12 hand-curated bounded categories added to
  // replace the weak/redundant/open-ended ones cut below. Accept-lists in
  // categoryAnswers/gen8.js.
  "Pokémon starters",
  "Video game consoles",
  "Minecraft blocks",
  "Video game villains",
  "Battle royale games",
  "Taylor Swift albums",
  "Stranger Things characters",
  "Continents",
  "Wonders of the World",
  "Donut types",
];

// gen9 pack rework: append every pack-mapped category NOT already in the pool
// above (dedupe, exact case-sensitive match), so no name is added twice. The
// pack id for each lives in categoryPacks.js; their accept-lists are
// union-merged in categoryAnswers.js. The bounded/quarantine filters below
// still apply to these just like every other category.
//
// 2026-07 pool review: ~73 too-obscure pack categories were cut (removed from
// categoryPacks.js), ~44 near-duplicates were merged into one keeper each
// (losers removed here + from categoryPacks.js; their accept-lists are folded
// into the keeper's by the FOLDS step in categoryAnswers.js), 5 categories were
// renamed, and every surviving legacy category got a pack tag - so ALL live
// categories are now pack-mapped and appear in pack-filtered pools.
const CATEGORY_PACKS = require('./categoryPacks');
for (const name of Object.keys(CATEGORY_PACKS)) {
  if (!RAW_CATEGORIES.includes(name)) RAW_CATEGORIES.push(name);
}

// The distinct pack ids — the contract shared with the frontend (set_packs). Derived
// from CATEGORY_PACKS so it can never drift from the actual pack assignments.
// STEP 9: derived from the CURATED categories, and only packs that can fill a game.


// ---- Post-generation guardrail (enforces THE CATEGORY RULE) ----
// Drop any category whose pre-generated accept-list shows it's NOT bounded/short:
// if more than MAX_LONG_ANSWER_RATIO of its answers exceed MAX_ANSWER_WORDS words,
// the category's answer space is phrase/sentence-shaped and it's removed from play.
// (Categories with no accept-list are trusted — the AI judge covers them.) This is
// a SELECTION/curation filter only; it never touches how a player's answer is
// judged during a round.
const MAX_ANSWER_WORDS = 3;
const MAX_LONG_ANSWER_RATIO = 0.3; // >30% long = routinely long = not bounded
// eslint-disable-next-line no-unused-vars -- kept for tooling; the curated pool replaced it in play (STEP 9)
function isBoundedCategory(category) {
  const set = answersFor(category);
  if (!set || set.size === 0) return true; // no list to measure; trust it
  let longCount = 0;
  for (const answer of set) {
    if (String(answer).trim().split(/\s+/).length > MAX_ANSWER_WORDS) longCount += 1;
  }
  return longCount / set.size <= MAX_LONG_ANSWER_RATIO;
}
// QUARANTINED — un-enumerable.
// These categories have an OPEN-ENDED / subjective answer space (no finite set of
// NAMED things), so almost every reasonable answer misses the Stage-1 accept-list and
// falls through to the Haiku judge.
//
// CORRECTED 2026-09-23 (fix/blitz-failopen-honesty). This comment used to say the judge
// "currently FAILS CLOSED (rejects on timeout / rate-limit / error), killing valid
// answers". THAT IS THE OPPOSITE OF WHAT IT DOES. haikuValidator FAILS OPEN: the only
// thing that has ever rejected an answer is a genuine model "no", and every infra
// failure — dead key, 401, 429, timeout, network, garbled reply, over the rate cap —
// ACCEPTS. The validator was flipped to fail-open and this note was never updated, so the
// file has been describing the reverse of its own behaviour to everyone who read it.
//
// The live consequence, measured against production on 2026-09-23: the key IS set, the
// judge IS called, and it returns an HTTP error in ~140ms on every call, so EVERY
// list-miss is accepted without a verdict — "afdsaada" scores. These categories are
// therefore NOT quarantined because the judge is too harsh on them; they are quarantined
// because their answer space cannot be enumerated by a list, which matters whichever way
// the judge fails. Keep them out until the judge genuinely works or their lists can
// stand alone.
//
// They are pulled from the active pool (filtered out below) but NOT deleted: the category
// names stay right here and their accept-lists stay on disk in categoryAnswers/*, so
// re-enabling one is just deleting its line from this set.
//
// NOTE: the quarantine is applied HERE, at the play pool, NOT by dropping the
// expansion/expansion2 accept-list imports in categoryAnswers.js. Those files are
// union-merged SUPPLEMENTS to the KEPT categories' lists (and a set of orphan names
// that were never in the pool); removing them would only shrink good categories'
// accept-lists — causing MORE judge hits — and would pull nothing from rotation,
// because the pool is RAW_CATEGORIES, not the accept-list keys.
const QUARANTINED_CATEGORIES = new Set([
  // "Things in / at / on <place or container>" — the place holds arbitrary objects,
  // so the answer space is effectively infinite (not a finite set of named things).
  'Things in your junk drawer',
  'Gas station purchases at 2am',
  'Things on a CVS receipt',
  'Things your mom has in her purse',
  'Things in a college dorm room',
  'Smells in a middle school',
  "Things in a teacher's desk",
  'Things you find between couch cushions',
  'Things in a hotel minibar',
  'Things taped to a fridge',
  'Things in an Amazon package',
  'Things in a Costco',
  "Things in a divorced dad's apartment",
  'Things confiscated by a teacher',
  "Things in a 2010 kid's bedroom",
  'Things at a middle school dance',
  "Things in an emo kid's room (2008)",
  // Subjective / opinion-shaped food + "things" prompts — answers are judgments,
  // not a bounded list of named items.
  'Things you dip in ranch',
  'Foods that are better cold the next day',
  "Gas station food you'd actually eat",
  'Things you put on toast',
  "Foods that shouldn't exist but do",
  'Things at a buffet nobody touches',
  'Midnight snack choices',
  "Foods you eat with your hands but probably shouldn't",
  "Things you shouldn't microwave",
  "Things that shouldn't be a sport but are",
  // QUARANTINED — too broad/personal, floods judge
  'Apps on your phone right now',
  'Things in Hogwarts',
  'YouTube video categories',
  // CUT — weak/redundant/open-ended. Pulled from the active pool via the same
  // reversible quarantine mechanism; accept-list data is kept on disk.
  'Action movie stars',
  'Rappers',
  'Famous DJs',
  'Music genres',
  'Musical genres of dance',
  'Famous wizards',
  'Famous landmarks',
  'Famous painters',
  'Things with wheels',
  'Social media apps',

  // ---- AUTO-QUARANTINED: bottom 25% by accept-list size (leeway pass) ----
  // The 147 smallest playable categories by pre-generated accept-list size (0..16
  // entries). A tiny accept-list means almost every reasonable answer misses Stage 1
  // and falls to the AI judge. (CORRECTED 2026-09-23: this used to say that path "fails
  // closed when the key/billing is down", so these read as "the judge rejects
  // everything". It fails OPEN — with the key down these categories accept everything,
  // including gibberish. The reason to keep them out is unchanged and is the second half
  // below: a list this thin runs dry in a 30s race and leaves the round to a judge that
  // is not currently answering.) Pulled from rotation (reversible: their accept-lists stay on disk; delete
  // a line here to re-enable). Several 0-size entries are KEY-CASE MISMATCHES with
  // categoryAnswers/* (e.g. "Pixar Movies" vs "Pixar movies"), which also read as empty.
  "Active volcanoes", // 0
  "Ancient wonders", // 0
  "Breakfast cereal brands", // 0
  "Citrus fruits", // 0
  "Classic dystopian novels", // 0
  // UNQUARANTINED (data/accept-lists step 4): the case-insensitive lookup fix restored
  // their real accept-lists (Disney Villains 222, Minecraft Mobs 220 entries), so they
  // now clear 120 real entries and return to the playable pool.
  "Edible berries", // 0
  "Major League Soccer teams", // 0
  "Mortal Kombat fighters", // 0
  "Mushrooms and fungi", // 0
  "Oceans", // 0
  "Pixar Movies", // 0
  "Pokemon Gen 1", // 0
  "Popular spices and herbs", // 0
  "Rock and Roll Hall of Fame Inductees", // 0
  "Rolling Stone's 500 Greatest Albums", // 0
  "Seven Wonders of the Ancient World", // 0
  "SI units", // 0
  "SpongeBob SquarePants Characters", // 0
  "Super Mario power-ups", // 0
  "The Great Lakes", // 0
  "Types of mushrooms", // 0
  "Types of nuts", // 0
  "Types of rocks", // 0
  "US state abbreviations", // 0
  "US states by name", // 0
  "Video game hardware manufacturers", // 0
  "Zodiac constellations", // 0
  "Scandinavian countries", // 3
  "Dwarf planets", // 5
  "Pac-Man ghosts", // 5
  "Scandinavian and Nordic countries", // 5
  "Types of simple machines", // 6
  "Among Us maps", // 7
  "Central American countries", // 7
  "Harry Potter books", // 7
  "Layers of the atmosphere", // 7
  "Beatles songs", // 8
  "Continents", // 8
  "Grand Slam tennis tournaments", // 8
  "Soccer clubs", // 8
  "Swimming strokes", // 8
  "Taxonomic kingdoms", // 8
  "Tour de France Jerseys", // 8
  "Types of sports rackets", // 8
  "Volleyball positions", // 8
  "Airlines", // 9
  "Camping gear", // 9
  "Clothing brands", // 9
  "Cooking methods", // 9
  "Dragon Ball characters", // 9
  "Italian dishes", // 9
  "Jane Austen novels", // 9
  "Languages", // 9
  "Major League Baseball awards", // 9
  "Months of the year", // 9
  "Naruto characters", // 9
  "Office supplies", // 9
  "One Piece characters", // 9
  "Planets in our solar system", // 9
  "Team Fortress 2 classes", // 9
  "Tools in a toolbox", // 9
  "Baseball positions", // 10
  "Body parts", // 10
  "Card games", // 10
  "Colors", // 10
  "Disney princesses", // 10
  "Events in a decathlon", // 10
  "Great Lakes of North America", // 10
  "Greek playwrights", // 10
  "Horror movies", // 10
  "Inca deities", // 10
  "Jungle animals", // 10
  "Kitchen utensils", // 10
  "Pac-Man maze fruits", // 10
  "Pixar characters", // 10
  "Pokemon types", // 10
  "Professional tennis surface types", // 10
  "Professional wrestling promotions", // 10
  "Shapes", // 10
  "Simpsons characters", // 10
  "Tennis terms", // 10
  "Things on a golf course", // 10
  "US states bordering the Pacific Ocean", // 10
  "Beatles albums", // 11
  "C.S. Lewis books", // 11
  "Caribbean countries", // 11
  "Mortal Kombat games", // 11
  "Norse mythological realms", // 11
  "Roald Dahl books", // 11
  "Types of chemical bonds", // 11
  "World oceans", // 11
  "Agatha Christie detectives", // 12
  "Art elements", // 12
  "Chess pieces", // 12
  "Gothic novels", // 12
  "South American countries", // 12
  "The Sims games", // 12
  "Types of electromagnetic radiation", // 12
  "Zodiac signs", // 12
  "Canadian provinces and territories", // 13
  "Charles Dickens novels", // 13
  "Cycling disciplines", // 13
  "Major world peninsulas", // 13
  "Music streaming services", // 13
  "Music tempo markings", // 13
  "Pottery types", // 13
  "Programming paradigms", // 13
  "South American capitals", // 13
  "States of matter", // 13
  "Street Fighter games", // 13
  "Types of BBQ sauce", // 13
  "US states bordering the Atlantic Ocean", // 13
  "Ancient Persian Kings", // 14
  "Bears", // 14
  "Big cats", // 14
  "Greek epics", // 14
  "Human endocrine glands", // 14
  "Noble gases", // 14
  "Oceanian countries", // 14
  "Soccer positions", // 14
  "Table tennis equipment", // 14
  "Types of dried meat", // 14
  "Winter Olympic sports", // 14
  "Electronic music genres", // 15
  "Famous music festivals", // 15
  "Greek tragedies", // 15
  "James Bond Movies", // 15
  "Milk alternatives", // 15
  "Mongol Khans", // 15
  "Music production software", // 15
  "Pink Floyd albums", // 15
  "Printmaking techniques", // 15
  "Taxonomic ranks", // 15
  "Taylor Swift albums", // 15
  "Tennis strokes", // 15
  "TV animation networks", // 15
  "Types of fossils", // 15
  "Ancient Mesopotamian Civilizations", // 16
  "Ancient Mesopotamian Rulers", // 16
  "Australian states and territories", // 16
  "Battle royale games", // 16
  "Electric guitar models", // 16
  "Gymnastics events", // 16
  "Half-human half-animal creatures", // 16
  "Major professional sports leagues", // 16
]);

// STEP 9: the categories in play are EXACTLY the curated, complete lists (blitzLists.json). Everything
// above (RAW_CATEGORIES, the quarantine, the bounded filter) is kept for tooling, not for play.
// BA1 (oct2): BENCHED — curated lists a median player can't name 3 of in 30 s more than half the time
// (bot-playtest sim: Japanese shoguns 1.00, Inca emperors 0.99, Skyrim races 0.75, ...). Kept in
// blitzLists.json (tooling, the judge), out of rotation.
const BENCHED = new Set([
  // oct17 (Andy: "i know 0 'cartoon network shows'"): fails EASY — a round you can't open is a dead round.
  'Cartoon Network shows',
  // oct15 audit 2: near-duplicates, dull brand lists, phrase-heavy or unbounded answers.
  "Popular baby names", "Words ending in -OLOGY", "Things you do in winter", "Things your mom tells you to do",
  "Things at a cookout", "Things in a car's cup holder", "Things you'd find in a treasure chest",
  "Grocery store chains", "Ice cream brands", "Things that are free", "Things in a haunted house",
  "Emoji people use", "Sit-down restaurant chains", "Things in a laundry room",
  'Japanese shoguns', 'Inca emperors', 'Skyrim races', 'Minecraft Ore Blocks', 'Dark Souls 1 bosses',
  "Donkey Kong's Kong family", 'Pokémon starters',
  // Andy oct15 night "FUN categories - think for the user, easy to answer ... dont make them too close (us states and us
  // states that start with n) ... an example of whats not fun is among us tasks": benched, kept in blitzLists.json.
  // NOT FUN — lore-deep or specialist:
  'Among Us tasks (The Skeld)', 'Portal test elements', 'Half-Life enemies', 'Half-Life weapons', 'Stardew Valley villagers',
  'Declaration of Independence signers', 'NCAA Division I conferences', 'Russian tsars', 'Rugby union positions',
  'Boxing weight classes', 'Musical note values', 'Major and minor keys', 'Parts of a plant cell', 'Types of blood cells',
  'Japanese prefectures', 'Irish counties', 'Mexican states', 'Heisman Trophy Winners', 'NBA arenas', 'NFL stadiums',
  'Tennis Slams & Masters 1000s', 'F1 circuits (2026 calendar)', 'Sherlock Holmes stories',
  // TOO CLOSE to a broader list that stays (one per family):
  'US states starting with M', 'US states starting with N', 'US states on the Atlantic coast', 'US states bordering Canada',
  'Countries starting with B', 'Countries starting with C', 'Countries starting with M', 'Countries starting with P',
  'Countries starting with T', 'Countries starting with S', 'Organs of the human digestive system',
  // Andy oct15 morning "fine tune categories (be strict - i want good ones)": out go schoolwork (bones, elements,
  // moon phases), lists only a specialist finishes (capitals, national parks, Roman emperors), trivial ones nobody
  // races on (days of the week, 3 Neapolitan flavours), and the extra rhyme / word-start / country lists (6 rhymes stay).
  'Colors in Spanish', 'Months in Spanish', 'Numbers from one to twenty (spelled out)',
  'Palindromes (same backwards)', 'Rhymes with BOOK (-OOK)', 'Rhymes with BUG (-UG)', 'Rhymes with CLOCK (-OCK)',
  'Rhymes with COOL (-OOL)', 'Rhymes with CRASH (-ASH)', 'Rhymes with HOUSE (-OUSE)', 'Rhymes with JUMP (-UMP)',
  'Rhymes with THINK (-INK)', 'Rhymes with FUN (-UN)', 'Words ending in -BOARD', 'Words ending in -PHONE',
  'Words starting with RAIN', 'Words starting with PAN', 'Apollo missions', 'Birthstones', 'Bones of the human body',
  'First 20 elements of the periodic table', 'Human body systems', 'Layers of the Earth', 'Major human organs',
  'Noble gases', 'Phases of the Moon', 'Polygons with 3 to 12 sides', 'Primary & secondary colors',
  'States of matter', 'Types of human teeth', 'Units of time', '3D shapes', 'African countries',
  'Latin American countries', 'Middle Eastern countries', 'Countries of Oceania', 'European national capitals',
  'Days of the week', 'NATO phonetic alphabet', 'US National Parks', 'US state capitals',
  'Wonders of the World (Ancient & New 7)', 'Fellowship of the Ring members', 'Studio Ghibli Movies',
  'James Bond films', 'Rocky & Creed films', 'Harry Potter films', 'Marvel Infinity Saga films',
  'Peanuts characters', 'Chronicles of Narnia books', 'Shakespeare plays', 'American football positions',
  'Soccer positions', 'F1 teams (2026 grid)', 'MLS teams', 'WNBA teams', 'Olympic track and field events',
  'Call of Duty games', 'Resident Evil games', 'Minecraft potions', 'Monopoly properties (US board)',
  'Playing card ranks', 'Poker hands', 'Hawaiian islands', 'Neapolitan ice cream flavors', 'The five basic tastes',
  'Food groups', 'McDonaldland characters', 'Pumpkin spice spices', 'Windows versions', 'Egyptian gods',
  'Greek Titans', 'Roman gods', 'Greek alphabet letters', 'Roman emperors', 'US First Ladies',
  // Andy oct15 afternoon "months of the year are easy but way too dumb, there are set answers and no skill, movie characters
  // is also a horrible category ... go for EASY and FUNNY": out go every FIXED set (months, rainbow, zodiac, band
  // members, numbered film series) and every single movie / show / game character ROSTER. Open, everyday pools stay.
  'Months of the year', 'Colors of the rainbow', 'Continents', 'Directions on a compass', 'Olympic ring colors',
  'Seven deadly sins', 'Zodiac signs', 'Chinese zodiac animals', "Santa's reindeer", "Snow White's seven dwarfs",
  'Do-Re-Mi syllables', 'Counting to ten in Spanish', 'Original Power Rangers colors', "M&M's colors",
  'Infinity Stones', 'Hogwarts houses & founders', 'Horcruxes', 'The five senses', 'Starbucks cup sizes',
  'Steak doneness levels', 'Uno action cards', 'Chess pieces', 'Pac-Man ghosts', 'Rock Paper Scissors Lizard Spock',
  'Friends main six', 'The original six Avengers', 'Beatles members', 'BLACKPINK members', 'BTS members',
  'One Direction members', 'Spice Girls', 'Weasley siblings & parents', 'Eevee & its evolutions', 'Monopoly tokens',
  'US coins', 'Faces on US money', 'The Thirteen Colonies', 'US federal holidays', 'The 12 Days of Christmas gifts',
  'Scooby-Doo gang', 'Stranger Things kids', 'Inside Out emotions', 'Swimming strokes', 'Baseball positions',
  'Basketball positions', 'Golf scoring terms', 'Pokémon types', 'Harry Potter books', 'Fast & Furious films',
  'Jurassic Park & World films', 'Ice Age films', 'Saw films', 'Scream films', 'Final Destination films',
  'Star Wars theatrical films', 'Taylor Swift studio albums', 'Countries ending in -STAN',
  'Countries with LAND in the name', 'Australian states & territories', 'Canadian provinces & territories',
  'Grand Theft Auto games', 'FIFA & EA FC games', 'iPhone models', 'Disney princesses', 'Aladdin characters',
  'Avatar: The Last Airbender characters', 'Beauty and the Beast characters', 'Cars characters',
  'Despicable Me characters', "Encanto's Madrigal family", 'Finding Nemo characters', 'Frozen characters',
  'Kung Fu Panda characters', 'The Lion King characters', 'The Little Mermaid characters', 'Moana characters',
  'Monsters, Inc. characters', 'Peter Pan characters', 'Shrek characters', 'Toy Story characters',
  'The Incredibles characters', 'PAW Patrol team', 'Phineas and Ferb characters', 'Powerpuff Girls characters',
  'Rugrats characters', 'SpongeBob characters', 'The Simpsons family', 'Looney Tunes characters',
  'Mickey Mouse & friends', 'The Muppets', 'Sesame Street characters', 'Hocus Pocus characters',
  'Home Alone characters', 'Hotel Transylvania characters', 'Ghostbusters characters',
  'The Nightmare Before Christmas characters', 'The Addams Family', 'Alice in Wonderland characters',
  'The Wizard of Oz characters', 'Winnie the Pooh characters', 'Justice League members',
  'Clue suspects, weapons & rooms', 'Teenage Mutant Ninja Turtles characters', 'Mario characters',
  'Sonic characters', 'Apex Legends legends', 'League of Legends Champions', 'Overwatch heroes', 'Valorant agents',
  'Street Fighter fighters', 'Super Smash Bros. fighters', "Five Nights at Freddy's animatronics", 'Among Us colors',
  'Angry Birds birds', 'Universal classic monsters', 'Greek Olympian gods', 'Norse gods and goddesses',
  'Harry Potter spells', 'Roald Dahl books', 'Pixar feature films', 'DreamWorks animated films',
  'Super Mario power-ups', 'Mario Kart items', 'Minecraft biomes', 'Popular Roblox games',
  // oct15 afternoon strict audit (EASY + FUNNY + WINNABLE): fixed team rosters, niche franchise lists, near-duplicates,
  // weak places — and every RHYME list (they matched spelling, not sound: "great" scored as a rhyme for CAT)
  'Planets & dwarf planets', 'South American countries', '3-letter body parts', 'Winter Olympic sports',
  'Sports played with a racket', 'Keyboard keys (not letters or numbers)', 'NBA teams', 'NFL teams', 'NHL teams',
  'MLB teams', 'Premier League clubs (all-time)', 'US presidents', 'School subjects', 'Asian countries',
  'Citrus fruits', 'Nuts', 'Cereal mascots', 'Fast food mascots', 'Girl Scout cookies', 'Pokemon from Gen 1',
  'Minecraft mobs', 'Minecraft tools & weapons', 'Taco Bell menu items', "McDonald's menu items",
  'Nintendo, PlayStation, Xbox & Sega consoles', 'Instruments in an orchestra', 'Sharks', 'Dinosaurs',
  'Martial arts', 'Baby animal names', 'Shades of blue', 'Famous people named Chris', 'Famous bears',
  'Words ending in -CAKE', 'Words ending in -DOG', 'Body parts you have two of', 'Things on your face', 'Big cats',
  'Things at the mall', "Things you'd find at a sleepover", 'Christmas decorations', 'Things at a movie theater',
  "Things you'd find at a carnival", "Things in a teacher's desk", "Things at the dentist's office",
  'Things in a hospital', 'Things that grow back', 'Things that beep', 'Things that have a remote',
  'Social media apps', 'Easter things', 'Ways to say hello around the world', 'Rhymes with JUMP (-UMP)',
  'Rhymes with THINK (-INK)', 'Rhymes with NIGHT (-IGHT)', 'Rhymes with COOL (-OOL)', 'Rhymes with CRASH (-ASH)',
  'Rhymes with BOOK (-OOK)', 'Rhymes with CAKE (-AKE)', 'Rhymes with BEE (-EE)', 'Rhymes with BUG (-UG)',
  'Rhymes with DOG (-OG)', 'Rhymes with SNACK (-ACK)', 'Rhymes with CLOCK (-OCK)', 'Rhymes with HOUSE (-OUSE)',
  'Rhymes with CAT (-AT)', 'Rhymes with FUN (-UN)',
  // Andy oct16 "go for funnier ... nothing TOO brain dead (if its brain dead, then it especially has to be like HELLA EASY
  // to get a bunch of answers, else delete)": the UNHINGED pack comes in; out go the bland object/inventory lists nobody
  // laughs at and that aren't instant to fill (the hella-easy everyday ones — Fruits, Pets, Pizza toppings — stay).
  'English & British monarchs', 'Names for grandparents', 'Berries', 'Tropical fruits', 'Things with horns or antlers',
  'Things with a shell', 'Things with scales', 'Things in a pond', 'Things that spin', 'Things with strings',
  'Things you plug in', 'Things that run on batteries', 'Things with a screen', 'Things with buttons',
  'Things you can fold', 'Things you can inflate', 'Things you can climb', 'Things that come in pairs',
  'Things in a basement', 'Things in a garage', 'Things on a fridge door', 'Things on a kitchen counter',
  'Things that come in a can', 'Foods that come in a box', "Things you'd find in a soup", 'Car parts',
  'Kitchen appliances', 'Things at a hotel', 'Things at the vet', 'Things a cowboy would have', 'Things at a circus',
  'Things in a castle', 'Summer Olympic sports', 'Types of hats', 'Things you need to move house', 'Card games',
  'Animals that live in trees',
  // Andy oct17 play-test "you cant be to vague (like asking how or why - reasons for not turning in homework? 'grandma
  // died' works, but you dont have it ... things that break easily (items, objects, theoretical items are much better)":
  // every prompt whose answers are SENTENCES (excuses, lies, reasons, actions) is out — a list can't hold them all.
  'Excuses for not doing your homework', 'Lies adults tell kids', 'Red flags on a first date',
  "Things that get you sent to the principal's office", 'Things that can ruin a friendship', 'Ways to end up in the ER',
  'Things that cause emotional damage', 'Things kids get grounded for', "Reasons to go to the nurse's office",
  'Things you do in class instead of listening',
  // ...and the prompts where ANY object/place fits (oct17 blind probe: 3am buys 75% of honest guesses missed, scams 52%,
  // just a phase 43%, worst gifts 43%, places to fall asleep 40%, betray you 40%) — no list can be complete.
  'Suspicious things to buy at 3am', 'Things that are a scam', 'Things that are just a phase', 'Gifts nobody wants',
  "Places you shouldn't fall asleep", 'Things that betray you',
  // Andy oct20 "'robots' is a horrible category on category blitz you'll need to do a bit better than that": out go the
  // textbook / grocery-aisle lists everyone has seen in every party game (a fruit, a bird, a job, things that are round),
  // each swapped 1-for-1 in its own pack for a niche, funnier noun list (claude/blitz-niche, blind-probed).
  'Famous robots', 'Superheroes', 'Fruits', 'Vegetables', 'Desserts', 'Snack foods', 'Types of bread', 'Types of cheese',
  'Types of pasta', 'Foods that are green', 'Foods that are orange', 'Kitchen utensils', 'Birds', 'Insects', 'Pets',
  'Farm animals', 'Flowers', 'Rooms in a house', 'Types of weather', 'Things that are round', 'Things that are cold',
  'Things that are sticky', 'Music genres', 'Musical instruments', 'Jobs', 'Clothing', 'Hobbies', 'Things that are fluffy',
  'Things that are loud', 'Things that are squishy', 'Sports with a ball',
]);
const CATEGORIES = BLITZ_LISTS.NAMES.filter((c) => !BENCHED.has(c));
const PACK_IDS = (() => {
  const n = {};
  for (const name of CATEGORIES) { // in-play lists only (oct15 afternoon: a pack whose lists are all benched is not offered)
    const p = BLITZ_LISTS.listFor(name).pack;
    if (p) n[p] = (n[p] || 0) + 1;
  }
  return Object.keys(n).filter((p) => n[p] >= 3).sort(); // 3 = TOTAL_ROUNDS (declared below)
})();
// Pack of each curated category, and the packs offered to players: only a pack with enough curated
// categories to fill a game (TOTAL_ROUNDS) exists at all — NO EMPTY PACKS.
const CURATED_PACK = {};
for (const c of CATEGORIES) CURATED_PACK[c] = BLITZ_LISTS.listFor(c).pack || null;

/* ============================ CATEGORY TIERS ============================ */
// Every category is tiered by BREADTH so the Daily can escalate (round 1 broad ->
// round 2 medium -> round 3 niche) and regular rooms can weight toward broad.
//   Tier 1 BROAD  - nearly anyone names 5+ (Fruits, Animals, Tools in a toolbox)
//   Tier 2 MEDIUM - most name 2-3 (Apple products, Sushi types, European capitals)
//   Tier 3 NICHE  - enthusiasts only (Half-Life enemies, MLS teams, Roman emperors)
// Answer-list SIZE is a weak proxy (a tiny list like "States of matter" is broad; a
// small list like "Pac-Man ghosts" is niche), so tiers are assigned by TOPIC: an
// explicit broad set, a mainstream-franchise medium override, then niche
// franchise/specialist patterns + explicit niche, defaulting to medium.
const TIER_BROAD = new Set([
  // food
  'Fruits', 'Vegetables', 'Pizza toppings', 'Ice cream flavors', 'Candy bars', 'Cereal brands',
  'Soda brands', 'Fast food chains', 'Breakfast foods', 'Types of bread', 'Types of cheese',
  'Types of pasta', 'Coffee drinks', 'Types of tea', 'Types of cake', 'Types of pie', 'Types of cookies',
  'Cooking methods', 'Kitchen utensils', 'Sandwich types', 'Types of soup', 'Types of berries',
  "McDonald's menu items", 'Starbucks drinks', 'Cocktails', 'International cuisines', 'Types of seafood',
  'Types of eggs', 'Popular condiments', 'Chip & snack brands', 'Frozen treats',
  'School cafeteria foods', 'Things that come in a vending machine', 'Things with a drive-through',
  // animals / nature
  'Farm animals', 'Zoo animals', 'Jungle animals', 'Ocean animals', 'Big cats', 'Bears', 'Cat breeds',
  'Dog breeds', 'Birds', 'Insects', 'Flowers', 'Trees', 'Dinosaurs', 'Fish', 'Reptiles and amphibians',
  'Primates', 'Marine mammals', 'Rodents', 'Houseplants', 'Herbs and spices', 'Root vegetables',
  'Nuts and seeds', 'Weather phenomena', 'Types of Natural Disasters', 'Gemstones', 'Horses and ponies',
  'Wild animals of the desert', 'Wild animals of the savanna',
  // world / geography basics
  'Continents', 'Months of the year', 'Planets in our solar system', 'Zodiac signs', 'World oceans',
  'US states', 'Wonders of the World',
  // science basics
  'Body parts', 'Shapes', 'States of matter', 'Human organs', 'Units of measurement', 'Human body systems',
  // sports basics
  'Sports', 'Types of sports balls', 'Olympic sports', 'Martial arts', 'Chess pieces', 'Water sports',
  'Winter Olympic sports',
  // tech / brands everyone uses
  'Tools in a toolbox', 'Office supplies', 'Phone brands', 'Apple products', 'Social media platforms',
  'Web browsers', 'Car brands', 'Video streaming services', 'Subscription services', 'Shoe brands',
  // movies / everyday pop culture
  'Disney movies', 'Disney princesses', 'Superheroes', 'Halloween costumes', 'Horror movies',
  'Pixar movies', 'Animated Movies',
  // music basics
  'Musical instruments', 'String instruments', 'Percussion instruments', 'Musical notes',
  // art basics
  'Colors', 'Drawing tools', 'Painting tools',
  // tv basics
  'TV networks', 'Reality TV shows', 'Game shows', 'Talk shows', 'Cooking shows',
  // BA1 (oct2): STEP 9 cut play to the curated lists, and only 2 of the names above survived — so
  // "US states" and "Human body systems" were each in ~69% of games (TIER_WEIGHTS gives tier 1 half
  // of every draw). These curated, broad lists spread it: the most common category falls to ~11%.
  'Asian countries', 'European national capitals', 'African countries', 'US state capitals', 'US presidents',
  'Summer Olympic sports', 'Major human organs', 'Pixar feature films', 'Latin American countries',
  'NBA teams', 'NFL teams', 'English & British monarchs',
  // oct13 content batch (Andy "more categories for Blitz"): closed lists anyone can name a few of
  'Planets & dwarf planets', 'Phases of the Moon', 'Canadian provinces & territories', 'South American countries',
  // oct14 batch (Andy "more categories … all easy so all players can go")
  "Santa's reindeer", 'European countries', 'Countries starting with S', 'Baseball positions',
  // oct14 batch 2 (Andy "we need more categories (like way more - but easy ones only)"): things nearly anyone grew up with
  'Inside Out emotions', 'Frozen characters', 'The Lion King characters', 'Toy Story characters', 'Shrek characters',
  'Finding Nemo characters', 'SpongeBob characters', 'The Simpsons family', 'PAW Patrol team',
  'Teenage Mutant Ninja Turtles characters', 'Looney Tunes characters', 'Mickey Mouse & friends', 'Sesame Street characters',
  'The Muppets', 'Harry Potter films', 'Harry Potter books', 'Winnie the Pooh characters', 'The Wizard of Oz characters',
  'Alice in Wonderland characters', 'Chess pieces', 'Playing card ranks', 'Poker hands', 'Monopoly tokens', 'Soccer positions',
  'Continents', 'Days of the week', 'Months of the year', 'US states starting with M', 'US states starting with N',
  'Colors of the rainbow', 'Units of time', 'Seven deadly sins', 'Countries starting with B', 'Countries starting with C',
  'Countries starting with M', 'Countries starting with P', 'Countries starting with T',
  // oct15 batch (Andy "more categories … fun ones, like holiday"): HOLIDAYS + FOOD packs, cartoons, party games
  'The Addams Family', 'Scooby-Doo gang', 'US federal holidays', 'Hotel Transylvania characters', 'Home Alone characters',
  "M&M's colors", 'Steak doneness levels', 'Starbucks cup sizes', 'The five basic tastes', 'Food groups', 'Neapolitan ice cream flavors',
  "Snow White's seven dwarfs", 'Monsters, Inc. characters', 'The Incredibles characters', 'Despicable Me characters', 'Moana characters',
  "Encanto's Madrigal family", 'Aladdin characters', 'The Little Mermaid characters', 'Beauty and the Beast characters', 'Peter Pan characters',
  'Cars characters', 'Kung Fu Panda characters', 'Powerpuff Girls characters', 'Original Power Rangers colors', 'Peanuts characters',
  'The original six Avengers', 'Do-Re-Mi syllables', 'Olympic ring colors', 'The five senses', 'Primary & secondary colors', 'Layers of the Earth',
  'States of matter', 'Uno action cards', 'Rock Paper Scissors Lizard Spock', 'Spice Girls', 'One Direction members',
  // oct15 night batch (Andy "A LOT ... easy ... FUN"): spam-able wordplay, rosters everyone knows, nostalgia
  'Rhymes with JUMP (-UMP)', 'Rhymes with THINK (-INK)', 'Rhymes with NIGHT (-IGHT)', 'Rhymes with COOL (-OOL)', 'Words ending in -OO',
  'Rhymes with CRASH (-ASH)', 'Rhymes with BOOK (-OOK)', 'Words with a double Z', '3-letter animals', '3-letter body parts',
  'Numbers from one to twenty (spelled out)', 'Keyboard keys (not letters or numbers)', 'Animal sounds', 'Baby animal names',
  'Counting to ten in Spanish', 'Colors in Spanish', 'Countries ending in -STAN', 'Countries with LAND in the name',
  'Friends main six', 'Stranger Things kids', 'Rocky & Creed films', 'Jurassic Park & World films', 'Ice Age films', 'Saw films',
  'iPhone models', 'Windows versions', 'School subjects', 'Things on your face', 'Fast food mascots', 'Types of pasta',
  'Coffee drinks', 'Sports played with a racket', 'Swimming strokes', 'Martial arts', 'Instruments in an orchestra',
  'Classic board games', 'Card games', 'Big cats', 'Ways to say hello around the world',
  'Rhymes with CAKE (-AKE)', 'Rhymes with BEE (-EE)', 'Rhymes with BUG (-UG)', 'Rhymes with DOG (-OG)', 'Palindromes (same backwards)',
  'Words starting with SNOW', 'Words starting with FIRE', 'Words starting with SUN', 'Car brands', 'Fast food chains', 'Soda brands',
  'Candy brands', 'Breakfast cereals', 'Social media apps', 'Streaming services', 'Rooms in a house', 'Types of weather',
  'Kitchen appliances', 'Disney villains', 'Directions on a compass', 'US coins', 'Scream films',
  'Words ending in -BALL', 'Words ending in -FISH', 'Words ending in -BOARD', 'Words ending in -PHONE', 'Words ending in -CAKE',
  'Words ending in -DOG', 'Dog breeds', 'Sharks', 'Dinosaurs', 'Berries', 'Citrus fruits', 'Nuts', '3D shapes',
  'Body parts you have two of', 'Phineas and Ferb characters', 'DreamWorks animated films', 'Popular Roblox games', 'Italian brainrot characters',
  'Words ending in -MAN', 'Rhymes with SNACK (-ACK)', 'Rhymes with CLOCK (-OCK)', 'Rhymes with HOUSE (-OUSE)', 'Superpowers', 'Mythical creatures',
  'Pizza toppings', 'Ice cream flavors', 'Sandwiches', 'Insects', 'Music genres', 'Thanksgiving dinner foods', 'Christmas decorations',
  "Valentine's Day things", 'Easter things',
  'Rhymes with CAT (-AT)', 'Rhymes with FUN (-UN)', 'Disney Channel shows', 'Nickelodeon shows', 'Cartoon Network shows',
  'Playground equipment', 'Amusement park rides', 'Classic toys', 'Types of hats', 'Types of shoes', 'Shades of blue',
  'Horror movie villains', "McDonald's menu items", 'Taco Bell menu items', 'Kitchen utensils', 'Types of bread', 'Types of cheese', 'Dance styles', 'School supplies', 'Things in a bathroom', 'Car parts',
  'Famous cartoon dogs', 'Famous cartoon cats', 'Famous bears', 'Famous people named Chris', 'Farm animals', 'Sea creatures', 'Vegetables', 'Tropical fruits', 'Things you find at the beach', 'Things with wheels', 'Words starting with RAIN', 'Words starting with PAN',
  'Desserts', 'Breakfast foods', 'Things in a fridge', 'Camping gear', 'Pets', 'Jobs', 'Clothing', 'Birds', 'Things at a birthday party', 'Things that are sticky',
  'Superheroes', 'Famous robots', 'Video game characters', 'Things that are round', 'Things in space', 'Things with buttons', 'Things people are scared of', 'Flowers', 'Snack foods', 'Comic book sound effects',
  // oct15 afternoon (Andy "EASY and FUNNY ... A LOT more"): Feud-style everyday lists, describe-it lists, teen life
  'Chip flavors', 'Sit-down restaurant chains', 'Toy brands', 'Grocery store chains', 'Ice cream brands',
  'Things your mom tells you to do', "Things in a dad's toolbox", 'Things at a family reunion',
  'Things in a medicine cabinet', 'Things in a laundry room', 'Things that break easily',
  "Things in a car's cup holder", 'Things in a basement', 'Things you get for your birthday',
  'Things you need to move house', 'Things at the vet', "Things you'd see at a yard sale", 'Things on a fridge door',
  'Things on a kitchen counter', "Things at grandma's house", 'Things a baby needs', 'Things a pirate would have',
  'Things a wizard would carry', 'Things in a haunted house', 'Things in a castle', 'Things a superhero needs',
  "Things in a spy's briefcase", "Things you'd see in the jungle", "Things you'd see in a desert",
  'Things at a magic show', 'Things in a video game', 'Things in a fairy tale', 'Things a villain would have',
  'Things at a circus', 'Things in an arcade', 'Things a cowboy would have', "Things you'd find in a treasure chest",
  'Internet slang', 'Emoji people use', 'Field trip places', 'Things you do in class instead of listening',
  "Things you'd find under your bed", 'Things in your pocket', 'Ways to say goodbye', 'Things that are free',
  'Things people are addicted to', 'Things that are expensive', 'Things you wait in line for',
  'Things that make noise at night', 'Things on a school bus', 'Things that need a password',
  'Things at a school dance', 'Things in a lost and found', 'Popular dog & cat names', 'Popular baby names',
  'Names for grandparents', 'Things you call your friends', 'Cute nicknames for your crush',
  'Words starting with SUPER', 'Words with HOUSE in them', 'Words with POP in them', 'Words with EGG in them',
  'Words ending in -OLOGY', 'Words starting with STAR', 'Words ending in -HEAD', 'Words starting with BACK',
  'Words starting with AIR', 'Words starting with WATER', 'Words starting with HOT',
  'Animals with stripes', 'Animals with spots', 'Animals that live in trees', "Animals you'd find in Australia",
  'Slimy things', 'Things with horns or antlers', 'Animals that would make terrible pets', 'Things with a shell',
  'Things that sting', 'Things that glow', 'Things in a pond', 'Things with wings', 'Things that grow back',
  'Things that lay eggs', 'Things with a tail', 'Things with scales',
  'Sports with a ball', 'Things you can ride', 'Things you can kick', 'Things you can throw',
  'Games you play at recess', 'Hobbies', 'Things people collect', 'Sports equipment', 'Things with strings',
  'Things with a screen', 'Things that run on batteries', 'Musical instruments', 'Things that spin',
  'Things you can fold', 'Things you can inflate', 'Things you can climb', 'Foods you can deep fry',
  'Foods that come in a box', 'Things you put on a burger', 'Things you can put in a taco', 'Fruits',
  'Drinks (no alcohol)', 'Things that taste sour', 'Things that taste sweet', 'Things at a Christmas party',
  'Things you see on Halloween', 'Things you do in the summer', 'Things you do in winter', 'Things you see in fall',
  'Fourth of July things', 'Things at a cookout', "Foods you'd find at a buffet",
  'Cartoon characters', 'Animated movies', 'Famous duos', 'Celebrities known by one name',
  'Famous YouTubers & streamers', 'Popular video games', 'Apps on your phone', 'Famous TV shows',
  'Things from the 2010s', 'Clothing & shoe brands', 'Famous rappers', 'Famous singers', 'Famous athletes',
  'Movie villains', 'Movie franchises', 'Stores at the mall',
  "Things you'd see at the zoo", 'Things at a water park', 'Things at a movie theater', 'Things in a classroom',
  'Things at the mall', "Things you'd see on a road trip", 'Things at the gym', 'Things you do at the beach',
  "Things you do when you're bored", 'Things you do before bed', 'Things you do in the morning',
  "Things at the dentist's office", 'Things in a garage', 'Things at a hotel', 'Things at a restaurant',
  'Things at a football game', 'Ice cream toppings', 'Things you put on toast', "Things you shouldn't microwave",
  'Things you can put ketchup on', 'Foods you eat with a spoon', 'Foods that come on a stick',
  "Things you'd find in a soup", 'Things a dog would eat', "Things you'd put in a time capsule",
  "Things you'd buy with a million dollars", "Things you'd take to space", 'Things that would ruin a picnic',
  'Movie theater snacks', 'Things you can make with eggs', 'Things you put in a smoothie',
  "Things you'd hide from your parents",
  'Things in a junk drawer', "Things in grandma's purse", "Things in a teacher's desk", 'Things in a backpack',
  "Things you'd find at a gas station", "Things you'd find at a carnival", "Things you'd find at a wedding",
  "Things you'd find at an airport", "Things you'd find at Walmart", "Things you'd find at a sleepover",
  'Things you lose all the time', 'Things that beep', 'Things that come in pairs', 'Things you plug in',
  'Things that have a remote', 'Things in a hospital', 'Foods that are crunchy', 'Foods that are orange',
  'Foods that are green', 'Foods that are spicy', 'Foods you eat with your hands', 'Things that are cold',
  'Things that are loud', 'Things that are squishy', 'Things that are fluffy', 'Things you can pop',
  'Things that melt', 'Things that bounce', 'Things that smell bad', 'Things that come in a can',
  "Things you'd bring to a desert island", "Things you'd need in a zombie apocalypse",
  'Things kids get grounded for', "Things in a teenager's bedroom", 'Things you do on your phone',
  'Things you send in a group chat', 'Things that make you sneeze', 'Hot dog toppings', 'Things you dip fries in',
  'Animals that would be terrifying if huge', 'Fair & carnival foods', 'School cafeteria foods',
  'Halloween costumes', 'Sleepover activities', "Reasons to go to the nurse's office", 'Household chores',
  // oct21 niche swap (Andy oct20 "'robots' is a horrible category"): everyone can open these, so they rank broad
  'Foods that stain your fingers', 'Foods that make your breath stink', 'Foods that make you fart', 'Foods named after places',
  'Foods that come in a tube', 'Foods that jiggle', 'Foods with holes in them', 'Foods you peel before eating',
  'Foods that go bad fast', 'Foods that are basically just sugar', 'Animals that could kill you', 'Things that explode',
  'Things that leak', 'Things that are see-through', "Things in a mad scientist's lab", 'Animals that live underground',
  "Things you'd find in a swamp", 'Animals that eat bugs', 'Things that are smaller than an ant', 'Things with tentacles',
  'Famous sidekicks', 'Bald characters', "Nursery rhymes & kids' songs", 'Songs that have their own dance',
  'Things at a crime scene', "Things you'd find in jail", 'Things people wear at work', 'Things that are slippery',
  'Things that squeak', "Things in a principal's office", 'Sports injuries',
]);
// Mainstream franchises where naming a few is EASY (not enthusiasts-only): they
// match a niche franchise pattern below but belong in MEDIUM, not NICHE.
const TIER_MEDIUM_OVERRIDE = new Set([
  'Marvel Superheroes', 'Star Wars Characters', 'Star Wars Ships', 'Star Wars Planets',
  'Mario characters', 'Friends Characters', 'The Office characters', 'Breaking Bad characters',
  'Lord of the Rings characters', 'Batman Characters', 'Batman villains', 'Stranger Things characters',
  'James Bond Movies', 'Harry Potter Characters', 'Harry Potter Spells', 'Pokemon from Gen 1',
  'Marvel Cinematic Universe Villains', 'Anime Villains', 'Greek gods', 'Studio Ghibli Movies',
  'Pokémon types', // oct13: everyone knows fire / water / grass — the Pokémon pattern would file it as niche
  'Marvel Infinity Saga films', 'Taylor Swift studio albums', // oct14: mainstream — the franchise patterns would file them as niche
  'Roman gods', 'Egyptian gods', 'Roald Dahl books', 'Chronicles of Narnia books', 'Clue suspects, weapons & rooms', // oct14 batch 2
  'Golf scoring terms', 'Hawaiian islands',
  'Beatles members', 'Super Mario power-ups', 'Sonic characters', // oct15: mainstream — the franchise patterns would file them as niche
  'Mario characters', // oct15 night: everyone names five — the \bmario\b pattern would file it as niche
]);
// Explicit niche (specialist/deep-cut) not always caught by the franchise patterns.
const TIER_NICHE = new Set([
  'Video game villains', 'Video Game Genres', 'Nintendo consoles and handhelds', 'Video game hardware',
  'Video game consoles', 'TV animation networks', 'TV award shows', 'Music awards', 'Major record labels',
  'Iconic albums', 'Classical composers', 'Boy bands', 'Classic rock artists', 'Guitar brands',
  'Famous paintings', 'Famous museums', 'Art movements', 'Roman gods', 'Egyptian gods', 'Norse gods',
  'Greek heroes', 'Greek monsters and beasts', 'Greek Titans', 'Trojan War figures',
  'Japanese yokai', 'US First Ladies', 'US Founding Fathers', 'Roman emperors', 'Egyptian pharaohs',
  'Renaissance figures', 'World War II battles', 'Medieval titles', 'Ancient Empires', 'Famous explorers',
  'British monarchs', 'US presidents', 'Subatomic particles', 'Types of electromagnetic radiation',
  'Programming languages', 'Computer ports and connectors', 'Cryptocurrencies',
  'File sharing and cloud storage services', 'Formula 1 constructors', 'Active Formula 1 tracks',
  'MLS teams', 'NFL teams', 'NBA teams', 'NHL teams', 'WNBA teams', 'English Premier League clubs',
  'Major League Baseball teams', 'Major League Baseball awards', 'Active NBA Arenas', 'Active NFL stadiums',
  'Grand Slam tennis tournaments', 'Soccer clubs', 'Professional tennis tournaments',
  'Scandinavian and Nordic countries', 'Central American countries', 'Caribbean countries',
  'Oceanian countries', 'Famous volcanoes', 'US states bordering the Pacific Ocean',
  'Great Lakes of North America', 'Harry Potter books', 'Roald Dahl books', 'Dystopian novels',
  'Literary devices', 'Shakespeare plays', 'Taylor Swift albums', 'Beatles songs',
  'Naruto characters', 'Dragon Ball characters', 'One Piece characters',
  'Elden Ring bosses', 'Half-Life enemies', 'Half-Life weapons', 'Team Fortress 2 classes', 'Pac-Man ghosts',
  'Genshin Impact playable characters', 'League of Legends Champions',
  // BA1 (oct2): specialist lists that defaulted to MEDIUM
  'Boxing weight classes', 'Major and minor keys',
  // oct13 content batch
  'Mexican states', 'Countries of Oceania',
]);
// Niche franchise/specialist keyword patterns (case-insensitive).
const TIER_NICHE_PATTERNS = [
  /pac-?man|among us|team fortress|mortal kombat|the sims|street fighter|battle royale|minecraft|elden ring|fallout|grand theft auto|resident evil|skyrim|metroid|valorant|call of duty|pok[eé]mon|half-?life|fall guys|final fantasy|\bportal\b|apex legends|donkey kong|dark souls|fortnite|sonic|stardew|angry birds|zelda|\bmario\b|\bhalo\b|overwatch|kingdom hearts|tekken|genshin|league of legends|smash bros|animal crossing|roblox|kombat|playstation|nintendo switch|fighting game/i,
  /naruto|dragon ball|one piece|stranger things|breaking bad|the office|\bfriends\b|lord of the rings|studio ghibli|james bond|star wars|\bmarvel\b|\bbatman\b|percy jackson|hbo series|anime villain/i,
  /beatles|taylor swift|roald dahl|shakespeare|dystopian|record label|electronic music/i,
  /\bmls\b|\bnfl\b|\bnba\b|\bnhl\b|\bwnba\b|major league baseball|\bmlb\b|premier league|formula 1|\bf1\b|soccer club|grand slam|arenas|stadiums|constructors|\btracks\b|professional tennis tournament/i,
  /roman emperor|egyptian pharaoh|renaissance|founding father|first ladies|world war|medieval title|ancient empire|greek titan|norse god|hindu deit|egyptian god|greek god|greek hero|greek monster|trojan|yokai|arthurian|knights of the round|subatomic|electromagnetic|programming language|computer ports|cryptocurrenc|scandinavian|central american|caribbean countr|oceanian|famous volcano|prehistoric|constellations|titans/i,
];
/** Breadth tier (1 broad / 2 medium / 3 niche) for a category name. */
function tierForCategory(name) {
  if (TIER_BROAD.has(name)) return 1;
  if (TIER_MEDIUM_OVERRIDE.has(name)) return 2;
  if (TIER_NICHE.has(name)) return 3;
  if (TIER_NICHE_PATTERNS.some((re) => re.test(name))) return 3;
  return 2;
}
// The stored tier for every ACTIVE category (name -> 1|2|3), computed once.
const CATEGORY_TIER = {};
for (const c of CATEGORIES) CATEGORY_TIER[c] = tierForCategory(c);
// oct15 afternoon: after the strict pass nearly every list in play is EASY by design, so the 1/2/3 ramp (the Daily, the
// ~50/35/15 room weighting) is read from the lists themselves among the broad ones: word-hunt lists and small pools
// (< 70 answers) are the hardest, mid pools (< 110) the middle, big everyday pools stay broad.
for (const c of CATEGORIES) {
  if (CATEGORY_TIER[c] !== 1) continue;
  const l = BLITZ_LISTS.listFor(c);
  const n = l ? l.size || (l.answers || []).length : 0;
  if ((l && l.pack === 'wordplay') || n < 70) CATEGORY_TIER[c] = 3;
  else if (n < 110) CATEGORY_TIER[c] = 2;
}
// Tier -> sorted category pool (sorted so the seeded daily picks are stable across
// deploys regardless of declaration order).
const TIER_POOLS = { 1: [], 2: [], 3: [] };
for (const c of CATEGORIES) TIER_POOLS[CATEGORY_TIER[c]].push(c);
for (const t of [1, 2, 3]) TIER_POOLS[t].sort();
// Regular-room draw weights across tiers (the Daily uses the escalating ramp, not
// these). ~half broad, a third medium, a sixth niche.
const TIER_WEIGHTS = { 1: 0.5, 2: 0.35, 3: 0.15 };

/**
 * The category pool restricted to the selected packs. A category belongs to a
 * pack via CATEGORY_PACKS (name -> pack id); categories with no pack assignment
 * are never in a pack-filtered pool. If nothing is selected (null / empty) the
 * full pool is used. GUARD: a too-small selection (e.g. geography's 2 categories)
 * falls back to the full pool so TOTAL_ROUNDS non-repeating rounds always fill.
 */
function categoriesForPacks(selectedPacks, rounds = TOTAL_ROUNDS) {
  if (!Array.isArray(selectedPacks) || selectedPacks.length === 0) return CATEGORIES;
  const set = new Set(selectedPacks);
  const pool = CATEGORIES.filter((c) => set.has(CURATED_PACK[c]));
  // A pack selection too small for this game's length would have to repeat a
  // category — use the full pool instead so every round is a NEW category.
  return pool.length >= rounds ? pool : CATEGORIES;
}

/** Validates a host round choice; anything off-menu is the default. */
function normalizeRounds(n) {
  return ROUND_OPTIONS.includes(n) ? n : TOTAL_ROUNDS;
}

/**
 * Weighted pick over a pool by breadth tier: chooses a tier by TIER_WEIGHTS
 * (~50/35/15 broad/medium/niche), then a uniform category within it. Weight from
 * any tier absent in `pool` (e.g. a pack selection with no broad categories)
 * redistributes across the tiers that ARE present, so the pack filter always
 * wins. `rng` is injectable for deterministic tests. Returns null on an empty pool.
 */
function pickWeightedByTier(pool, rng = Math.random) {
  if (!pool || pool.length === 0) return null;
  const byTier = { 1: [], 2: [], 3: [] };
  for (const c of pool) byTier[CATEGORY_TIER[c] || 2].push(c);
  const avail = [1, 2, 3].filter((t) => byTier[t].length > 0);
  const totalW = avail.reduce((s, t) => s + TIER_WEIGHTS[t], 0);
  let r = rng() * totalW;
  let tier = avail[avail.length - 1];
  for (const t of avail) {
    if (r < TIER_WEIGHTS[t]) { tier = t; break; }
    r -= TIER_WEIGHTS[t];
  }
  const bucket = byTier[tier];
  return bucket[Math.floor(rng() * bucket.length)];
}

/**
 * Picks a category from the (optionally pack-filtered) pool, WEIGHTED toward
 * broader tiers (see pickWeightedByTier) instead of uniform. If `excludeSet` (a
 * Set of already-played categories) is given, the result is guaranteed not to be
 * one of them, so categories never repeat across rounds. `selectedPacks`
 * (optional) restricts the pool to those packs. Falls back to the (filtered) base
 * list in the impossible case that every option is excluded.
 */
// ONE PER FAMILY (Andy oct15 night "dont make them too close (like rn you have us states and us states that start with
// n)"): lists that share most of their answers — or are the same gimmick — form a family, and a game never deals a
// second list from a family it already played (rerolls included). Soft: if the filter would leave nothing, it's ignored.
const FAMILIES = [
  ['wordplay-pattern', /^(Rhymes with|Words ending in|Words starting with|Words with)/i],
  ['us-states', /^US state/i],
  ['countries', /countries|^Countries/i],
  ['spanish', /Spanish/i],
  ['harry-potter', /Harry Potter|Hogwarts|Horcrux|Weasley/i],
  ['minecraft', /^Minecraft/i],
  ['pokemon', /Pok[eé]mon|Eevee/i],
  ['mario', /Mario/i],
  ['brands-food', /^(Fast food|Soda|Candy|Breakfast cereals|Cereal mascots|McDonaldland)/i],
  ['halloween-films', /^(Saw|Scream|Final Destination) films/i],
  // oct21 niche swap: two gross-food prompts / two cops-and-robbers prompts share most of their answers
  ['gross-food', /^Foods that make (you fart|your breath stink)/i],
  ['crime', /^Things (at a crime scene|you'd find in jail)/i],
  // oct26 more-prompts batch: twins of one gimmick, or a new list sharing a chunk of an older one
  ['lives-in', /^Things that live in the (walls|sewer)$/i],
  ['stuck-in', /^Things that get stuck in your (teeth|hair)$/i],
  ['spill-leak', /^Things (you can spill|that leak)$/i],
  ['see-through', /^Things that are (see-through|invisible)$/i],
  ['grandma', /^Things at (grandma's house|a nursing home)$/i],
  ['crash-broken', /^Things that (crash|are always broken)$/i],
  ['expire-rot', /^(Things that expire|Foods that go bad fast)$/i],
  // nov6 more-prompts batch: same rule
  ['phone-files', /^(Things you can (download|delete)|Apps on your phone)$/i],
  ['in-a-game', /^Things (in a video game|that kill you in a video game)$/i],
  ['board-games', /^(Classic board games|Things at a game night)$/i],
  ['pop-star', /^Things (a rapper would brag about|in a music video)$/i],
  ['disney', /^(Disney villains|Things in a Disney movie)$/i],
  ['pool-water', /^Things (at a water park|in a public pool)$/i],
  ['ocean', /^(Sea creatures|Things at the bottom of the ocean)$/i],
  ['snack-stop', /^Things (in a vending machine|you'd find at a gas station)$/i],
];
// ONE NOT PROMPT PER GAME (Andy oct19: the any-noun prompts "are too lenient and occur too much" — measured: ~1 round in
// 4 with every pack on): every NOT list is one family, so after a game deals one, the rest of it deals none.
function familyOf(name) {
  if ((BLITZ_LISTS.listFor(name) || {}).mode === 'not') return 'not-list';
  for (const [fam, re] of FAMILIES) if (re.test(name)) return fam;
  return null;
}
function pickRandomCategory(excludeSet, selectedPacks, rounds = TOTAL_ROUNDS, recentSet = null) {
  const base = categoriesForPacks(selectedPacks, rounds);
  const fresh = (list) => (excludeSet ? list.filter((c) => !excludeSet.has(c)) : list);
  // Pack exhausted (rerolls on a small pack) → spill into the full pool before
  // ever repeating a category; only a fully-played pool repeats.
  let pool = fresh(base);
  // CROSS-GAME MEMORY (nov4, Andy "they need more … variations"): skip what the room's LAST game played while the pack
  // has anything else — never a reason to spill out of the host's packs (a 6-category pack rematch was 50% repeats)
  if (recentSet && recentSet.size) {
    const unplayed = pool.filter((c) => !recentSet.has(c));
    if (unplayed.length) pool = unplayed;
  }
  if (!pool.length && base !== CATEGORIES) pool = fresh(CATEGORIES);
  if (excludeSet && excludeSet.size) {
    const played = new Set([...excludeSet].map(familyOf).filter(Boolean));
    const apart = pool.filter((c) => !played.has(familyOf(c)));
    if (apart.length) pool = apart;
  }
  const choices = pool.length ? pool : base;
  return pickWeightedByTier(choices) || choices[Math.floor(Math.random() * choices.length)];
}

/** The newest categories a room remembers from its last game. */
const RECENT_CATEGORIES_CAP = 150; // dec6: the room memory rolls several games (roomMemory.js)

/**
 * CROSS-GAME MEMORY (nov4): give a fresh game the categories the room's previous game played, so a rematch on the same
 * packs doesn't replay them. Re-picks round 1 if it was one of them. A no-op for the Daily Challenge (its board is fixed
 * for everyone) and for an empty / missing list. Call right after createGame, before the start broadcast.
 */
function applyRecentCategories(game, recent) {
  if (!game || !recent || game.dailyPlan) return game;
  const list = [...recent].slice(-RECENT_CATEGORIES_CAP);
  if (!list.length) return game;
  game.recentCategories = new Set(list);
  if (game.recentCategories.has(game.currentCategory)) {
    const first = pickRandomCategory(null, game.selectedPacks, game.rounds, game.recentCategories);
    game.currentCategory = first;
    game.usedCategories = new Set([first]);
  }
  return game;
}

/**
 * Highest cumulative score wins. On a tie, the first player reaching that
 * score (by player order) is the winner. Returns null only if there are no
 * players at all.
 */
function determineWinner(game) {
  let winnerId = null;
  let best = -1;
  game.players.forEach((p) => {
    if (p.score > best) {
      best = p.score;
      winnerId = p.id;
    }
  });
  return winnerId;
}

/**
 * Creates a fresh Category Blitz game. Each player tracks their OWN answers
 * (for the current round) and a cumulative score across all rounds.
 *
 * Always TOTAL_ROUNDS (3) rounds, a different category each round, for BOTH
 * solo and multiplayer. `solo` is kept only so the room manager can flag the
 * single-player variant (it bypasses the minimum-player gate); it no longer
 * changes the round count. Every round is ROUND_TIME_SECONDS (20s); difficulty
 * only sets the per-game reroll allowance.
 */
function createGame(players, difficultyKey, solo = false, selectedPacks = null, daily = null, roundCount = TOTAL_ROUNDS) {
  const difficulty = VALID_DIFFICULTIES.includes(difficultyKey) ? difficultyKey : 'medium';
  const rounds = daily ? TOTAL_ROUNDS : normalizeRounds(roundCount);
  // Daily Challenge: the whole game's categories are predetermined by the UTC
  // date (same board for everyone), packs are ignored, and rerolls are off —
  // a reroll would fork the board away from everyone else's.
  const dailyPlan = daily ? dailyCategories(daily.dateKey) : null;
  const firstCategory = dailyPlan ? dailyPlan[0] : pickRandomCategory(null, selectedPacks, rounds);

  return {
    status: 'in_progress', // 'in_progress' | 'between_rounds' | 'finished'
    difficultyKey: difficulty,
    solo: !!solo,
    // Host-selected category packs (null = all packs). Filters every category pick
    // for this game (first pick, round advance, reroll). Optional / backwards-compat.
    selectedPacks: dailyPlan ? null : selectedPacks || null,
    // Daily Challenge bookkeeping: { dayNumber, dateKey } + the fixed category
    // plan for all rounds. Both null for a normal game.
    daily: daily ? { dayNumber: daily.dayNumber, dateKey: daily.dateKey } : null,
    dailyPlan,
    rounds,
    currentRound: 1,
    currentCategory: firstCategory,
    roundTimeSeconds: ROUND_TIME_SECONDS,
    // How many category rerolls remain for the whole game (host-controlled in
    // multiplayer, free for the solo player), set by the difficulty tier.
    // Daily: none — the day's board is fixed.
    rerollsRemaining: daily ? 0 : REROLLS_BY_DIFFICULTY[difficulty],
    players: players.map((p) => ({
      id: p.id,
      name: p.name,
      answers: [], // answers for the CURRENT round only (cleared each round)
      // WHY each of those answers landed, same order, same length (fix/blitz-failopen-honesty).
      // Kept PARALLEL to `answers` rather than replacing it with objects: `answers` is read as
      // an array of strings by the dupe check, the bot, buildSampleAnswers, the payloads and a
      // dozen tests, and changing its shape to thread metadata would be a much larger blast
      // radius than the problem deserves. See ANSWER_CODES.
      answerJudgements: [],
      score: 0, // cumulative across all rounds
    })),
    usedCategories: new Set([firstCategory]), // so categories never repeat
    winnerId: null,
  };
}

/**
 * Applies an answer from ANY player at any time during an active round -
 * there is no turn checking. Validates length, per-player-per-round
 * uniqueness, then validates the answer in two stages: the category's
 * pre-generated accept-list first (instant, free), falling back to the Haiku
 * AI judge only when the answer isn't on the list. On success the answer is
 * recorded and the player's score goes up by 1.
 *
 * `opts.onAiCheck` (optional) is invoked synchronously right before the AI call
 * is awaited, so the caller can tell the client "checking..." while the ~0.5-1.5s
 * judge runs. It fires ONLY when the answer missed the list AND AI validation is
 * enabled (a key is set) - i.e. exactly when there's real latency to cover.
 *
 * Returns { accepted: true, answer, playerId } or
 *         { accepted: false, reason, playerId }.
 */
/* ===================== ANSWER OUTCOME CODES ===================== */
// WHY an answer was accepted or rejected, recorded per answer and carried to the
// round-end reveal. (fix/blitz-failopen-honesty)
//
// The bug this exists to prevent: `judge_no` and `judge_unavailable` were the same
// observable outcome. A dead API key produced exactly what a working judge produced,
// so a completely non-functioning judge looked normal for weeks. These codes are the
// difference between "the judge rejected this" and "the judge never ran".
//
//   list_hit          on the pre-generated accept-list (or its head word - `via`
//                     says which). Instant, free, no judge involved.
//   judge_yes         the model was asked and said yes.
//   judge_no          the model was asked and said no. The ONLY real rejection.
//   judge_unavailable the judge could not answer - no key, HTTP error (httpStatus
//                     carries 401/429/5xx), timeout, network, garbled reply.
//   rate_limited      the per-player cap meant we never asked.
//
// The last two mean NOBODY JUDGED THE ANSWER. What happens to it then is
// ACCEPT_WITHOUT_VERDICT below - the one and only policy switch.
const ANSWER_CODES = Object.freeze({
  LIST_HIT: 'list_hit',
  NOT_ON_LIST: 'not_on_list', // STEP 9: list-only — the only rejection for a well-formed answer
  NOT_NOUN: 'not_noun', // a NOT category accepted a real noun that missed its curated list (blitzNot.js)
  SAFE_ITEM: 'safe_item', // a NOT category refused an answer that fits the POSITIVE prompt (soup for "shouldn't microwave")
  JUDGE_YES: 'judge_yes',
  JUDGE_NO: 'judge_no',
  JUDGE_UNAVAILABLE: 'judge_unavailable',
  RATE_LIMITED: 'rate_limited',
});

// THE POLICY SWITCH, and the only one. When the judge produced no verdict
// (judge_unavailable / rate_limited), does the answer stand?
//
// TRUE today - UNCHANGED BEHAVIOUR. This branch deliberately does not touch scoring:
// a list-miss still ends up accepted exactly as it does on main. What changed is that
// the accept is now attributable - it is recorded as "nobody judged this", not as a
// model "yes" - so the reveal, the logs and any future policy flip have something
// honest to read. Flipping this to false is the whole of the fail-closed change, and
// it must not be flipped while the judge is erroring on every call and the accept-lists
// are seed-sized: it would reject nearly every real answer. See the play-test notes.
const ACCEPT_WITHOUT_VERDICT = true;

// Append one answer's outcome to the player's parallel judgement log. Tolerates a
// player object built before this field existed (older saved games / test fixtures).
function recordJudgement(player, answer, outcome) {
  if (!Array.isArray(player.answerJudgements)) player.answerJudgements = [];
  player.answerJudgements.push({ answer, ...outcome });
}

async function submitAnswer(game, playerId, rawAnswer, opts = {}) {
  // Normalize for lookup: trim, then lowercase. Accept-list entries are all
  // stored lowercase, so this is a case-insensitive match.
  const answer = rawAnswer.trim();
  const player = game.players.find((p) => p.id === playerId);

  if (!player) {
    return { accepted: false, reason: 'not_in_game', playerId };
  }

  // Category answers can legitimately be short ("ox", "pie"), so the floor
  // is just 2 characters.
  if (answer.length < 2) {
    return { accepted: false, reason: 'too_short', playerId };
  }

  // ...and capped (input hardening): a multi-KB blob must never reach the AI
  // judge (burning credits) nor - in list-only mode, which accepts any
  // list-miss - get stored and rebroadcast to the whole room at round end.
  if (answer.length > MAX_ANSWER_LENGTH) {
    return { accepted: false, reason: 'too_long', playerId };
  }

  // Only THIS player's answers for THIS round block a resubmission - two
  // different players naming the same thing both score (they're racing
  // independently), and the same word is fair game again next round. Compared by
  // the list's matching key, so "Spider-Man" then "spiderman" is the same answer.
  const dedupeCat = opts.expectedCategory != null ? opts.expectedCategory : game.currentCategory;
  const key = BLITZ_LISTS.sameAnswerKey(dedupeCat, answer);
  if (player.answers.some((a) => BLITZ_LISTS.sameAnswerKey(dedupeCat, a) === key)) {
    return { accepted: false, reason: 'already_said', playerId };
  }

  // SUBMIT-TIME ROUND CONTEXT (protocol): the client may tag a submission with the
  // round/category it was DISPLAYING when the player typed (opts.expectedCategory,
  // opts.expectedRound). Judge against THAT; if it no longer matches the live round
  // return `stale_round` (the client resyncs) rather than judging the wrong list.
  // Legacy clients that send no context fall back to the live category unchanged.
  const liveCategory = game.currentCategory;
  const liveRound = game.currentRound;
  let judgeCategory = liveCategory;
  if (opts.expectedCategory != null) {
    const roundMatches = opts.expectedRound == null || opts.expectedRound === liveRound;
    if (opts.expectedCategory !== liveCategory || !roundMatches) {
      return { accepted: false, reason: 'stale_round', playerId };
    }
    judgeCategory = opts.expectedCategory;
  }

  // LIST-ONLY (STEP 9): on the category's complete list, or not. No judge, no head-word leniency
  // (it let "zzzz cowboys" score on an NFL list). Synchronous, so no round can move under it.
  let outcome = { code: ANSWER_CODES.LIST_HIT, via: 'list' };
  if (!listHas(judgeCategory, answer)) {
    // NOT categories (blitzNot.js, Andy oct17): a curated miss still scores when it's a real noun that doesn't fit the
    // positive prompt — "me", "my little brother", "a trombone" all go in the microwave. Every other list: unchanged.
    const not = BLITZ_NOT.isNotList(judgeCategory) ? BLITZ_NOT.judge(judgeCategory, answer) : null;
    if (not && not.ok) {
      outcome = { code: ANSWER_CODES.NOT_NOUN, via: not.why };
    } else if (not && not.why === 'safe_item') {
      const miss = { code: ANSWER_CODES.SAFE_ITEM, via: 'not' };
      recordJudgement(player, answer, miss);
      return { accepted: false, reason: 'safe_item', message: not.message, code: miss.code, playerId };
    } else if (not && not.why === 'blocked') {
      // TOP-N rebrand (Andy oct17): a TOP ∞ list is billed "FAMILY-FRIENDLY ANSWERS", so a slur / swear that would
      // otherwise be a real noun says why it missed instead of a bare "not on the list". Still a miss, same code.
      const miss = { code: ANSWER_CODES.NOT_ON_LIST, via: 'blocked' };
      recordJudgement(player, answer, miss);
      return { accepted: false, reason: 'family_friendly', code: miss.code, playerId };
    } else {
      const miss = { code: ANSWER_CODES.NOT_ON_LIST, via: 'list' };
      recordJudgement(player, answer, miss);
      return { accepted: false, reason: 'not_on_list', code: miss.code, playerId };
    }
  }

  player.answers.push(answer);
  recordJudgement(player, answer, outcome);
  player.score += 1;

  return { accepted: true, answer, code: outcome.code, playerId };
}

// How many sample acceptable answers to reveal at round end, so players who
// blanked learn what would have counted.
const SAMPLE_ANSWERS_COUNT = 12;

/**
 * Up to SAMPLE_ANSWERS_COUNT answers from the current category's accept-list
 * that NOBODY gave this round (case-insensitive), in random order. Finite
 * domains can have fewer left over than the cap - whatever remains is
 * returned. Always an array; [] when the category has no accept-list.
 */
function buildSampleAnswers(game) {
  const validAnswers = answersFor(game.currentCategory);
  if (!validAnswers || validAnswers.size === 0) return [];

  const given = new Set();
  game.players.forEach((p) => p.answers.forEach((a) => given.add(a.toLowerCase())));

  const remaining = [...validAnswers].filter((a) => !given.has(String(a).toLowerCase()));
  // Fisher-Yates shuffle so the reveal isn't always the list's first entries.
  for (let i = remaining.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
  }
  return remaining.slice(0, SAMPLE_ANSWERS_COUNT);
}

/**
 * Closes the current round. Flips status to 'between_rounds' and returns a
 * snapshot of what everyone scored this round (with their actual answers
 * revealed, now that the round is over), plus sample acceptable answers
 * nobody gave.
 */
function endRound(game) {
  game.status = 'between_rounds';
  return {
    round: game.currentRound,
    totalRounds: game.rounds,
    category: game.currentCategory,
    playerResults: game.players.map((p) => ({
      id: p.id,
      name: p.name,
      answers: [...p.answers],
      // Same order and length as `answers`: why each one counted. The reveal is the
      // one place a player sees the round adjudicated, so it is the place that has to
      // be able to say "we could not verify this" instead of silently implying a judge
      // agreed. `answers` is unchanged for every existing consumer.
      judgements: [...(p.answerJudgements || [])],
      roundScore: p.answers.length,
    })),
    sampleAnswers: buildSampleAnswers(game),
  };
}

/**
 * Advances to the next round, or ends the game if the last round just
 * finished. When advancing: bumps the round counter, picks a fresh
 * (non-repeating) category, clears everyone's per-round answers, and flips
 * status back to 'in_progress'. Returns the new round info, or null when the
 * game is over (status set to 'finished' and winnerId resolved).
 */
function startNextRound(game) {
  if (game.currentRound >= game.rounds) {
    game.status = 'finished';
    game.winnerId = determineWinner(game);
    return null;
  }

  game.currentRound += 1;
  // Daily games follow the fixed per-day plan; normal games roll a fresh
  // non-repeating category.
  const category = game.dailyPlan
    ? game.dailyPlan[game.currentRound - 1]
    : pickRandomCategory(game.usedCategories, game.selectedPacks, game.rounds, game.recentCategories || null);
  game.currentCategory = category;
  game.usedCategories.add(category);
  game.players.forEach((p) => {
    p.answers = [];
    p.answerJudgements = [];
  });
  game.status = 'in_progress';

  return {
    round: game.currentRound,
    totalRounds: game.rounds,
    category,
    ...roundMeta(category),
    timerSeconds: game.roundTimeSeconds,
    rerollsRemaining: game.rerollsRemaining,
    ...(game.daily ? { daily: game.daily } : {}),
  };
}

/**
 * Rerolls the CURRENT round's category for a different one (same flat category
 * pool - there are no per-difficulty category lists, so "same tier" just means
 * another category that hasn't come up this game). It restarts the round on the
 * fresh category: this round's answers are cleared and the points earned on the
 * old category are reverted, so a reroll is a clean redo and can't be used to
 * farm an easy category before swapping away. Decrements the per-game allowance.
 *
 * Returns { round, category, timerSeconds, rerollsRemaining } or { error }.
 */
function rerollCategory(game) {
  if (!game || game.rerollsRemaining <= 0) {
    return { error: 'no_rerolls_left' };
  }
  game.players.forEach((p) => {
    p.score -= p.answers.length;
    if (p.score < 0) p.score = 0;
    p.answers = [];
    p.answerJudgements = [];
  });
  const category = pickRandomCategory(game.usedCategories, game.selectedPacks, game.rounds, game.recentCategories || null);
  game.currentCategory = category;
  game.usedCategories.add(category);
  game.rerollsRemaining -= 1;
  return {
    round: game.currentRound,
    totalRounds: game.rounds,
    category,
    ...roundMeta(category),
    timerSeconds: game.roundTimeSeconds,
    rerollsRemaining: game.rerollsRemaining,
  };
}

/**
 * Returns the scoreboard sorted by cumulative score, highest first.
 */
function getScoreboard(game) {
  return game.players
    .map((p) => ({ id: p.id, name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
}

module.exports = {
  applyRecentCategories,
  RECENT_CATEGORIES_CAP,
  CATEGORIES,
  topNFor,
  roundMeta,
  intermissionMs,
  // Exposed for tooling (accept-list expansion / re-ranking).
  RAW_CATEGORIES,
  QUARANTINED_CATEGORIES,
  answersFor,
  listHas,
  CATEGORY_PACK: CURATED_PACK, // STEP 9: category -> pack, for the curated pool
  familyOf,
  normalizeCategoryKey,
  PACK_IDS,
  TOTAL_ROUNDS,
  ROUND_OPTIONS,
  normalizeRounds,
  MIN_PLAYERS_TO_START,
  ROUND_TIME_SECONDS,
  REROLLS_BY_DIFFICULTY,
  createGame,
  submitAnswer,
  endRound,
  startNextRound,
  rerollCategory,
  getScoreboard,
  pickRandomCategory,
  dailyInfo,
  dailyCategories,
  DAILY_EPOCH_UTC,
  // Category tiering (breadth) — exposed for tests + tooling.
  tierForCategory,
  CATEGORY_TIER,
  TIER_POOLS,
  TIER_WEIGHTS,
  // Answer-outcome vocabulary + the single fail-open/fail-closed switch.
  ANSWER_CODES,
  ACCEPT_WITHOUT_VERDICT,
};
