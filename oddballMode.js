// oddballMode.js
// ODDBALL in a room: the T5 plugin around the pure oddball.js. Owns the clocks (3-2-1 -> aim -> flight -> landed -> aim ...),
// the bots' thinking time and the wire. Registered in t5Modes.js, so the room's lifecycle (create / join / public list /
// spectate / start / leave) is the existing one. No host click between prompts: the next one starts by itself.
//
// TIMER SLOTS (the room's standard ones, so every teardown path clears them):
//   countdownTimeout   - the 3-2-1 before prompt 1 (helpers.scheduleTimerAfterCountdown)
//   roundTimerInterval - time's up while aiming, then the landing while in flight (one-shot timeouts)
//   roundPauseTimeout  - the cards before the next prompt
//   blitzBotTimeouts   - the bots' answers and bounces
//
// WIRE (all additive):
//   odd_start  -> room  { players, of, serverNow, goAt }
//   odd_round  -> room  { round, of, prompt, ask, startsAt, endsAt, roundMs, serverNow }   startsAt = reading time is over
//   odd_result -> the sender only { accepted, kind: 'lock' | 'bounce', answer, points, pct, gain, reason, maybe }
//   odd_locked -> room  { ids, total }                      WHO has an answer in, never what it is
//   odd_launch -> room  { round, shots: [{ id, answer, points, pct, bonk, from, gain, ms }], serverNow }
//   odd_bounce -> room  { id, answer, points, gain, ms }    goes off as that player lands
//   odd_land   -> room  { round, of, over, players, deep, nextInMs, serverNow }
//   odd_ready  -> room  { ids, total }                      everybody ready = the next prompt now
//   odd_over   -> room  { winnerIds, reason, standings (+ every row), serverNow }
//   odd_left   -> room  { id }
// From a client: submit_word { word } (first answer, or the bounce in the air), odd_skip, odd_ready, odd_add_bot.
'use strict';

const odd = require('./oddball');
const { logError } = require('./logger');

const GAME_TYPE = 'oddball';
const MODE_NAME = 'LONGSHOT'; // what a player reads (the frontend's src/oddball/name.js); GAME_TYPE stays on the wire
const COUNTDOWN_MS = 3000; // mirrors roomManager's COUNTDOWN_DELAY_MS; only used to PREDICT goAt
// Test hooks shorten the clocks for harnesses. Never set in production.
const num = (name, fallback) => (Number.isFinite(parseInt(process.env[name], 10)) ? parseInt(process.env[name], 10) : fallback);
const LEAD_MS = num('ODD_LEAD_MS', 3000); // time to read the prompt before the seconds run
const ROUND_MS = num('ODD_ROUND_MS', 20000);
const NEXT_MS = num('ODD_NEXT_MS', 8000);
const GRACE_MS = 400; // a bounce typed on time still has to get here
const BOT_FILL_TO = 4; // a game with < 2 humans is topped up to this many
const BOT_SCALE = Math.min(1, ROUND_MS / 20000);

// a fill bot is a hero under its own name: what you see in the seat is what the tag says
const BOT_HEROES = [['GLITCH', 'glitch'], ['HYPE', 'hype'], ['BRAWL', 'brawl'], ['HEX', 'hex'], ['ZIP', 'zip'], ['JINX', 'jinx'], ['NOVA', 'nova'], ['SALTY', 'salty'], ['BUZZ', 'buzz'], ['RIOT', 'riot']];
const SKILL = { easy: [0.1, 0.3], medium: [0.3, 0.6], hard: [0.65, 0.95] };
let botCounter = 0;
function createBotPlayer(difficulty) {
  botCounter += 1;
  const id = `oddbot-${botCounter}-${Math.random().toString(36).slice(2, 8)}`;
  const botDifficulty = SKILL[difficulty] ? difficulty : 'medium';
  const [name, hero] = BOT_HEROES[Math.floor(Math.random() * BOT_HEROES.length)];
  return { id, name, hero, isBot: true, botGameType: GAME_TYPE, botDifficulty, connection: { id, readyState: 1, send() {} } };
}
/** A bot whose name and hero nobody in the room wears. */
function seatBot(room) {
  const names = new Set(room.players.map((p) => String(p.name || '').toUpperCase()));
  const heroes = new Set(room.players.map((p) => p.hero));
  const free = BOT_HEROES.filter(([n, h]) => !names.has(n) && !heroes.has(h));
  const bot = createBotPlayer(['easy', 'medium', 'medium', 'hard'][Math.floor(Math.random() * 4)]);
  const pick = free.length ? free[Math.floor(Math.random() * free.length)] : [`${bot.name} ${botCounter}`, bot.hero];
  [bot.name, bot.hero] = pick;
  room.players.push(bot);
  return bot;
}

function sendTo(room, playerId, type, payload) {
  const p = room.players.find((pl) => pl.id === playerId);
  try {
    if (p && p.connection && p.connection.readyState === 1) p.connection.send(JSON.stringify({ type, payload }));
  } catch {
    /* socket teardown race: the client simply misses this private result */
  }
}
const live = (room, g) => room.game === g && g.status !== 'finished';

/** One guarded one-shot in a room slot; a timer that outlives its game does nothing. */
function later(room, slot, ms, what, fn) {
  const g = room.game;
  clearTimeout(room[slot]);
  room[slot] = setTimeout(() => {
    room[slot] = null;
    try {
      if (live(room, g)) fn();
    } catch (err) {
      logError(what, { roomCode: room.code }, err);
    }
  }, ms);
}

/* ------------------------------ the rounds ------------------------------ */

const logic = { createGame: (players) => odd.createGame(players.map((p) => ({ id: p.id, name: p.name }))) };

function start(room, helpers) {
  const g = room.game;
  for (const p of g.players) p.isBot = !!(room.players.find((x) => x.id === p.id) || {}).isBot;
  const humans = g.players.filter((p) => !p.isBot).length;
  while (humans < 2 && g.players.length < BOT_FILL_TO) odd.addPlayer(g, seatBot(room));
  const now = Date.now();
  g.goAt = now + COUNTDOWN_MS;
  helpers.broadcastToRoom(room, { type: 'odd_start', payload: startPayload(room, now) });
  // dec16: prompt 1 waits for every player's client_ready too (after the 3 s count, capped at 8 s); the client opens
  // its input on odd_round only, so a held prompt never shows anyone an input the server would refuse.
  (helpers.scheduleAfterReady || helpers.scheduleTimerAfterCountdown)(room, () => openRound(room, helpers));
}
// each player's hero rides along: the fill bots sit down after the last room_update
function startPayload(room, now) {
  const g = room.game;
  const heroOf = (id) => (room.players.find((x) => x.id === id) || {}).hero || null;
  return { players: odd.snapshot(g).map((p) => ({ ...p, hero: heroOf(p.id) })), of: g.of, serverNow: now, goAt: g.goAt };
}

function openRound(room, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || g.status === 'finished' || g.status === 'aim') return;
  helpers.clearRoundTimer(room);
  odd.startRound(g);
  helpers.touchRoom(room);
  g.startsAt = Date.now() + LEAD_MS;
  g.endsAt = g.startsAt + ROUND_MS;
  helpers.broadcastToRoom(room, { type: 'odd_round', payload: roundPayload(g) });
  later(room, 'roundTimerInterval', LEAD_MS + ROUND_MS, 'oddball_bell_failed', () => launch(room, helpers));
  for (const p of odd.active(g).filter((x) => x.isBot)) {
    botLater(room, p, (LEAD_MS + 1500 + Math.random() * 9000) * BOT_SCALE, () => {
      if (g.status !== 'aim' || p.shot) return;
      handleSubmit(room, p.id, odd.botAnswer(g.prompt, skillOf(room, p.id), new Set(), g.rng), helpers);
    });
  }
}
const roundPayload = (g) => ({
  round: g.round, of: g.of, prompt: g.prompt, ask: odd.askFor(g.prompt), startsAt: g.startsAt, endsAt: g.endsAt, roundMs: ROUND_MS, serverNow: Date.now(),
});
function skillOf(room, id) {
  const [lo, hi] = SKILL[(room.players.find((p) => p.id === id) || {}).botDifficulty] || SKILL.medium;
  return lo + Math.random() * (hi - lo);
}
function botLater(room, p, ms, fn) {
  const g = room.game;
  const round = g.round;
  if (!Array.isArray(room.blitzBotTimeouts)) room.blitzBotTimeouts = [];
  room.blitzBotTimeouts.push(setTimeout(() => {
    try {
      if (live(room, g) && g.round === round && !p.left) fn();
    } catch (err) {
      logError('oddball_bot_failed', { roomCode: room.code, playerId: p.id }, err);
    }
  }, Math.round(ms)));
}

/** Everyone is in, or time is up. */
function launch(room, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || g.status !== 'aim') return;
  helpers.clearRoundTimer(room);
  const now = Date.now();
  const shots = odd.launch(g, now);
  helpers.broadcastToRoom(room, { type: 'odd_launch', payload: { round: g.round, shots, serverNow: now } });
  const air = Math.max(odd.DUD_MS, ...shots.map((s) => s.ms));
  later(room, 'roundTimerInterval', air + GRACE_MS, 'oddball_land_failed', () => {
    // somebody is on their bounce: wait for that flight too
    const extra = odd.active(g).some((p) => p.bounce) ? odd.BOUNCE_MS : 0;
    if (extra) later(room, 'roundTimerInterval', extra, 'oddball_land_failed', () => land(room, helpers));
    else land(room, helpers);
  });
  for (const p of odd.active(g).filter((x) => x.isBot && x.shot && x.shot.points)) {
    if (Math.random() < 0.5) continue;
    botLater(room, p, 1400 + Math.random() * 2400, () => {
      if (g.status !== 'flight') return;
      const answer = odd.botAnswer(g.prompt, skillOf(room, p.id), g.taken, g.rng);
      if (answer) handleSubmit(room, p.id, answer, helpers);
    });
  }
}

function land(room, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || g.status !== 'flight') return;
  helpers.clearRoundTimer(room);
  g.landing = odd.land(g);
  g.nextAt = Date.now() + NEXT_MS;
  helpers.broadcastToRoom(room, { type: 'odd_land', payload: landPayload(g) });
  later(room, 'roundPauseTimeout', NEXT_MS, 'oddball_next_failed', () => next(room, helpers));
}
const landPayload = (g) => ({ ...g.landing, nextInMs: Math.max(0, g.nextAt - Date.now()), serverNow: Date.now() });

function next(room, helpers) {
  const g = room.game;
  if (!g || g.status !== 'landed') return;
  if (g.round >= g.of) end(room, helpers, 'done');
  else openRound(room, helpers);
}
function end(room, helpers, reason) {
  const g = room.game;
  helpers.clearRoundTimer(room);
  odd.finish(g, reason);
  helpers.broadcastToRoom(room, { type: 'odd_over', payload: { winnerIds: g.winnerIds, reason, standings: odd.standings(g), of: g.of, serverNow: Date.now() } });
}

/* ------------------------------ what players send ------------------------------ */

/** submit_word: the first answer while aiming, the bounce while flying. text null = SKIP. Judged at once, told privately. */
function handleSubmit(room, connectionId, text, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE) return { error: 'no_active_game' };
  if (!odd.getPlayer(g, connectionId)) return { error: 'not_playing' };
  const answer = String(text == null ? '' : text).trim().slice(0, 48);
  const air = g.status === 'flight';
  const res = air ? odd.bounce(g, connectionId, answer, Date.now(), GRACE_MS) : odd.lock(g, connectionId, text === null ? null : answer);
  const kind = air ? 'bounce' : 'lock';
  if (!res.accepted) {
    sendTo(room, connectionId, 'odd_result', { accepted: false, kind, answer, reason: res.reason, maybe: res.maybe || null });
    return { result: { accepted: false, reason: res.reason } };
  }
  helpers.touchRoom(room);
  const got = air ? res.bounce : res.shot;
  sendTo(room, connectionId, 'odd_result', { accepted: true, kind, answer: got.text, points: got.points, pct: air ? null : got.pct });
  if (air) {
    helpers.broadcastToRoom(room, { type: 'odd_bounce', payload: { id: connectionId, answer: got.text, points: got.points, gain: got.gain, ms: got.ms } });
  } else {
    helpers.broadcastToRoom(room, { type: 'odd_locked', payload: lockedPayload(g) });
    if (odd.allLocked(g)) launch(room, helpers);
  }
  return { result: { accepted: true } };
}
const lockedPayload = (g) => ({ ids: odd.lockedIds(g), total: odd.active(g).length });

/** SKIP while aiming: a blank goes in, so the room never waits for somebody who has nothing. */
function handleSkip(room, connectionId, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || g.status !== 'aim') return;
  handleSubmit(room, connectionId, null, helpers);
}

function handleReady(room, connectionId, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || !odd.ready(g, connectionId)) return;
  if (odd.allReady(g)) next(room, helpers);
  else helpers.broadcastToRoom(room, { type: 'odd_ready', payload: { ids: odd.active(g).filter((p) => p.ready).map((p) => p.id), total: odd.active(g).filter((p) => !p.isBot).length } });
}

function handleLeave(room, connectionId, helpers) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || g.status === 'finished' || !odd.getPlayer(g, connectionId)) return;
  const endNow = odd.markLeft(g, connectionId);
  helpers.broadcastToRoom(room, { type: 'odd_left', payload: { id: connectionId } });
  if (endNow) end(room, helpers, 'forfeit');
  else if (g.status === 'aim') {
    helpers.broadcastToRoom(room, { type: 'odd_locked', payload: lockedPayload(g) });
    if (odd.allLocked(g)) launch(room, helpers);
  } else if (g.status === 'landed' && odd.allReady(g)) next(room, helpers);
}

/** odd_add_bot: the host seats a bot in the lobby. */
function addLobbyBot(room) {
  if (room.gameType !== GAME_TYPE) return { error: 'not_an_oddball_room' };
  if (room.game && room.game.status !== 'finished') return { error: 'game_already_started' };
  if (room.players.length >= odd.MAX_PLAYERS) return { error: 'room_full' };
  return { ok: true, bot: seatBot(room) };
}

/** SPECTATE: the frames that put a watcher straight into the game on screen right now. */
function spectateSnapshot(room) {
  const g = room.game;
  if (!g || g.gameType !== GAME_TYPE || g.status === 'finished') return [];
  const out = [{ type: 'odd_start', payload: { ...startPayload(room, Date.now()), spectate: true } }];
  if (!g.round) return out;
  out.push({ type: 'odd_round', payload: roundPayload(g) });
  if (g.status === 'aim') out.push({ type: 'odd_locked', payload: lockedPayload(g) });
  if (g.status === 'flight') {
    out.push({ type: 'odd_launch', payload: { round: g.round, shots: odd.shotsOf(g), serverNow: Date.now() } });
    for (const p of odd.active(g)) if (p.bounce) out.push({ type: 'odd_bounce', payload: { id: p.id, answer: p.bounce.text, points: p.bounce.points, gain: p.bounce.gain, ms: p.bounce.ms } });
  }
  if (g.status === 'landed') out.push({ type: 'odd_land', payload: landPayload(g) });
  return out;
}

module.exports = {
  gameType: GAME_TYPE,
  MODE_NAME,
  minPlayers: 1, // a lone player is fine: bots fill the sky at launch
  logic, start, handleSubmit, handleLeave, spectateSnapshot,
  handleSkip, handleReady, addLobbyBot, createBotPlayer,
};
