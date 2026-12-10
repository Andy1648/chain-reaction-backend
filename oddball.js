// oddball.js
// ODDBALL in a room (dec9): name what nobody else would and your hero is fired out of a cannon. PURE state machine - no
// timers, no sockets; oddballMode.js owns the clocks and the wire. The server owns everything that counts: the judging,
// how rare an answer is, how far it flies, the BONK and the one bounce. A client only ever sends text.
//
// THE GAME: 6 prompts, 2-8 players. Everyone types ONE answer in secret; when all are in (or time is up) everybody is
// fired at once. Points come from the answer's place in blitzCanon.json (best-known first) and fly points x 10 m.
//   BONK   - two players firing the SAME first answer collide and both get half.
//   BOUNCE - one more answer nobody has used, typed while you are in the air, adds 40% of its distance as you land.
// The furthest after 6 prompts wins; ties share it.
//
// priorPoints / gainFor / flightMs are the frontend's own rules (src/oddball/engine.js + flight.js), copied verbatim so a
// flight lasts as long here as it does on screen. oddball.test.js pins the numbers on both sides.
'use strict';

const BLITZ_LISTS = require('./blitzLists');
const CANON = require('./blitzCanon.json');
const miner = require('./miner');
const lists = require('./oddballLists');

const ROUNDS = 6;
const MAX_PLAYERS = 8;

const { PROMPTS, askFor } = lists;

/* ---------------------------------- the rules shared with the frontend ---------------------------------- */

const BANDS = [
  [0, 0.08, 10, 29],
  [0.08, 0.25, 30, 49],
  [0.25, 0.55, 50, 69],
  [0.55, 0.8, 70, 84],
  [0.8, 0.95, 85, 99],
];
function priorPoints(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return 60;
  const p = Math.min(1, Math.max(0, pct));
  if (p >= 0.95) return 100;
  for (const [a, b, lo, hi] of BANDS) if (p < b) return Math.round(lo + ((p - a) / (b - a)) * (hi - lo));
  return 99;
}
const METRES = 10;
const BOUNCE_SHARE = 0.4;
const AIR_MS = 4400;
const BOUNCE_MS = 2000;
const DUD_MS = 800;
function gainFor(points, n = 0, bonk = false) {
  const p = Math.max(0, Number(points) || 0);
  return Math.round(p * METRES * (n > 0 ? BOUNCE_SHARE : 1) * (bonk ? 0.5 : 1));
}
function flightMs(points, n = 0) {
  if (!(Number(points) > 0)) return DUD_MS;
  return n > 0 ? BOUNCE_MS : AIR_MS;
}

/* ---------------------------------- judging ---------------------------------- */

const spellings = new Map(); // category -> [[answerKey, the answer it spells]]
function spellingsOf(category) {
  let s = spellings.get(category);
  if (!s) {
    s = lists.isNiche(category) ? lists.nicheSpellings(category) : [];
    for (const m of CANON[category] || []) for (const f of [m.canon, ...(m.aliases || [])]) s.push([BLITZ_LISTS.answerKey(f), m.canon]);
    spellings.set(category, s);
  }
  return s;
}
/** ONE letter off a real answer (missed, extra, wrong or swapped; same first letter, 5+ letters) -> that answer, or null. */
function nearMiss(category, raw) {
  const t = BLITZ_LISTS.answerKey(lists.isNiche(category) ? lists.tidy(raw) : raw);
  if (t.length < 5) return null;
  for (const [k, canon] of spellingsOf(category)) {
    if (Math.abs(k.length - t.length) > 1 || k[0] !== t[0]) continue;
    let i = 0;
    while (i < k.length && k[i] === t[i]) i += 1;
    const a = k.slice(i);
    const b = t.slice(i);
    const swapped = a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2);
    if (a.slice(1) === b || a === b.slice(1) || a.slice(1) === b.slice(1) || swapped) return canon;
  }
  return null;
}

/** -> { ok: true, text, key, points, pct } | { ok: false, reason, maybe? } */
function judge(category, raw) {
  const text = String(raw == null ? '' : raw).trim().slice(0, 48);
  const j = lists.isNiche(category) ? lists.judgeNiche(category, text) : miner.judgeAnswer(category, text);
  if (j.ok) return { ok: true, text, key: j.key, pct: j.pct, points: priorPoints(j.pct) };
  const maybe = j.reason === 'not_on_list' ? nearMiss(category, text) : null;
  return maybe ? { ok: false, reason: 'near', maybe } : { ok: false, reason: j.reason };
}

/** The ranked answers of any prompt, best known first: [{ canon, key }]. */
function membersOf(category) {
  if (lists.isNiche(category)) return lists.nicheMembers(category);
  return (CANON[category] || []).map((m) => ({ canon: m.canon, key: BLITZ_LISTS.sameAnswerKey(category, m.canon) }));
}

/** What a bot says: miner.botAnswer's curve (skill 0 = the obvious head of the list, 1 = the deep end), now and then a blank. */
function botAnswer(category, skill = 0.5, taken = new Set(), rng = Math.random) {
  if (!lists.isNiche(category)) return miner.botAnswer(category, skill, taken, rng);
  if (rng() < 0.07) return null;
  const usable = membersOf(category).filter((m) => m.canon.length >= 2 && m.canon.length <= 48 && !taken.has(m.key));
  if (!usable.length) return null;
  return usable[Math.floor(usable.length * rng() ** (3.2 - 2 * Math.min(1, Math.max(0, skill))))].canon;
}

/** A rare answer nobody gave, for the landing card: the recognisable end of the rare band (client judge.js deepCut). */
function deepCut(category, taken = new Set(), rng = Math.random) {
  const members = membersOf(category);
  const from = Math.ceil(members.length * 0.6);
  const to = Math.max(from + 1, Math.ceil(members.length * 0.85));
  const pool = members
    .slice(from, to)
    .filter((m) => m.canon.length >= 3 && !taken.has(m.key));
  return pool.length ? pool[Math.floor(rng() * pool.length)].canon : null;
}

/* ---------------------------------- game ---------------------------------- */

// status: 'lobby' (countdown) -> 'aim' (typing) -> 'flight' (in the air) -> 'landed' (the cards) -> 'aim' ... 'finished'
const newPlayer = (p) => ({
  id: p.id, name: p.name, isBot: !!p.isBot, m: 0, left: false, ready: false,
  shot: null, // this round: { text, key, points, pct, bonk, from, gain, ms } - points 0 = a blank
  bounce: null, // this round: { text, points, gain, ms }
  rows: [], // one per prompt: { prompt, answer, second, points, gain, bonk }
});

function createGame(players, rng = Math.random) {
  return { status: 'lobby', round: 0, of: ROUNDS, prompt: null, used: new Set(), dealt: [], taken: new Set(), players: players.map(newPlayer), launchedAt: 0, winnerIds: [], endReason: null, rng };
}
function addPlayer(game, p) {
  if (!game.players.some((x) => x.id === p.id)) game.players.push(newPlayer(p));
}
const getPlayer = (game, id) => game.players.find((p) => p.id === id) || null;
const active = (game) => game.players.filter((p) => !p.left);

function startRound(game) {
  game.round += 1;
  game.prompt = lists.dealNext(game.used, game.dealt, game.rng); // known, known, kind of niche, known, kind of niche, any
  game.taken = new Set();
  for (const p of game.players) { p.shot = null; p.bounce = null; p.ready = false; }
  game.status = 'aim';
  return game.prompt;
}

/** A first answer, locked in and secret until the launch. raw null = SKIP (a blank). */
function lock(game, id, raw) {
  if (game.status !== 'aim') return { accepted: false, reason: 'round_over' };
  const p = getPlayer(game, id);
  if (!p || p.left) return { accepted: false, reason: 'not_playing' };
  if (p.shot) return { accepted: false, reason: 'already_locked' };
  if (raw === null) {
    p.shot = { text: null, key: null, points: 0, pct: null };
    return { accepted: true, shot: p.shot };
  }
  const j = judge(game.prompt, raw);
  if (!j.ok) return { accepted: false, reason: j.reason, maybe: j.maybe || null };
  p.shot = { text: j.text, key: j.key, points: j.points, pct: j.pct };
  return { accepted: true, shot: p.shot };
}
function lockedIds(game) {
  return active(game).filter((p) => p.shot).map((p) => p.id);
}
const allLocked = (game) => active(game).length > 0 && active(game).every((p) => p.shot);

/** Everybody goes at once: blanks for the silent, half for a BONK. -> the shots. */
function launch(game, now) {
  const live = active(game);
  const same = new Map();
  for (const p of live) {
    if (!p.shot) p.shot = { text: null, key: null, points: 0, pct: null };
    if (p.shot.key) same.set(p.shot.key, (same.get(p.shot.key) || 0) + 1);
  }
  for (const p of live) {
    const s = p.shot;
    s.bonk = !!s.key && same.get(s.key) > 1;
    s.from = p.m;
    s.gain = gainFor(s.points, 0, s.bonk);
    s.ms = flightMs(s.points);
    p.m += s.gain;
    if (s.key) game.taken.add(s.key);
  }
  game.status = 'flight';
  game.launchedAt = now;
  return shotsOf(game);
}
function shotsOf(game) {
  return active(game).filter((p) => p.shot).map((p) => ({
    id: p.id, answer: p.shot.text, points: p.shot.points, pct: p.shot.pct, bonk: !!p.shot.bonk, from: p.shot.from, gain: p.shot.gain, ms: p.shot.ms,
  }));
}

/** The one bounce: in the air, on the list, and an answer nobody has used this round. `grace` covers the trip here. */
function bounce(game, id, raw, now, grace = 0) {
  const p = getPlayer(game, id);
  if (!p || p.left) return { accepted: false, reason: 'not_playing' };
  if (game.status !== 'flight' || !p.shot || !p.shot.points) return { accepted: false, reason: 'round_over' };
  if (p.bounce) return { accepted: false, reason: 'already_locked' };
  if (now > game.launchedAt + p.shot.ms + grace) return { accepted: false, reason: 'round_over' };
  const j = judge(game.prompt, raw);
  if (!j.ok) return { accepted: false, reason: j.reason, maybe: j.maybe || null };
  if (game.taken.has(j.key)) return { accepted: false, reason: 'already_used' };
  game.taken.add(j.key);
  p.bounce = { text: j.text, points: j.points, gain: gainFor(j.points, 1), ms: flightMs(j.points, 1) };
  p.m += p.bounce.gain;
  return { accepted: true, bounce: p.bounce };
}

/** Everybody is down. Closes the prompt; the last one finishes the game. */
function land(game) {
  for (const p of active(game)) {
    if (!p.shot) continue;
    p.rows.push({
      prompt: game.prompt, answer: p.shot.text, second: p.bounce ? p.bounce.text : null, points: p.shot.points,
      gain: p.shot.gain + (p.bounce ? p.bounce.gain : 0), bonk: !!p.shot.bonk,
    });
  }
  game.status = 'landed';
  return { round: game.round, of: game.of, over: game.round >= game.of, players: snapshot(game), deep: deepCut(game.prompt, game.taken, game.rng) };
}

function ready(game, id) {
  const p = getPlayer(game, id);
  if (!p || p.left || game.status !== 'landed') return false;
  p.ready = true;
  return true;
}
/** Every human has pressed NEXT (a bot never holds the room up). */
const allReady = (game) => {
  const humans = active(game).filter((p) => !p.isBot);
  return humans.length > 0 && humans.every((p) => p.ready);
};

function finish(game, reason = 'done') {
  game.status = 'finished';
  game.endReason = reason;
  const pool = active(game);
  const top = Math.max(0, ...pool.map((p) => p.m));
  game.winnerIds = pool.filter((p) => p.m === top).map((p) => p.id);
}
/** True when the game should end now: one player left, or only bots. */
function markLeft(game, id) {
  const p = getPlayer(game, id);
  if (!p) return false;
  p.left = true;
  if (game.status === 'finished') return false;
  const live = active(game);
  return live.length <= 1 || live.every((x) => x.isBot);
}

const snapshot = (game) => game.players.map((p) => ({ id: p.id, name: p.name, isBot: p.isBot, m: p.m, left: p.left }));
function standings(game) {
  return game.players
    .map((p, i) => ({ id: p.id, name: p.name, isBot: p.isBot, m: p.m, left: p.left, rows: p.rows, _i: i }))
    .sort((a, b) => (a.left - b.left) || (b.m - a.m) || (a._i - b._i))
    .map(({ _i, ...rest }) => rest);
}

module.exports = {
  ROUNDS, MAX_PLAYERS, PROMPTS, AIR_MS, BOUNCE_MS, DUD_MS,
  askFor, priorPoints, gainFor, flightMs, judge, nearMiss, membersOf, deepCut,
  createGame, addPlayer, getPlayer, active, startRound, lock, lockedIds, allLocked, launch, shotsOf, bounce, land, ready, allReady,
  finish, markLeft, snapshot, standings,
  botAnswer,
};
