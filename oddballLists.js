// oddballLists.js
// ODDBALL's prompts: which ones a game of six deals, and the answers of the 60 topics only ODDBALL has (dec10, Andy: "you
// need to find balance between known and kind of niche"). Everything else on the deck is a Category Blitz list, judged by
// miner.judgeAnswer as before.
//
// oddballDeck.json + oddballNiche.json are WRITTEN by the frontend repo (scripts/gen-oddball.mjs --write-backend), so a room
// and the screen hold the very same data. nextLevel / dealNext mirror its src/oddball/mix.js, judgeNiche its judge.js.
'use strict';

const BLITZ_LISTS = require('./blitzLists');
const DECK = require('./oddballDeck.json');
const NICHE = require('./oddballNiche.json'); // name -> { ask, n, d: [display, best known first], k: { key: index }, t: [topic words] }

const { answerKey, foldKey, phraseKeys } = BLITZ_LISTS;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isNiche = (name) => has(NICHE, name);
const askFor = (name) => DECK.asks[name] || String(name || '').toUpperCase();

/* ---------------------------------- the deal ---------------------------------- */

const PER_GAME = DECK.slots.length;
const LEVELS = ['known', 'kind', 'fan'];
const KIND = new Set(DECK.kind);
const FAN = new Set(DECK.fan);
const levelOf = (name) => (FAN.has(name) ? 'fan' : KIND.has(name) ? 'kind' : 'known');
const PROMPTS = Object.keys(DECK.asks);
const POOLS = Object.fromEntries(LEVELS.map((l) => [l, PROMPTS.filter((n) => levelOf(n) === l)]));

/** The level of prompt `i` (0-based). any = known 60 / kind 30 / fan 10, never two kind in a row, one fan a game at most. */
function nextLevel(i, before, rng = Math.random) {
  const at = i % PER_GAME;
  let level = DECK.slots[at];
  if (level === 'any') {
    let r = rng() * LEVELS.reduce((s, l) => s + DECK.any[l], 0);
    level = LEVELS.find((l) => (r -= DECK.any[l]) < 0) || 'known';
    if (level === 'fan' && before.slice(i - at).includes('fan')) level = 'known';
  }
  return level === 'kind' && before[i - 1] === 'kind' ? 'known' : level;
}

/**
 * Deal one prompt. `used` (a Set) = everything this room saw lately; a level that runs out starts again by itself, never
 * with a prompt in `dealt` (this game's own). Adds the pick to both.
 */
function dealNext(used, dealt, rng = Math.random) {
  const pool = POOLS[nextLevel(dealt.length, dealt.map(levelOf), rng)];
  let left = pool.filter((n) => !used.has(n) && !dealt.includes(n));
  if (!left.length) {
    for (const n of pool) used.delete(n);
    left = pool.filter((n) => !dealt.includes(n));
    if (!left.length) left = pool;
  }
  const name = left[Math.floor(rng() * left.length)];
  used.add(name);
  dealt.push(name);
  return name;
}

/* ---------------------------------- the 60 topics ---------------------------------- */

// the frontend's slug.js tidy(): signs and letters answerKey drops, spelled out first
const LETTERS = { 'ø': 'o', 'Ø': 'O', 'æ': 'ae', 'Æ': 'Ae', 'œ': 'oe', 'Œ': 'Oe', 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'ð': 'd', 'Ð': 'D', 'þ': 'th', 'Þ': 'Th', 'ß': 'ss', 'ı': 'i', '½': ' 1/2', '+': ' plus ', '#': ' sharp ' };
const ODD_LETTER = new RegExp(`[${Object.keys(LETTERS).join('')}]`, 'g');
const tidy = (s) => String(s == null ? '' : s).replace(ODD_LETTER, (c) => LETTERS[c]);

/** -> { ok: true, key, pct } | { ok: false, reason }. `key` = the answer itself, so two spellings of it BONK. */
function judgeNiche(name, raw, topic = true) {
  const list = NICHE[name];
  const typed = tidy(raw);
  const exact = answerKey(typed);
  if (exact.length < 2 && !(exact && has(list.k, exact))) return { ok: false, reason: 'too_short' };
  const key = [exact, foldKey(exact), ...phraseKeys(typed)].find((k) => has(list.k, k));
  if (key !== undefined) return { ok: true, key: `#${list.k[key]}`, pct: list.k[key] / list.n };
  // "mako shark" on SHARKS is "mako": the topic's own word at the end is optional
  const m = topic ? /^(.*\S)\s+(\S+)$/.exec(typed.trim()) : null;
  if (m && list.t.includes(foldKey(answerKey(m[2])))) return judgeNiche(name, m[1], false);
  return { ok: false, reason: 'not_on_list' };
}

/** The ranked answers, best known first: [{ canon, key }], the shape blitzCanon.json members have. */
const memberCache = new Map();
function nicheMembers(name) {
  if (!memberCache.has(name)) memberCache.set(name, NICHE[name].d.map((canon, i) => ({ canon, key: `#${i}` })));
  return memberCache.get(name);
}
/** [key, the answer it spells], for the one-letter-off offer. */
const nicheSpellings = (name) => Object.entries(NICHE[name].k).map(([k, i]) => [k, NICHE[name].d[i]]);

module.exports = { PER_GAME, PROMPTS, POOLS, levelOf, nextLevel, dealNext, askFor, isNiche, judgeNiche, nicheMembers, nicheSpellings, tidy };
