// dictionary.js
// Validates whether a submitted word is a real, playable English word. Backed by
// a curated ~275k common-English wordlist (see wordFilter.js) rather than the
// public dictionary API: the API happily returned proper nouns like SADDAM and
// MOROCCO, which then leaked into gameplay. The wordlist is local, deterministic,
// and network-free, so validation can't be broken by a vendor outage either.
// Results are cached since the same words get checked repeatedly across games.

const { isDisallowedWord, isCommonEnglishWord } = require('./wordFilter');

// STEP 55 (Andy oct2: "expand accept lists for every mode ... months, days, countries, major cities,
// mild insults"). A CURATED allowlist of common proper nouns (626 words, the same list the solo
// modes accept: frontend src/solo/words.common.txt), accepted for HUMAN submissions even though
// the proper-noun blocklist / lowercase dictionary would refuse them. The open-ended proper-noun
// long tail (SADDAM, …) is still refused — only these exact words get in. The bot's word pool is
// unchanged (wordFilter.filterWords), so the bot never plays them. Slurs are still checked first.
const COMMON_PROPER = new Set(
  require('fs')
    .readFileSync(require('path').join(__dirname, 'commonProperWords.txt'), 'utf8')
    .split(/\s+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => /^[a-z]+$/.test(w))
);
// MODERN WORDS (dec6, Andy nov4 "more accepted words in every mode"): slang, internet, tech and brand words players typed and
// the wordlist refused (the reject log: larp, rizz, yeet, wordle, vape, ipad, minecraft…). Accepted for HUMAN submissions exactly
// like COMMON_PROPER (the bot pool is untouched). The solo modes read the same list (frontend src/solo/words.modern.txt).
for (const w of require('fs').readFileSync(require('path').join(__dirname, 'modernWords.txt'), 'utf8').split(/\s+/)) {
  const n = w.trim().toLowerCase();
  if (/^[a-z]+$/.test(n)) COMMON_PROPER.add(n);
}

// Bounded cache (fix/backend-safety). The same words get checked repeatedly, so a cache pays off —
// but an UNbounded Map leaked memory: every distinct INVALID token (typos, gibberish — an effectively
// infinite space) was cached forever (measured +20.8 MB / 50k invalids). Cap it and evict FIFO (Map
// preserves insertion order, so the first key is the oldest). 50k entries ≈ the measured ~20 MB, but
// now as a hard ceiling instead of unbounded growth.
const CACHE_MAX = 50000;
const cache = new Map(); // word (lowercase) -> boolean
function cacheSet(word, valid) {
  if (cache.size >= CACHE_MAX && !cache.has(word)) {
    cache.delete(cache.keys().next().value); // drop the oldest entry
  }
  cache.set(word, valid);
}

/**
 * Checks whether a word is valid to play. Returns true/false, never throws.
 * A word is valid iff it is purely alphabetic, NOT on the proper-noun/place-name
 * blocklist, AND present in the curated common-English wordlist. Proper nouns
 * (SADDAM, HITLER, ...) are absent from that lowercase-only list, so they fail;
 * place names that are also ordinary English words (MOROCCO, PARIS) are caught by
 * the blocklist supplement.
 */
async function isValidWord(word) {
  const normalized = word.trim().toLowerCase();

  if (normalized.length === 0) {
    return false;
  }

  // Words must be alphabetic only - no numbers, spaces, or punctuation.
  // This also blocks people trying to break the chain logic with weird input.
  if (!/^[a-z]+$/.test(normalized)) {
    return false;
  }

  // STEP 55: the curated common proper nouns are accepted.
  if (COMMON_PROPER.has(normalized)) {
    cacheSet(normalized, true);
    return true;
  }

  // Blocklist supplement: place names / foreign words that ARE valid English
  // words and so appear in the wordlist below (MOROCCO, PARIS, PAGINA).
  if (isDisallowedWord(normalized)) {
    cacheSet(normalized, false);
    return false;
  }

  // NO WORD CENSORSHIP (Andy oct15: "i ABSOLUTELY DO NOT CARE abt censorship in games like word bomb (people choose who
  // they play with - remove all restrictions and all words should work)"). Every real word a player types is accepted —
  // slurs and profanity included. Only what the game itself DISPLAYS or GENERATES (bot words, fragments, word-race
  // targets, category answers) stays filtered (wordFilter.js / wordRace.js / blockedTerms.isBlockedForDisplay).

  if (cache.has(normalized)) {
    return cache.get(normalized);
  }

  // Test hook: FAKE_DICTIONARY=1 accepts any alphabetic word without consulting
  // the wordlist, so multi-client test harnesses (t3-harness/) get deterministic
  // word acceptance for arbitrary tokens. Never set in production.
  if (process.env.FAKE_DICTIONARY === '1') {
    cacheSet(normalized, true);
    return true;
  }

  // The authoritative check: is this a real common-English word? Local lookup,
  // no network. Proper nouns / non-English tokens are not in the list -> false.
  const valid = isCommonEnglishWord(normalized);
  cacheSet(normalized, valid);
  return valid;
}

/**
 * Pre-warms the cache with a word we already know is valid (e.g. a word the bot
 * is about to play, drawn from the already-filtered bot pool). Keeps the hot
 * path off the wordlist lookup for known-good words.
 */
function markAsValid(word) {
  cacheSet(word.trim().toLowerCase(), true);
}

// Test-only introspection: lets dictSafety.test.js assert the cache stays bounded under a flood of
// distinct invalids. Not used in production.
function _cacheStats() {
  return { size: cache.size, max: CACHE_MAX };
}

module.exports = { isValidWord, markAsValid, _cacheStats };
