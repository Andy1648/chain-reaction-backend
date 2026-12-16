// roomManager.js
// Owns the in-memory map of rooms, and is the only place that runs actual
// setInterval/setTimeout timers - gameLogic.js stays pure/synchronous-ish
// (submitWord is async only because of the dictionary fetch) so the turn
// rules can be reasoned about without thinking about real time.

// The turn/timer/lives/elimination helpers are identical across both game
// modes (they only touch fields common to both game shapes), so we pull
// them once from gameLogic. The mode-specific pieces - createGame and
// submitWord - are resolved per room via logicForGameType().
const {
  getCurrentPlayerId,
  getActivePlayers,
  handleTimeout,
  advanceTurn,
  MIN_PLAYERS_TO_START,
} = require('./gameLogic');

const wordBombLogic = require('./gameLogic');
const { rememberGame, recentFor } = require('./roomMemory');
const categoryBlitzLogic = require('./categoryBlitzLogic');

// Solo Word Bomb bot opponent. wordBombBot supplies the fake player (with a
// mock sink connection), the valid-word lookup, and the difficulty timing; the
// dictionary's markAsValid lets us pre-warm the cache for a bot's chosen word so
// its submission resolves instantly and is guaranteed accepted.
const wordBombBot = require('./wordBombBot');
const { markAsValid } = require('./dictionary');

// Structured logging (level/event/roomCode/playerId JSON lines). logError also
// forwards to Sentry, so the guarded failure paths below report with context.
const { logInfo, logWarn, logError } = require('./logger');

// Category Blitz bot opponent. Same shape as the Word Bomb bot (mock sink
// connection, normal roster entry) but no AI anywhere: it draws answers from
// the category's pre-generated accept-list, so its submissions always resolve
// on the free Stage-1 lookup and never touch the Haiku judge.
const categoryBlitzBot = require('./categoryBlitzBot');
const lobbyBots = require('./lobbyBots');

// [T5] Experimental mode registry. Each T5 mode is a self-contained plugin
// (pure logic + orchestrator in its own t5*Mode.js file); this file only
// routes to it via a handful of generic hooks and hands it t5Helpers. The
// helpers reference hoisted function declarations from this file, so this
// block is safe up top; plugins never require roomManager back (no cycles)
// and only use the room's standard timer slots, so every existing cleanup
// path (resetGame / destroyRoom / _resetRoomsForTesting) tears them down
// unchanged.
const t5Modes = require('./t5Modes').MODES;
const houseRooms = require('./houseRooms');
const t5Helpers = {
  broadcastToRoom,
  scheduleTimerAfterCountdown,
  scheduleAfterReady: scheduleFirstTurnAfterReady, // dec16: Word Race holds race_go behind the client_ready gate
  clearTurnTimer,
  clearRoundTimer,
  touchRoom,
};

/**
 * Returns the logic module (createGame/submit*) for a given game type.
 * Defaults to Word Bomb for anything unrecognized so an old/missing
 * gameType can never leave a room without a logic module.
 */
function logicForGameType(gameType) {
  if (gameType === 'category-blitz') return categoryBlitzLogic;
  if (t5Modes[gameType]) return t5Modes[gameType].logic; // [T5]
  return wordBombLogic;
}

/**
 * True when the room has a LIVE (unfinished) game, in ANY mode's sense of
 * "live". Word Bomb's live game is always status 'in_progress', but Category
 * Blitz also lives in 'between_rounds', so a mode's live game need not carry
 * the 'in_progress' status at all. Guards that mean "is a game running right
 * now" must use this, not a raw in_progress check - keying off in_progress let
 * players join/mutate/restart mid-game during every non-in_progress live phase.
 */
function isGameLive(room) {
  return !!room.game && room.game.status !== 'finished';
}

const ROOM_CODE_LENGTH = 5;
const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid ambiguity

// Max players a single room holds. Was a bare literal in joinRoom; pulled out so
// the join guard and the public-rooms list/quick-play share one source of truth.
const MAX_PLAYERS_PER_ROOM = 8;

// Delay before a game/round timer actually starts ticking, so the frontend's
// 3-2-1-GO countdown (~2.8s) can finish first. Slightly longer than the
// countdown to be safe. The round_start / turn_update message is still sent
// immediately so the countdown can play; only the timer waits.
const COUNTDOWN_DELAY_MS = 3000;
// FIRST-TURN READY HOLD (dec16): Word Bomb's turn 1 / Category Blitz's round 1 clock waits for every connected human to say client_ready (sent
// when their input goes live), and never longer than this - one dead or old client can't stall a room. Measured on a
// Fast 3G + 4x CPU Chromebook profile: the client went typeable ~9 s after game_started, with the timer already at 5/14.
const READY_CAP_MS = 8000;

// PAUSE TO LEARN (Word Bomb, frontend P9c): when a turn BLOWS UP (the timer ran out), the bomb holds this long before
// the next turn's timer starts, so the player who went out can read one valid word for the fragment they missed
// (the client derives it from its own word list — no new message). The post-timeout turn_update carries
// `learnPauseMs` so clients know the timer is held; older clients ignore the field. A submit by the next player
// during the hold is still accepted (handleWordSubmission restarts the timer as usual). Skips do not pause.
const LEARN_PAUSE_MS = 2000;

// Category Blitz: a category reroll is only allowed in the opening window of an
// actively-running round (anti-grief - no yanking the category mid-round).
const REROLL_WINDOW_MS = 5000;

// ---- Room lifecycle safety (single-instance, in-memory) ----
// A non-empty room with no meaningful activity for this long is treated as a
// dead lobby and reaped - UNLESS it's mid-game (an in_progress game is never
// reaped). Empty rooms are still deleted immediately by removePlayer; this only
// catches the still-connected-but-idle ones. Tune ROOM_IDLE_TTL_MS to taste.
const ROOM_IDLE_TTL_MS = 20 * 60 * 1000; // 20 minutes idle
const REAPER_SWEEP_MS = 60 * 1000; // sweep once a minute
// Hard ceiling on concurrent rooms - a backstop against create-spam exhausting
// memory. createRoom refuses past this with a 'server_busy' error.
const MAX_ACTIVE_ROOMS = 500;

const rooms = new Map(); // roomCode -> room object

// LOBBY BOTS (lobbyBots.js): what the lobby-bot timer needs from the room manager, injected so lobbyBots never imports it
// every name sitting in ANY room right now (lowercase): a persona is never in two rooms at once (house or lobby bot)
function namesInRooms() {
  const out = new Set();
  for (const room of rooms.values()) for (const p of room.players) out.add(String(p.name || '').toLowerCase());
  return out;
}

// NO REUSED FACES (nov21): a bot persona seen seated in any room is not dealt into another room for the next hour (a real
// player is not in three lobbies in one evening). Refreshed whenever names are checked; falls back to "not seated now"
// only if the persona pool is ever exhausted.
const RECENT_BOT_NAME_MS = 60 * 60 * 1000;
const recentBotNames = new Map(); // lowercase name -> last seen seated (ms)
function namesRecentlyUsed() {
  const now = Date.now();
  const out = new Set();
  for (const room of rooms.values()) {
    for (const p of room.players) {
      const name = String(p.name || '').toLowerCase();
      out.add(name);
      if (p.isBot) recentBotNames.set(name, now);
    }
  }
  for (const [name, at] of recentBotNames) {
    if (now - at > RECENT_BOT_NAME_MS) recentBotNames.delete(name);
    else out.add(name);
  }
  return out;
}
function makeFreshBot(room) {
  const bot = lobbyBots.makeLobbyBot(room, Math.random, namesRecentlyUsed()) || lobbyBots.makeLobbyBot(room, Math.random, namesInRooms());
  if (bot) recentBotNames.set(String(bot.name).toLowerCase(), Date.now());
  return bot;
}

const lobbyBotDeps = {
  takenNames: () => namesRecentlyUsed(),
  broadcast: (room) => broadcastToRoom(room, buildRoomUpdatePayload(room)),
  maxPlayers: MAX_PLAYERS_PER_ROOM,
  isGameLive: (room) => isGameLive(room),
  onError: (err) => logError('lobby_bot_tick_failed', {}, err),
};
const scheduleLobbyBots = (room) => lobbyBots.scheduleLobbyBots(room, lobbyBotDeps);

// HOUSE ROOMS (houseRooms.js): the server's own bot-hosted public rooms while the list is thin; injected like lobbyBotDeps
const houseDeps = {
  rooms: () => rooms.values(),
  hasRoom: (room) => rooms.get(room.code) === room,
  isGameLive: (room) => isGameLive(room),
  maxPlayers: MAX_PLAYERS_PER_ROOM,
  create: (gameType) => createHouseRoom(gameType),
  destroy: (room) => destroyRoom(room),
  reset: (room) => resetGame(room),
  start: (room) => {
    const res = startGame(room);
    if (res && res.error) logWarn('house_start_failed', { roomCode: room.code, error: res.error });
  },
  // a persona nobody is wearing in ANY room, for this room's mode
  makeBot: (room) => makeFreshBot(room),
  // a bot arriving / drifting off is NOT room activity (touchRoom): an unvisited house room ages out and is replaced
  broadcast: (room) => broadcastToRoom(room, buildRoomUpdatePayload(room)),
  state: {},
  onError: (err) => logError('house_room_tick_failed', {}, err),
};
const houseRoster = (room) => houseRooms.onRosterChange(room, houseDeps);

// Marks a room as alive. Call from the events that prove a room is in active use
// (see the call sites: join, leave, game start, an accepted submission, rematch)
// so the idle reaper only ever removes genuinely dead lobbies. One helper, one
// call per event site, so the "alive" set stays consistent and easy to audit.
function touchRoom(room) {
  if (room) room.lastActivity = Date.now();
}

function generateRoomCode() {
  // Defensive guard (fix/backend-safety): the code space is 32^5 ≈ 33.5M, so a collision is
  // astronomically unlikely — but a bare `do..while (rooms.has(code))` would spin FOREVER if it ever
  // saturated (a corrupted-state / resource-exhaustion hang). Cap the attempts and fail loudly instead
  // of hanging the event loop; the caller (createRoom) surfaces the error rather than blocking.
  const MAX_ATTEMPTS = 100;
  for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
    const code = Array.from({ length: ROOM_CODE_LENGTH }, () =>
      ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)]
    ).join('');
    if (!rooms.has(code)) return code;
  }
  throw new Error('Unable to generate a unique room code (code space saturated)');
}

/**
 * A room holds: the list of connected players (with their live WebSocket
 * connections), the host id, the current game state (or null if not
 * started), and a reference to the active turn-timer interval so it can
 * be cleared on cleanup.
 */
function createRoom(hostConnection, hostName, isPublic = false, opts = {}) {
  // Global cap backstop (DoS guard). The caller surfaces 'server_busy' to the
  // client rather than crashing or silently dropping.
  if (rooms.size >= MAX_ACTIVE_ROOMS) {
    return { error: 'server_busy' };
  }
  const code = generateRoomCode();
  const now = Date.now();
  const room = {
    code,
    hostId: hostConnection.id,
    players: [{ id: hostConnection.id, name: hostName, connection: hostConnection }],
    game: null,
    // Discoverability: private rooms (default) are code-only and never appear in
    // the public list / quick-play; public rooms are joinable by anyone. Set once
    // at creation - nothing mutates it later.
    isPublic: !!isPublic,
    // LOBBY BOTS (lobbyBots.js): opt-in per room - only a client that renders them as players asks (create_room
    // { lobbyBots: true }), and only a PUBLIC room gets them.
    lobbyBots: !!(isPublic && opts.lobbyBots),
    lobbyBotTimer: null,
    // SPECTATE (nov4): read-only watchers of a live public game. NOT players: never in game state, never mapped to the
    // room for actions (server.js keeps them in their own map), they only receive the room's broadcasts.
    spectators: [],
    difficultyKey: 'medium',
    gameType: 'word-bomb', // 'word-bomb' | 'category-blitz'
    // Activity timestamps for the idle reaper. createdAt is fixed; lastActivity
    // is bumped via touchRoom() on every meaningful room event.
    createdAt: now,
    lastActivity: now,
    // Word Bomb uses a per-turn timer; Category Blitz uses a per-round timer
    // plus a between-rounds pause. They are mutually exclusive per game, but
    // both slots live on the room so cleanup is uniform.
    turnTimerInterval: null,
    turnDeadline: null,
    roundTimerInterval: null,
    roundPauseTimeout: null,
    roundDeadline: null,
    // Pending "start the timer after the countdown" setTimeout, if any.
    countdownTimeout: null,
    // Pending solo-bot "submit a word" setTimeout, if the current turn is a bot.
    botMoveTimeout: null,
    botFumbleTimeouts: null,
    // Pending Category Blitz bot "submit an answer" setTimeouts for the current
    // round (one per planned answer). Cleared with the round timer.
    blitzBotTimeouts: [],
  };
  rooms.set(code, room);
  logInfo('room_created', { roomCode: code, playerId: hostConnection.id, isPublic: room.isPublic });
  scheduleLobbyBots(room);
  return { room };
}

/** A HOUSE room: public, opened by ONE lobby-bot persona (its host) waiting for players (houseRooms.js has the rule). */
function createHouseRoom(gameType) {
  const host = makeFreshBot({ gameType, players: [] });
  if (!host) return null;
  const res = createRoom(host.connection, host.name, true);
  if (res.error) return null;
  const room = res.room;
  room.house = true;
  room.gameType = gameType;
  room.players = [host];
  logInfo('house_room_created', { roomCode: room.code, gameType });
  return room;
}

function joinRoom(code, connection, playerName, { allowSpectate = false } = {}) {
  const room = rooms.get(code);
  if (!room) {
    return { error: 'room_not_found' };
  }
  // Live in ANY phase (not just in_progress - see isGameLive): joining a
  // Blitz intermission produced a ghost roster entry (in room.players but not
  // game.players) that got broadcasts but couldn't play or score. A FINISHED
  // game still joins like a lobby.
  if (isGameLive(room)) {
    // STEP 54: a Word Bomb round in progress takes a code-joiner as a SPECTATOR, dealt in at the
    // next turn (gameLogic.dealInPending). Every other mode keeps refusing a live join.
    if (!allowSpectate || room.game.gameType !== 'word-bomb' || room.game.status !== 'in_progress') {
      return { error: 'game_already_started' };
    }
    if (room.players.length >= MAX_PLAYERS_PER_ROOM) {
      return { error: 'room_full' };
    }
    room.players.push({ id: connection.id, name: playerName, connection });
    if (!Array.isArray(room.game.pendingPlayers)) room.game.pendingPlayers = [];
    room.game.pendingPlayers.push({ id: connection.id, name: playerName });
    touchRoom(room);
    logInfo('player_joined_midgame', { roomCode: code, playerId: connection.id });
    return { room, spectator: true };
  }
  // a FULL lobby gives a human the seat a lobby bot was keeping warm (lobby bots never block a real player)
  if (room.players.length >= MAX_PLAYERS_PER_ROOM && !lobbyBots.freeSeatForHuman(room)) {
    return { error: 'room_full' };
  }
  room.players.push({ id: connection.id, name: playerName, connection });
  // a freed seat can have been the host bot's (a house room filling up): the room is the humans' now
  if (!room.players.some((p) => p.id === room.hostId)) room.hostId = (room.players.find((p) => !p.isBot) || room.players[0]).id;
  touchRoom(room); // a join proves the room is alive
  scheduleLobbyBots(room);
  houseRoster(room); // a house lobby: more players drift in (houseRooms.js)
  syncAutoStart(room); // a public lobby's auto-start clock (+5 s per arrival)
  return { room };
}

function getRoom(code) {
  return rooms.get(code);
}

// SPECTATE (nov4, Andy: "public rooms stay listed once a game starts, with SPECTATE"): the modes whose live game a
// watcher can follow from the room's broadcasts + a snapshot; a room holds at most MAX_SPECTATORS watchers
// (nov9: + every T5 mode that can build a snapshot - WORD RACE and MINER; a public room in any other mode is listed
// with watch: 'unsupported', so the client never offers a SPECTATE that would be refused)
const SPECTATABLE = new Set(['word-bomb', 'category-blitz']);
// OPT-IN like lobby bots: only a client that sends watchAll (it can draw a Word Race / MINER watch view) is offered them;
// an older client keeps seeing those live rooms as unwatchable.
const canWatchType = (gameType, watchAll = true) =>
  SPECTATABLE.has(gameType) || !!(watchAll && t5Modes[gameType] && typeof t5Modes[gameType].spectateSnapshot === 'function');
const MAX_SPECTATORS = 20;

/** Watch a PUBLIC room's LIVE game, read-only. Returns { room } or { error }. */
function spectateRoom(code, connection, name, { watchAll = false } = {}) {
  const room = rooms.get(code);
  if (!room) return { error: 'room_not_found' };
  if (!room.isPublic) return { error: 'room_not_public' };
  if (!isGameLive(room)) return { error: 'not_live' };
  if (!canWatchType(room.game.gameType, watchAll)) return { error: 'spectate_unsupported' };
  if (room.players.some((p) => p.id === connection.id)) return { error: 'already_playing' };
  room.spectators = (room.spectators || []).filter((p) => p.id !== connection.id);
  if (room.spectators.length >= MAX_SPECTATORS) return { error: 'spectators_full' };
  room.spectators.push({ id: connection.id, name, connection });
  logInfo('spectator_joined', { roomCode: code, playerId: connection.id });
  return { room };
}

/** Stop watching (left, joined something else, disconnected). No-op if not watching. */
function unspectate(room, connectionId) {
  if (!room || !room.spectators) return;
  room.spectators = room.spectators.filter((p) => p.id !== connectionId);
}

/** The frames that put a new watcher straight into the live game view: Word Bomb's turn, Blitz's current round. */
function buildSpectateSnapshot(room) {
  const { game } = room;
  if (!game) return [];
  if (game.gameType === 'word-bomb' && Array.isArray(game.turnOrder)) return [buildTurnUpdatePayload(room)];
  if (game.gameType === 'category-blitz') {
    const left = room.roundDeadline ? Math.max(0, Math.ceil((room.roundDeadline - Date.now()) / 1000)) : game.roundTimeSeconds;
    return [{
      type: 'round_start',
      payload: {
        round: game.currentRound,
        totalRounds: game.rounds,
        category: game.currentCategory,
        ...categoryBlitzLogic.roundMeta(game.currentCategory),
        timerSeconds: left,
        rerollsRemaining: game.rerollsRemaining,
        spectate: true, // mid-round: no round-1 countdown on the watcher's screen
      },
    }];
  }
  if (t5Modes[game.gameType] && typeof t5Modes[game.gameType].spectateSnapshot === 'function') {
    return t5Modes[game.gameType].spectateSnapshot(room);
  }
  return [];
}

/**
 * Returns the list of joinable PUBLIC rooms for the lobby browser. A room is
 * listed only if it's public AND waiting (no game object yet) AND not full.
 * In-progress, finished, and private rooms are all excluded - so every entry
 * here is something a player can actually join right now. `status` is always
 * 'waiting' by construction; it's included so the client doesn't have to infer
 * it. No connections/internal fields leak - just the display-safe summary.
 */
/** Whether a LIVE room can take a watcher, and if not why: 'open' | 'full' | 'unsupported'. */
function watchState(room, watchAll) {
  const watch = !canWatchType(room.game.gameType, watchAll) ? 'unsupported' : (room.spectators || []).length >= MAX_SPECTATORS ? 'full' : 'open';
  return { canSpectate: watch === 'open', watch };
}

/**
 * A live game's one moving number for its list row (dec10, Andy: "the number of ppl in room should actively update or they
 * look like bots"): how many are still in (Word Bomb) or the round it is on (Category Blitz). Real state, nothing else.
 */
function liveProgress(room) {
  const g = room.game;
  if (room.gameType === 'category-blitz' && Number.isFinite(g.currentRound)) return { round: g.currentRound };
  if (room.gameType === 'word-bomb' && Array.isArray(g.players)) return { left: g.players.filter((p) => !p.eliminated).length };
  return {};
}

function listPublicRooms({ withLive = false, watchAll = false, note = true } = {}) {
  if (note) houseRooms.noteListed(houseDeps); // someone is looking at the list: the house stays lively (houseRooms.js)
  const out = [];
  for (const room of rooms.values()) {
    if (!room.isPublic) continue;
    // SPECTATE (nov4): a room in a LIVE game stays listed as 'playing' (watchable, full or not); a waiting / finished
    // room is listed only while a seat is free (a finished game still joins like a lobby)
    // (only for a client that can WATCH - list_public_rooms { withLive: true }; an older one would offer JOIN on a live game)
    const live = isGameLive(room);
    if (live && !withLive) continue;
    if (!live && room.players.length >= MAX_PLAYERS_PER_ROOM) continue; // not full
    // feat/public-rooms-host (menu OPEN ROOMS panel): the host's display name + equipped hero so a
    // row can say WHO is waiting. Both are already public in room_update; hostHero is omitted when
    // the host hasn't sent set_hero (the client falls back to the mode icon).
    const host = room.players.find((p) => p.id === room.hostId);
    out.push({
      code: room.code,
      playerCount: room.players.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      gameType: room.gameType,
      // a game that just ended (results on screen, still joinable for the rematch) is FINISHED, not waiting (FE #741)
      status: live ? 'playing' : room.game && room.game.status === 'finished' ? 'finished' : 'waiting',
      spectators: (room.spectators || []).length,
      ...(live ? { ...watchState(room, watchAll), ...liveProgress(room) } : {}),
      // a lobby counting down to its auto-start: the row says STARTS IN
      ...(!live && room.autoStartAt ? { startsInMs: Math.max(0, room.autoStartAt - Date.now()) } : {}),
      hostName: host ? host.name : null,
      ...(host && host.hero ? { hostHero: host.hero } : {}),
    });
  }
  return out;
}

/**
 * Quick Play: drop the player straight into a game. Ranks all public waiting
 * rooms fullest-first (fill rooms up rather than scatter players thin), then
 * tries to join each in turn. The actual not-full / not-started guard is
 * joinRoom's - so if the top candidate fills up or starts between our snapshot
 * and the join attempt, that join just errors and we fall through to the next
 * candidate (race-safe, no locking needed on a single instance).
 *
 * If nothing joinable exists, creates a fresh PUBLIC room so the player still
 * lands somewhere (and others can quick-play into it next). The create path is
 * gated by `allowCreate` (the caller's per-connection create throttle) so
 * quick-play can't be abused to spam the registry; createRoom's global cap is
 * the final backstop. Returns { room, created } on success, or { error }.
 */
function quickPlay(connection, playerName, allowCreate, opts = {}) {
  const candidates = [];
  for (const room of rooms.values()) {
    if (!room.isPublic) continue;
    if (room.game !== null) continue; // waiting only
    candidates.push(room);
  }
  // Fullest-not-full first. Full rooms may still be in here (snapshot race); we
  // let joinRoom reject them and move on rather than pre-filtering, so the
  // "retry next candidate on a full/started race" behavior is the same code
  // path whether the room filled a tick ago or mid-loop.
  candidates.sort((a, b) => b.players.length - a.players.length);
  for (const room of candidates) {
    const res = joinRoom(room.code, connection, playerName);
    if (!res.error) return { room: res.room, created: false };
    // room_full / game_already_started / room_not_found => try the next one.
  }

  // Nothing to join - make a new public room (subject to the create throttle).
  if (typeof allowCreate === 'function' && !allowCreate()) {
    return { error: 'rate_limited' };
  }
  const res = createRoom(connection, playerName, true, opts);
  if (res.error) return { error: res.error };
  return { room: res.room, created: true };
}

function broadcastToRoom(room, message) {
  const payload = JSON.stringify(message);
  [...room.players, ...(room.spectators || [])].forEach((p) => {
    // Per-recipient try/catch: readyState can flip between the check and the
    // send (socket teardown race), and one bad socket must not abort the rest
    // of the room's broadcast — or, when called from a timer, crash the process.
    try {
      if (p.connection.readyState === 1 /* WebSocket.OPEN */) {
        p.connection.send(payload);
      }
    } catch (err) {
      logWarn('broadcast_send_failed', { roomCode: room.code, playerId: p.id, msgType: message.type }, err);
    }
  });
}

// AUTO-START (Andy nov12: public rooms "sometimes they dont start early enough… they must start after like + 5 sec (for
// every player joining) after the first"). THE SERVER OWNS THE CLOCK: once a PUBLIC lobby holds 2+ players (at least one
// of them a human), a deadline is set AUTO_BASE_MS out; every later arrival adds AUTO_STEP_MS, never more than AUTO_MAX_MS
// from now; dropping below 2 players (or to no humans) cancels it. When it fires the game starts as if the host pressed
// START (who still can, earlier). Private (code) rooms never auto-start. The deadline rides room_update (autoStartInMs)
// and the public list (startsInMs); clients only draw it. House rooms with a human follow the same visible rule.
const AUTO_BASE_MS = Number(process.env.AUTO_START_BASE_MS) || 20000;
const AUTO_STEP_MS = Number(process.env.AUTO_START_STEP_MS) || 5000;
const AUTO_MAX_MS = Number(process.env.AUTO_START_MAX_MS) || 45000;

function clearAutoStart(room) {
  if (room && room.autoStartTimer) clearTimeout(room.autoStartTimer);
  if (room) { room.autoStartTimer = null; room.autoStartAt = null; }
}

/** Re-check the auto-start clock against the roster. Idempotent: it only reacts to a change in the head count. */
function syncAutoStart(room) {
  if (!room) return;
  const n = room.players.length;
  const humans = room.players.filter((p) => !p.isBot).length;
  const prev = room.autoPrevN || 0;
  room.autoPrevN = n;
  // a HOUSE lobby runs the same clock with bots only (a real lobby of 2+ always shows STARTS IN; houseRooms.js)
  if (!room.isPublic || room.game || n < 2 || (humans < 1 && !room.house)) { clearAutoStart(room); return; }
  const now = Date.now();
  if (!room.autoStartAt) room.autoStartAt = now + AUTO_BASE_MS;
  else if (n > prev) room.autoStartAt = Math.min(room.autoStartAt + AUTO_STEP_MS * (n - prev), now + AUTO_MAX_MS);
  else return; // same or fewer players (still 2+): the clock runs on
  if (room.autoStartTimer) clearTimeout(room.autoStartTimer);
  room.autoStartTimer = setTimeout(() => {
    room.autoStartTimer = null;
    room.autoStartAt = null;
    try {
      if (rooms.get(room.code) !== room || room.game || !room.isPublic) return;
      if (room.players.length < 2) return;
      // no human: only a house lobby, and only if the house can run another game (else the lobby breaks up)
      if (!room.players.some((p) => !p.isBot) && !(room.house && houseRooms.autoStartDue(room, houseDeps))) return;
      const res = startGame(room);
      if (res && res.error) logWarn('auto_start_failed', { roomCode: room.code, error: res.error });
      else logInfo('auto_started', { roomCode: room.code, players: room.players.length });
    } catch (err) {
      logError('auto_start_failed', { roomCode: room.code }, err);
    }
  }, Math.max(0, room.autoStartAt - now));
  if (room.autoStartTimer.unref) room.autoStartTimer.unref();
}

function buildRoomUpdatePayload(room) {
  syncAutoStart(room); // every roster change ends in a room_update: the clock follows the head count (see above)
  return {
    type: 'room_update',
    payload: {
      code: room.code,
      hostId: room.hostId,
      difficultyKey: room.difficultyKey,
      gameType: room.gameType,
      isPublic: !!room.isPublic,
      // Category Blitz: host-selected packs (null = all). Lets every client mirror
      // the host's pack choice in the lobby. null until the host sends set_packs.
      selectedPacks: room.selectedPacks || null,
      // Category Blitz: host-selected game length (3 / 5 / 10); 3 until set_rounds.
      blitzRounds: room.blitzRounds || 3,
      // AUTO-START: this public lobby starts on its own this long from now (the host may still start it earlier)
      ...(room.autoStartAt && !room.game ? { autoStartInMs: Math.max(0, room.autoStartAt - Date.now()) } : {}),
      // how many are watching a live game (the players' screens can say so)
      watchers: (room.spectators || []).length,
      players: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        // Surfaced so the lobby can mark the bot and offer a REMOVE BOT control;
        // botDifficulty (easy|medium|hard) is the bot's own skill, shown on its card.
        ...(p.isBot ? { isBot: true, botDifficulty: p.botDifficulty || 'medium' } : {}),
        // LOBBY BOT: the client draws it as a player (no BOT tag / remove control) - but it stays isBot above, so every
        // payout / gem / match-win rule that treats bot rivals differently still applies (never farmable)
        ...(p.lobbyBot ? { lobbyBot: true } : {}),
        // The player's equipped HERO (set_hero) so every client draws everyone's real hero in their seat.
        ...(p.hero ? { hero: p.hero } : {}),
      })),
    },
  };
}

// These two builders are Word Bomb-only. Category Blitz is round-based and
// simultaneous, so it broadcasts its own round_start / round_end / game_over
// payloads (built inline in startRoundTimer) rather than turn updates.
function buildTurnUpdatePayload(room) {
  const { game } = room;
  return {
    type: 'turn_update',
    payload: {
      currentPlayerId: getCurrentPlayerId(game),
      timerSeconds: game.currentTimerSeconds,
      // Single source of truth for the heart count: the tier's starting lives,
      // so the client draws exactly as many hearts as the game actually grants.
      maxLives: game.maxLives,
      combo: game.currentCombo,
      usedWords: Array.from(game.usedWords),
      players: game.players.map((p) => ({
        id: p.id,
        name: room.players.find((rp) => rp.id === p.id)?.name || 'Unknown',
        lives: p.lives,
        eliminated: p.eliminated,
      })),
      // STEP 54: who is watching and will be dealt in next turn (empty when nobody joined late).
      spectators: (game.pendingPlayers || []).map((p) => ({ id: p.id, name: p.name })),
    },
  };
}

function buildGameOverPayload(room) {
  const { game } = room;
  return {
    type: 'game_over',
    payload: {
      winnerId: game.winnerId,
      usedWords: Array.from(game.usedWords),
      // Server-authoritative tallies so the summary can show skips and timeouts
      // as distinct numbers rather than lumping skips in with timeouts.
      stats: {
        timeouts: game.timeoutCount || 0,
        skips: game.skipCount || 0,
      },
    },
  };
}

/**
 * Starts (or restarts) the wall-clock countdown for the current turn.
 * Broadcasts a tick every second so all clients stay in sync, and fires
 * a timeout if the deadline passes with no submission. Always clears any
 * pre-existing interval first so we never end up with two timers racing.
 */
function startTurnTimer(room) {
  clearTurnTimer(room);

  const { game } = room;
  let remaining = game.currentTimerSeconds;
  room.turnDeadline = Date.now() + remaining * 1000;

  // guardRoom: a throw in here (corrupt game state, a bad payload builder)
  // would otherwise hit uncaughtException and take down the whole process.
  room.turnTimerInterval = setInterval(() => guardRoom(room, 'turn_timer_error', () => {
    remaining -= 1;

    if (remaining <= 0) {
      expireTurn(room);
      return;
    }

    broadcastToRoom(room, { type: 'timer_tick', payload: { secondsRemaining: remaining } });
  }), 1000);

  // If the player who just gained the turn is a bot, line up its move within
  // this timer window. No-op for human turns.
  maybeScheduleBotMove(room);
}

/**
 * The current turn TIMES OUT: the player loses a life, everyone hears turn_timeout + the new state,
 * and the next turn's timer starts (or game_over). The turn timer's deadline calls this; so does a
 * choking bot that has run out of attempts (scheduleBotFumble) — the same life, lost sooner.
 */
function expireTurn(room) {
  const { game } = room;
  clearTurnTimer(room);
  const { eliminatedPlayerId } = handleTimeout(game);

  broadcastToRoom(room, {
    type: 'turn_timeout',
    payload: { eliminatedPlayerId },
  });

  // Always send the post-timeout state BEFORE any game_over. When this
  // timeout eliminates the last-but-one player the game finishes, and the
  // eliminated player's final lives (0) + eliminated flag live in this
  // turn_update. Without it the client froze on the PREVIOUS turn's lives
  // (still showing a filled heart) and never counted the eliminating
  // timeout - the summary read one short (e.g. "2 TIMEOUTS" for a 3-life
  // elimination). See also the skip path in server.js.
  if (game.status === 'finished') {
    broadcastToRoom(room, buildTurnUpdatePayload(room));
    broadcastToRoom(room, buildGameOverPayload(room));
  } else {
    // PAUSE TO LEARN: the bomb holds LEARN_PAUSE_MS, then the next turn's timer starts (startTurnTimer clears the
    // hold if a submit lands first). The hold rides room.countdownTimeout, so clearTurnTimer / game end clear it.
    const update = buildTurnUpdatePayload(room);
    update.payload.learnPauseMs = LEARN_PAUSE_MS;
    broadcastToRoom(room, update);
    clearCountdownTimeout(room);
    room.countdownTimeout = setTimeout(() => {
      room.countdownTimeout = null;
      guardRoom(room, 'learn_pause_error', () => {
        if (room.game === game && game.status === 'in_progress') startTurnTimer(room);
      });
    }, LEARN_PAUSE_MS);
  }
}

function clearTurnTimer(room) {
  if (room.turnTimerInterval) {
    clearInterval(room.turnTimerInterval);
    room.turnTimerInterval = null;
  }
  clearCountdownTimeout(room);
  clearBotMove(room);
}

/**
 * Clears a pending countdown-delay timeout (the gap between sending
 * round_start / turn_update and actually starting the timer).
 */
function clearCountdownTimeout(room) {
  if (room.countdownTimeout) {
    clearTimeout(room.countdownTimeout);
    room.countdownTimeout = null;
  }
  if (room.readyCapTimeout) {
    clearTimeout(room.readyCapTimeout);
    room.readyCapTimeout = null;
  }
  room.readyGate = null;
}

/**
 * Schedules a timer-start function to run after the countdown delay, so the
 * timer doesn't begin until the frontend's 3-2-1-GO countdown has finished.
 * Any previously pending countdown is cleared first.
 */
function scheduleTimerAfterCountdown(room, startFn) {
  clearCountdownTimeout(room);
  room.countdownTimeout = setTimeout(() => {
    room.countdownTimeout = null;
    // Timer context: a throw in the start function must fail this room only.
    guardRoom(room, 'countdown_start_error', () => startFn(room));
  }, COUNTDOWN_DELAY_MS);
}

/**
 * Word Bomb turn 1 / Category Blitz round 1 (dec16): like scheduleTimerAfterCountdown, but the clock starts at
 * max(the 3 s countdown, every connected human's client_ready), capped at READY_CAP_MS.
 * A client that never sends client_ready (an old bundle) gets the cap. Any clearTurnTimer /
 * clearCountdownTimeout (a word accepted during the hold, a skip, a rematch, the room closing)
 * drops the gate with the countdown.
 */
function scheduleFirstTurnAfterReady(room, startFn) {
  clearCountdownTimeout(room);
  const gate = { startFn, countdownDone: false, ready: new Set() };
  room.readyGate = gate;
  room.countdownTimeout = setTimeout(() => {
    room.countdownTimeout = null;
    gate.countdownDone = true;
    releaseReadyGate(room, false);
  }, COUNTDOWN_DELAY_MS);
  room.readyCapTimeout = setTimeout(() => {
    room.readyCapTimeout = null;
    releaseReadyGate(room, true);
  }, READY_CAP_MS);
}

function humansReady(room, gate) {
  // only humans dealt into THIS game (Word Bomb's turnOrder / Word Race's racers / LONGSHOT's players): a code-joiner seated mid-countdown
  // waits for the next turn / race and never holds anyone up. Blitz has neither: every connected human counts.
  const g = room.game;
  let ids = null;
  if (g && Array.isArray(g.turnOrder)) ids = g.turnOrder;
  else if (g && Array.isArray(g.racers)) ids = g.racers.map((r) => r.id);
  else if (g && g.gameType === 'oddball' && Array.isArray(g.players)) ids = g.players.map((p) => p.id); // LONGSHOT
  const dealt = ids ? new Set(ids) : null;
  return room.players
    .filter((p) => !p.isBot && p.connection && p.connection.readyState === 1 && (!dealt || dealt.has(p.id)))
    .every((p) => gate.ready.has(p.id));
}

function releaseReadyGate(room, force) {
  const gate = room.readyGate;
  if (!gate || !gate.countdownDone) return;
  if (!force && !humansReady(room, gate)) return;
  const { startFn } = gate;
  clearCountdownTimeout(room); // drops the gate + the cap timer
  guardRoom(room, 'countdown_start_error', () => startFn(room));
}

/** client_ready from a seated player: their input is live. A no-op outside a turn-1 hold. */
function markClientReady(room, connectionId) {
  const gate = room && room.readyGate;
  if (!gate || !room.players.some((p) => p.id === connectionId)) return;
  gate.ready.add(connectionId);
  releaseReadyGate(room, false);
}

/**
 * Category Blitz round timer. Counts down game.roundTimeSeconds, broadcasting
 * a timer_tick every second (same shape as the Word Bomb turn timer). When
 * time runs out it ends the round, broadcasts round_end with everyone's
 * results (the endRound snapshot, including sampleAnswers - acceptable
 * answers nobody gave), then after an intermission that scales with the player count (intermissionMs) either advances to the next
 * round (round_start + a fresh round timer) or, if all rounds are done,
 * broadcasts game_over with the final scoreboard.
 */
function startRoundTimer(room) {
  clearRoundTimer(room);

  const { game } = room;
  let remaining = game.roundTimeSeconds;
  room.roundDeadline = Date.now() + remaining * 1000;
  // Wall-clock moment this round actually started ticking - used to enforce the
  // reroll opening window (rerolls are only allowed in the first few seconds).
  room.roundStartedAt = Date.now();

  // guardRoom on the tick AND the intermission: both mutate game state from a
  // timer, so an unexpected throw must fail this room, not the process.
  room.roundTimerInterval = setInterval(() => guardRoom(room, 'round_timer_error', () => {
    remaining -= 1;

    if (remaining <= 0) {
      clearRoundTimer(room);

      const results = categoryBlitzLogic.endRound(game);
      // The break scales with the room (Andy oct19): the client counts down nextInMs, the timeout below waits it.
      const pauseMs = categoryBlitzLogic.intermissionMs(game.players.length);
      broadcastToRoom(room, { type: 'round_end', payload: { ...results, nextInMs: pauseMs } });

      // Intermission so players can read the round results before the next
      // category drops (or the game ends).
      room.roundPauseTimeout = setTimeout(() => guardRoom(room, 'round_intermission_error', () => {
        room.roundPauseTimeout = null;

        const next = categoryBlitzLogic.startNextRound(game);
        if (next === null) {
          broadcastToRoom(room, {
            type: 'game_over',
            payload: {
              winnerId: game.winnerId,
              finalScores: categoryBlitzLogic.getScoreboard(game),
              // Daily Challenge games stamp their day info so the client can
              // record the streak against the SERVER's day, not its own clock.
              ...(game.daily ? { daily: game.daily } : {}),
            },
          });
        } else {
          // Announce the next round immediately so its countdown can play,
          // then delay the round timer until the countdown finishes.
          broadcastToRoom(room, { type: 'round_start', payload: next });
          scheduleTimerAfterCountdown(room, startRoundTimer);
        }
      }), pauseMs);

      return;
    }

    broadcastToRoom(room, { type: 'timer_tick', payload: { secondsRemaining: remaining } });
  }), 1000);

  // Line up this round's bot answers (if any bots are in the room) against the
  // clock that just started ticking. No-op for bot-less rooms.
  scheduleBlitzBotAnswers(room);
}

function clearRoundTimer(room) {
  if (room.roundTimerInterval) {
    clearInterval(room.roundTimerInterval);
    room.roundTimerInterval = null;
  }
  if (room.roundPauseTimeout) {
    clearTimeout(room.roundPauseTimeout);
    room.roundPauseTimeout = null;
  }
  clearCountdownTimeout(room);
  clearBlitzBotTimers(room);
}

/** Cancels every pending Category Blitz bot answer for the current round. */
function clearBlitzBotTimers(room) {
  if (Array.isArray(room.blitzBotTimeouts)) {
    room.blitzBotTimeouts.forEach((handle) => clearTimeout(handle));
  }
  room.blitzBotTimeouts = [];
}

/**
 * Plans and schedules the round's bot answers for every bot in a Category
 * Blitz room. Called from startRoundTimer, so the schedule always tracks the
 * real clock: a new round, a reroll, or a rematch each re-plans from scratch,
 * and clearRoundTimer (round end, reroll, reset, room teardown) cancels every
 * pending answer - a bot can never submit after the round ends or during the
 * between-rounds intermission. Each answer goes through the SAME
 * handleCategoryAnswer path a human uses; because it's drawn from the
 * category's accept-list, Stage-1 validation accepts it with no AI call.
 */
function scheduleBlitzBotAnswers(room) {
  const { game } = room;
  if (!game || game.gameType !== 'category-blitz' || game.status !== 'in_progress') return;

  clearBlitzBotTimers(room);

  const roundCategory = game.currentCategory;
  room.players.filter((p) => p.isBot).forEach((bot) => {
    const offsets = categoryBlitzBot.buildAnswerSchedule(
      bot.botDifficulty || 'medium',
      game.roundTimeSeconds
    );
    offsets.forEach((delayMs) => {
      const handle = setTimeout(async () => {
        // Whole body in try/catch (not just the await): this runs on a timer,
        // so even a throw in the guards below would otherwise crash the
        // process. A bot hiccup only costs the bot its beat - the round and
        // the room carry on - so this logs rather than failing the room.
        try {
          // The world may have moved on while we waited (round ended, category
          // rerolled, game reset, bot removed) - re-check before touching anything.
          // clearBlitzBotTimers already cancels on those paths; these guards make
          // a stray timer harmless even if a new cleanup path forgets to.
          if (!room.game || room.game.gameType !== 'category-blitz') return;
          if (room.game.status !== 'in_progress') return;
          if (room.game.currentCategory !== roundCategory) return;
          if (!room.players.some((p) => p.id === bot.id)) return;

          const gamePlayer = room.game.players.find((p) => p.id === bot.id);
          if (!gamePlayer) return;

          const answer = categoryBlitzBot.pickAnswer(roundCategory, gamePlayer.answers, bot.botDifficulty || 'medium');
          if (!answer) return; // no accept-list / nothing left -> the bot blanks this beat

          await handleCategoryAnswer(room, bot.id, answer);
        } catch (err) {
          logError('blitz_bot_answer_failed', { roomCode: room.code, playerId: bot.id }, err);
        }
      }, delayMs);
      room.blitzBotTimeouts.push(handle);
    });
  });
}

/* ============================================================= */
/* ==================  SOLO BOT OPPONENT (ADD/REMOVE)  ========= */
/* ============================================================= */

// Which bot module builds the roster entry for each game mode. Modes absent
// here don't support bots at all.
const BOT_FACTORY_BY_GAME_TYPE = {
  'word-bomb': wordBombBot,
  'category-blitz': categoryBlitzBot,
};

/**
 * Adds a single bot opponent to a solo Word Bomb or Category Blitz room at the
 * requested difficulty. Explicit (player-triggered via add_bot), NOT automatic -
 * a lone player chooses to play a bot rather than one being forced on them. The
 * bot is a normal roster entry with a mock connection, so it renders like any
 * player and submits through the same path humans use. Its `botDifficulty` is
 * independent of the room's difficulty setting and drives only the bot's own
 * behavior (Word Bomb: speed/miss rate; Blitz: answers-per-round and pacing).
 *
 * Guards: a bot-supporting mode only, no live game, exactly one human, and no
 * bot already present. Returns { ok } or { error }.
 */
function addBot(room, difficulty) {
  if (!room) return { error: 'no_room' };
  if (isGameLive(room)) return { error: 'game_already_started' };
  const botFactory = BOT_FACTORY_BY_GAME_TYPE[room.gameType];
  if (!botFactory) return { error: 'bot_mode_unsupported' };
  if (room.players.some((p) => p.isBot && !p.lobbyBot)) return { error: 'bot_already_added' };
  if (room.players.filter((p) => !p.isBot).length !== 1) return { error: 'bot_solo_only' };

  room.players.push(botFactory.createBotPlayer(difficulty));
  return { ok: true };
}

/**
 * Removes the bot from a room (the player kicked it before starting, or a game
 * teardown wants a clean roster). No-op if there's no bot. Returns { ok }.
 */
function removeBot(room) {
  if (!room) return { error: 'no_room' };
  if (isGameLive(room)) return { error: 'game_already_started' };
  room.players = room.players.filter((p) => !p.isBot || p.lobbyBot); // the solo bot only - lobby bots come and go on their own
  return { ok: true };
}

/** Clears a pending bot move so two can never race onto the same/next turn. */
function clearBotMove(room) {
  if (room.botMoveTimeout) {
    clearTimeout(room.botMoveTimeout);
    room.botMoveTimeout = null;
  }
  // A choking bot's visible fumble (scheduleBotFumble) dies with the move it stands in for.
  if (room.botFumbleTimeouts) {
    room.botFumbleTimeouts.forEach(clearTimeout);
    room.botFumbleTimeouts = null;
  }
}

/**
 * A choking bot still visibly TRIES (wordBombBot.fumblePlan): a couple of abandoned starts relayed
 * over typing_update, then the normal turn timeout. Display-only: no game-state mutation, the
 * same frame a human's keystrokes travel on. Every step re-checks that the bot still holds the turn.
 */
function scheduleBotFumble(room, botId, botDifficulty) {
  const { game } = room;
  // A choke starts fumbling at the bot's normal reaction delay, but never later than 30% into the
  // turn: on a fast room (7 s HELL) an easy bot's 4-8 s delay would otherwise leave no room for a
  // single attempt and the board would sit frozen again.
  const turnMs = Math.max(0, (game.currentTimerSeconds || 0) * 1000);
  const first = Math.min(
    wordBombBot.computeDelayMs(botDifficulty, game.currentTimerSeconds),
    Math.max(wordBombBot.MIN_REACTION_MS, Math.round(turnMs * 0.3)),
  );
  // Dead-end attempts only: never the start of a playable word (see wordBombBot NO FREE ANSWERS).
  const attempts = [];
  for (let i = 0; i < wordBombBot.FUMBLE_MAX_TRIES; i++) {
    const seed = wordBombBot.pickWord(game.currentCombo, game.usedWords);
    const attempt = seed && wordBombBot.deadEndAttempt(seed, game.currentCombo);
    if (attempt) attempts.push(attempt);
  }
  const plan = wordBombBot.fumblePlan(attempts, first, game.currentTimerSeconds);
  room.botFumbleTimeouts = plan.map((step) => setTimeout(() => {
    try {
      if (!room.game || room.game.status !== 'in_progress') return;
      if (getCurrentPlayerId(room.game) !== botId) return;
      broadcastToRoom(room, { type: 'typing_update', payload: { playerId: botId, text: step.text } });
    } catch (err) {
      logError('bot_fumble_failed', { roomCode: room.code, playerId: botId }, err);
    }
  }, step.at));
  // BA1 (oct2): once the attempts are done the bot CONCEDES instead of sitting out the whole fuse
  // (8-9% of bot turns burned a mean 13 s of dead air; 48-59% of CHILL games had a 15 s+ stretch).
  // Same timeout, same life — just sooner: after the last attempt + FUMBLE_CONCEDE_AFTER_MS, never
  // later than FUMBLE_CONCEDE_CAP_MS into the turn, and never past the real deadline (then the turn
  // timer simply fires as before).
  const lastAt = plan.length ? plan[plan.length - 1].at : first;
  const concedeAt = Math.min(lastAt + wordBombBot.FUMBLE_CONCEDE_AFTER_MS, wordBombBot.FUMBLE_CONCEDE_CAP_MS);
  if (concedeAt < turnMs - 500) {
    room.botFumbleTimeouts.push(setTimeout(() => guardRoom(room, 'bot_concede_error', () => {
      if (!room.game || room.game.status !== 'in_progress') return;
      if (getCurrentPlayerId(room.game) !== botId) return;
      expireTurn(room);
    }), concedeAt));
  }
}

/**
 * If it's a bot's turn, schedule its move. The bot waits a difficulty-scaled
 * fraction of the turn timer, then submits a real valid word through the SAME
 * handleWordSubmission path a human uses. A difficulty-scaled "miss" chance (or
 * the rare case of no available word) makes it do nothing instead, letting the
 * normal turn timeout fire and cost it a life. Any previously scheduled bot move
 * is cleared first. Word Bomb only; a no-op when the current player is human.
 */
function maybeScheduleBotMove(room) {
  const { game } = room;
  if (!game || game.gameType !== 'word-bomb' || game.status !== 'in_progress') return;

  clearBotMove(room);

  const currentId = getCurrentPlayerId(game);
  const rosterEntry = room.players.find((p) => p.id === currentId);
  if (!rosterEntry || !rosterEntry.isBot) return;

  // The bot's skill is its OWN difficulty (chosen when it was added), independent
  // of the room's timer difficulty. Fall back to medium if somehow unset.
  const botDifficulty = rosterEntry.botDifficulty || 'medium';

  // Choke this turn: the running turn timer will time it out. It still visibly tries (a fumble),
  // so the board never sits frozen for the whole fuse.
  if (wordBombBot.rollMiss(botDifficulty, game.currentTimerSeconds)) {
    scheduleBotFumble(room, currentId, botDifficulty);
    return;
  }

  const delayMs = wordBombBot.computeDelayMs(botDifficulty, game.currentTimerSeconds);
  room.botMoveTimeout = setTimeout(async () => {
    // Whole body in try/catch (not just the await) - timer context, so a throw
    // anywhere in here must never reach uncaughtException. A failed bot move is
    // just a miss: the running turn timer times the bot out normally.
    try {
      room.botMoveTimeout = null;
      // The world may have moved on while we waited (turn advanced, game ended,
      // room torn down) - re-check before touching anything.
      if (!room.game || room.game.status !== 'in_progress') return;
      if (getCurrentPlayerId(room.game) !== currentId) return;

      const word = wordBombBot.pickWord(room.game.currentCombo, room.game.usedWords);
      if (!word) return; // nothing available -> treat as a miss

      // The bot only picks from a curated real-word list, so pre-warm the
      // dictionary cache: submitWord's validity check then resolves instantly with
      // no API round-trip, and the word is guaranteed to be accepted.
      markAsValid(word);
      await handleWordSubmission(room, currentId, word);
    } catch (err) {
      logError('bot_move_failed', { roomCode: room.code, playerId: currentId }, err);
    }
  }, delayMs);
}

function startGame(room, opts = {}) {
  const result = startGameInner(room, opts);
  if (!result.error) { houseRooms.clearHouseTimer(room); clearAutoStart(room); room.autoPrevN = 0; }
  scheduleLobbyBots(room); // a live game clears the lobby-bot timer (the bots seated play the game)
  return result;
}

function startGameInner(room, opts = {}) {
  // Double-fire / mid-game restart guard: a second start_game while a game is
  // LIVE (any unfinished status - see isGameLive) must not silently discard
  // the running game and re-init it, wiping everyone's progress and firing a
  // duplicate game_started. The solo PLAY-AGAIN loop is unaffected: it only
  // refires start_game after the previous game reached status 'finished'
  // (the leftover-timer teardown below still covers its pending intermission).
  if (isGameLive(room)) {
    return { error: 'game_already_started' };
  }

  // Solo Category Blitz: one player racing the clock alone. Auto-detected when
  // a category-blitz room has exactly one player - no separate flag needed from
  // the frontend - and it bypasses the usual 2-player minimum.
  const isSoloCategoryBlitz =
    room.gameType === 'category-blitz' && room.players.length === 1;

  // Daily Challenge (opts.daily): the date-seeded solo Blitz. Solo-only by
  // design — the board is identical for everyone that day, so it's a personal
  // race, not a lobby mode (and a bot in the room disqualifies it: roster
  // size 2 means isSoloCategoryBlitz is false).
  const wantDaily = opts.daily === true;
  if (wantDaily && !isSoloCategoryBlitz) {
    return { error: 'daily_solo_only' };
  }
  const daily = wantDaily ? categoryBlitzLogic.dailyInfo() : null;

  if (!isSoloCategoryBlitz) {
    // T5 modes declare their own minimum; the rest start at the shared
    // 2-player minimum.
    const minPlayers = t5Modes[room.gameType]
      ? t5Modes[room.gameType].minPlayers
      : MIN_PLAYERS_TO_START;
    if (room.players.length < minPlayers) {
      return { error: 'not_enough_players' };
    }
  }

  // Tear down any timers left over from a previous game before starting a fresh
  // one. This matters for the solo "PLAY AGAIN" loop: a player can fire
  // start_game again while the just-finished game's between-rounds pause is
  // still pending, and a stale timeout firing onto the new game would corrupt
  // it. clearRoundTimer/clearTurnTimer also clear the pending countdown.
  clearTurnTimer(room);
  clearRoundTimer(room);

  const logic = logicForGameType(room.gameType);
  // CROSS-GAME MEMORY (nov4; rolling since dec6, roomMemory.js): what the room's recent games of THIS mode showed — the next one
  // skips it (Word Bomb combos, Category Blitz categories, MINER prompts). The game being replaced rolls in first.
  rememberGame(room);
  const recent = recentFor(room, room.gameType);
  const prevCombos = recent.length ? recent : null;
  const prevCategories = recent.length ? recent : null;
  const prevPrompts = recent.length ? recent : null;
  room.game = logic.createGame(
    room.players.map((p) => ({ id: p.id, name: p.name })),
    room.difficultyKey,
    isSoloCategoryBlitz,
    room.selectedPacks, // Category Blitz only: host-selected packs (undefined until set_packs); other modes ignore it
    daily, // Category Blitz only: Daily Challenge info ({ dayNumber, dateKey }) or null
    room.blitzRounds // Category Blitz only: host-selected round count (daily ignores it)
  );
  // Stamp the type onto the game so payload builders and submission routing
  // know which mode this in-progress game is, independent of the room.
  room.game.gameType = room.gameType;
  if (room.gameType === 'word-bomb' && prevCombos && typeof logic.applyRecentCombos === 'function') logic.applyRecentCombos(room.game, prevCombos);
  if (room.gameType === 'category-blitz' && prevCategories && typeof logic.applyRecentCategories === 'function') logic.applyRecentCategories(room.game, prevCategories);
  if ((room.gameType === 'miner' || room.gameType === 'oddball') && prevPrompts && room.game.used instanceof Set) for (const pr of prevPrompts) room.game.used.add(pr); // pickPrompt skips them (it resets the deck only once all 259 are used)
  touchRoom(room); // starting a game proves the room is alive
  logInfo('game_started', {
    roomCode: room.code,
    gameType: room.gameType,
    players: room.players.length,
  });
  broadcastToRoom(room, {
    type: 'game_started',
    payload: {
      difficultyKey: room.difficultyKey,
      gameType: room.gameType,
      ...(room.game.daily ? { daily: room.game.daily } : {}),
    },
  });

  if (room.gameType === 'category-blitz') {
    // Simultaneous, round-based: announce round 1 immediately (so the
    // countdown can play), but delay the round timer until it finishes.
    broadcastToRoom(room, {
      type: 'round_start',
      payload: {
        round: room.game.currentRound,
        totalRounds: room.game.rounds,
        category: room.game.currentCategory,
        ...categoryBlitzLogic.roundMeta(room.game.currentCategory),
        timerSeconds: room.game.roundTimeSeconds,
        rerollsRemaining: room.game.rerollsRemaining,
        ...(room.game.daily ? { daily: room.game.daily } : {}),
      },
    });
    // round 1 waits for every human's client_ready too (dec16, capped) - later rounds keep the fixed countdown
    scheduleFirstTurnAfterReady(room, startRoundTimer);
  } else if (t5Modes[room.gameType]) {
    // [T5] experimental modes own their opening broadcast + first timer.
    t5Modes[room.gameType].start(room, t5Helpers);
  } else {
    // Turn-based Word Bomb: send the first turn immediately, delay its timer.
    broadcastToRoom(room, buildTurnUpdatePayload(room));
    scheduleFirstTurnAfterReady(room, startTurnTimer);
  }

  return { room };
}

/** ODDBALL's two buttons that carry no text: SKIP (a blank goes in) and NEXT (done with the card). */
function handleOddball(room, connectionId, type) {
  if (!room.game || room.game.gameType !== 'oddball') return;
  if (type === 'odd_skip') t5Modes.oddball.handleSkip(room, connectionId, t5Helpers);
  else t5Modes.oddball.handleReady(room, connectionId, t5Helpers);
}

/** ODDBALL's lobby: "nobody here? GO PUBLIC". The host lists a private room (and lets the lobby bots in), once. */
function openOddballRoom(room) {
  if (room.gameType !== 'oddball') return { error: 'not_an_oddball_room' };
  if (isGameLive(room)) return { error: 'game_already_started' };
  room.isPublic = true;
  room.lobbyBots = true;
  scheduleLobbyBots(room);
  touchRoom(room);
  return { ok: true };
}

/**
 * Handles a word submission from a connection. Validates that it's
 * actually that player's turn before delegating to gameLogic - this
 * check has to live here because only the networking layer knows which
 * connection sent the message.
 */
async function handleWordSubmission(room, connectionId, word, context = {}) {
  const { game } = room;
  if (!game) {
    return { error: 'no_active_game' };
  }

  // Category Blitz is simultaneous - no turns - so it routes to its own
  // handler instead of the turn-validated Word Bomb path below. `context` carries
  // the optional submit-time round tag ({ expectedCategory, expectedRound }).
  if (game.gameType === 'category-blitz') {
    return handleCategoryAnswer(room, connectionId, word, context);
  }

  // [T5] experimental modes route to their own submit handlers.
  if (t5Modes[game.gameType]) {
    return t5Modes[game.gameType].handleSubmit(room, connectionId, word, t5Helpers);
  }

  if (game.status !== 'in_progress') {
    return { error: 'no_active_game' };
  }
  if (getCurrentPlayerId(game) !== connectionId) {
    return { error: 'not_your_turn' };
  }

  const logic = logicForGameType(game.gameType);
  // Pass the submit-time fragment tag through so a word typed for a now-past
  // fragment is rejected as `turn_over`, not judged against the new one.
  const result = await logic.submitWord(game, word, { expectedCombo: context.expectedCombo });

  if (result.accepted) {
    touchRoom(room); // an accepted word proves the room is alive
    clearTurnTimer(room);
    broadcastToRoom(room, { type: 'word_result', payload: result });

    if (game.status === 'finished') {
      broadcastToRoom(room, buildGameOverPayload(room));
    } else {
      broadcastToRoom(room, buildTurnUpdatePayload(room));
      startTurnTimer(room);
    }
  } else {
    // Rejected submissions don't consume the turn or reset the timer -
    // the player can just try again until time runs out. This matches
    // how Word Bomb / similar games typically behave and is much less
    // punishing than burning a life on a typo.
    const connection = room.players.find((p) => p.id === connectionId)?.connection;
    if (connection && connection.readyState === 1) {
      connection.send(JSON.stringify({ type: 'word_result', payload: result }));
    }
  }

  return { result };
}

/**
 * Handles a Category Blitz answer. Unlike Word Bomb there's no turn check -
 * any player can submit any time the round is active. The accept/reject
 * result goes ONLY to the submitter (opponents must not see your answers
 * mid-round), while a privacy-safe player_progress (just a count) is
 * broadcast to everyone so the UI can show how each player is doing.
 */
async function handleCategoryAnswer(room, connectionId, answer, context = {}) {
  const { game } = room;
  if (!game || game.gameType !== 'category-blitz') {
    return { error: 'no_active_game' };
  }
  // Answers are only accepted while a round is actively running (not during
  // the between-rounds intermission or after the game ends).
  if (game.status !== 'in_progress') {
    return { error: 'round_not_active' };
  }

  // The submitter's own connection - used both for the interim "checking..."
  // notice (when an answer goes to the AI judge) and the final result. Resolved
  // before the await so the onAiCheck callback can fire mid-validation.
  const connection = room.players.find((p) => p.id === connectionId)?.connection;

  const result = await categoryBlitzLogic.submitAnswer(game, connectionId, answer, {
    // Submit-time round tag (protocol): judge against the category/round the client
    // was showing, so drift/rotation can't misjudge a valid answer. Absent for
    // legacy clients (falls back to the live category).
    expectedCategory: context.expectedCategory,
    expectedRound: context.expectedRound,
    // Fires only on a list-miss with AI enabled, right before the Haiku call. Tells the
    // submitter to show a brief loading state; the authoritative answer_result below
    // always follows, and now carries a `code` (list_hit / judge_yes / judge_no /
    // judge_unavailable / rate_limited) saying whether anybody actually judged it.
    onAiCheck: () => {
      if (connection && connection.readyState === 1) {
        connection.send(JSON.stringify({ type: 'answer_checking', payload: { answer } }));
      }
    },
  });

  // Private result back to the submitter only.
  if (connection && connection.readyState === 1) {
    connection.send(JSON.stringify({ type: 'answer_result', payload: result }));
  }

  // Public progress (count only) when the answer actually landed - the count
  // is the only thing that changes, and it reveals nothing about the answer.
  if (result.accepted) {
    touchRoom(room); // an accepted answer proves the room is alive
    const player = game.players.find((p) => p.id === connectionId);
    broadcastToRoom(room, {
      type: 'player_progress',
      payload: { playerId: connectionId, answerCount: player ? player.answers.length : 0 },
    });
  }

  return { result };
}

/**
 * Rerolls the current Category Blitz round's category - implemented as a fully
 * server-authoritative ROUND RESTART, not an in-place swap, so clients can never
 * drift. The server owns everything: it validates, mutates state, then tells
 * every client (host included) to start the round over via the SAME round_start
 * path they already handle. Clients change nothing locally on the click.
 *
 * Validates: sender is host (or the lone solo player), the round is actively
 * ticking, we're still inside the opening window (REROLL_WINDOW_MS), and rerolls
 * remain. On success the round restarts on a fresh category with a full clock
 * and everyone's answers/this-round points cleared (handled in rerollCategory).
 *
 * The broadcast carries `reroll: true` (drives the non-host notice) and keeps
 * the SAME round number, so clients don't replay the 3-2-1 countdown; and unlike
 * a normal next round it starts the timer immediately (no countdown delay).
 */
function handleRerollCategory(room, connectionId) {
  const { game } = room;
  if (!game || game.gameType !== 'category-blitz') {
    return { error: 'no_active_game' };
  }
  if (game.status !== 'in_progress') {
    return { error: 'round_not_active' };
  }
  const isSolo = room.players.length === 1;
  if (!isSolo && room.hostId !== connectionId) {
    return { error: 'host_only_reroll' };
  }
  // The round must be actively ticking (not mid-countdown or between rounds)...
  if (!room.roundTimerInterval || room.roundStartedAt == null) {
    return { error: 'round_not_active' };
  }
  // ...and we must still be inside the opening window.
  if (Date.now() - room.roundStartedAt >= REROLL_WINDOW_MS) {
    return { error: 'reroll_window_closed' };
  }
  if (game.rerollsRemaining <= 0) {
    return { error: 'no_rerolls_left' };
  }

  const result = categoryBlitzLogic.rerollCategory(game);
  if (result.error) {
    return { error: result.error };
  }

  // Stop the current round timer, broadcast the authoritative restart to ALL
  // clients over the round_start path, then start the new full-length timer.
  clearRoundTimer(room);
  const byName = room.players.find((p) => p.id === connectionId)?.name || 'Host';
  broadcastToRoom(room, {
    type: 'round_start',
    payload: { ...result, reroll: true, by: byName, byId: connectionId },
  });
  startRoundTimer(room);

  return { result };
}

/**
 * Tears the current game down so the room returns to its pre-game lobby
 * state: kills every active timer, drops the game object, and broadcasts a
 * room_update so all clients fall back to the room view (where the host can
 * tweak difficulty/game type and start again). Backs the host-only rematch.
 *
 * The trailing game_reset is an explicit "this room_update is a rematch, leave
 * the game view" signal: clients ignore plain room_updates while in a game (so
 * a late room_update can't yank a player out of a just-started match), and rely
 * on game_reset to drive the game -> room transition.
 */
function resetGame(room) {
  clearTurnTimer(room);
  clearRoundTimer(room);
  clearCountdownTimeout(room);
  rememberGame(room); // the lobby rematch keeps the room's memory (roomMemory.js) — dropping the game used to lose it
  room.game = null;
  scheduleLobbyBots(room); // back in the lobby: lobby bots may come and go again
  // The bot (if the player added one) stays in the roster across a rematch, so
  // they can start again straight away or remove it from the lobby.
  touchRoom(room); // a rematch proves the room is alive
  houseRoster(room); // a house room back in its lobby: the rule runs again for whoever stayed
  broadcastToRoom(room, buildRoomUpdatePayload(room));
  broadcastToRoom(room, { type: 'game_reset', payload: {} });
}

// Single source of truth for tearing a room down: clears every timer it might
// own and removes it from the registry. Used by the empty-room path below AND
// the idle reaper, so timer-clearing is never duplicated. (clearTurnTimer /
// clearRoundTimer each also clear the countdown timeout, but calling all three
// is explicit and idempotent.)
function destroyRoom(room) {
  lobbyBots.clearLobbyBotTimer(room);
  houseRooms.clearHouseTimer(room);
  clearAutoStart(room);
  // the watchers learn the room is gone (players left / reaped) instead of staring at a frozen game
  if (room.spectators && room.spectators.length) {
    const msg = JSON.stringify({ type: 'room_closed', payload: { code: room.code, reason: 'ended' } });
    room.spectators.forEach((p) => { try { if (p.connection.readyState === 1) p.connection.send(msg); } catch { /* gone */ } });
    room.spectators = [];
  }
  clearTurnTimer(room);
  clearRoundTimer(room);
  clearCountdownTimeout(room);
  rooms.delete(room.code);
  logInfo('room_destroyed', { roomCode: room.code });
}

/**
 * Last-resort containment for an unexpected throw on a room's timer/async path
 * (anything NOT already covered by the WS message handler's try/catch). By the
 * time this runs the room's game state can't be trusted, so rather than letting
 * the error reach uncaughtException — which exits the process and kills EVERY
 * room on the instance — we log it with context, tell the players
 * (room_closed reason 'server_error'; the frontend routes home with a friendly
 * notice), and tear this one room down. Blast radius: one room, not the server.
 */
function failRoom(room, event, err) {
  logError(event, { roomCode: room && room.code }, err);
  if (!room) return;
  try {
    broadcastToRoom(room, {
      type: 'room_closed',
      payload: { code: room.code, reason: 'server_error' },
    });
  } catch {
    /* broadcast is per-socket safe already; belt and braces */
  }
  try {
    destroyRoom(room);
  } catch (teardownErr) {
    // Even if timer cleanup threw, the registry entry MUST go, or the broken
    // room would sit there failing forever.
    logError('room_teardown_failed', { roomCode: room.code }, teardownErr);
    rooms.delete(room.code);
  }
}

/**
 * Runs a timer-driven step for a room; an unexpected throw fails that room
 * cleanly (see failRoom) instead of crashing the process. Every setInterval /
 * setTimeout body that mutates game state goes through this.
 */
function guardRoom(room, event, fn) {
  try {
    fn();
  } catch (err) {
    failRoom(room, event, err);
  }
}

function removePlayer(room, connectionId) {
  room.players = room.players.filter((p) => p.id !== connectionId);

  if (room.players.length === 0) {
    destroyRoom(room);
    return;
  }

  // If only bot(s) remain, the lone human left their solo game - don't leave a
  // bot playing by itself. Tear the whole room (and its timers) down.
  if (room.players.every((p) => p.isBot)) {
    // A HOUSE room outlives its last human, the way a person's room does when a guest leaves: its host is still sitting
    // there. Mid-game it goes back to its lobby (no bot-only game); waiting, it simply waits (houseRooms.js).
    if (room.house) {
      if (isGameLive(room)) resetGame(room);
      else { houseRoster(room); broadcastToRoom(room, buildRoomUpdatePayload(room)); }
      return;
    }
    destroyRoom(room);
    return;
  }

  touchRoom(room); // a leave (with players remaining) proves the room is alive

  // Reassign host if the host left. Never hand the role to a bot (a bot host
  // can't start/reroll/rematch, bricking the room - reachable because a room
  // holding a solo player's bot is still joinable by a second human). A
  // non-bot always exists here: the every-bot case destroyed the room above.
  if (room.hostId === connectionId) {
    room.hostId = (room.players.find((p) => !p.isBot) || room.players[0]).id;
  }
  scheduleLobbyBots(room);
  houseRoster(room); // a human leaving a house lobby: a pending start is re-checked (never without a human)
  syncAutoStart(room); // under 2 players: the auto-start clock cancels

  const game = room.game;
  // STEP 54: a spectator waiting to be dealt in leaves with nothing else to unwind.
  if (game && Array.isArray(game.pendingPlayers)) {
    game.pendingPlayers = game.pendingPlayers.filter((p) => p.id !== connectionId);
  }
  if (game && game.gameType === 'category-blitz') {
    // Simultaneous mode has no turns to advance - the round timer keeps
    // running for everyone else. Just drop the leaver from the live roster
    // so progress broadcasts and the final scoreboard reflect who's still in.
    if (Array.isArray(game.players)) {
      game.players = game.players.filter((p) => p.id !== connectionId);
    }
  } else if (game && t5Modes[game.gameType]) {
    // [T5] experimental modes own their mid-game leave semantics (e.g. Fuse
    // eliminates the leaver and re-lights the fuse if they held the bomb).
    t5Modes[game.gameType].handleLeave(room, connectionId, t5Helpers);
  } else if (game && game.status === 'in_progress') {
    // Word Bomb: treat the disconnect like the player timing out until
    // eliminated, so the game doesn't hang waiting on someone who left.
    const player = game.players.find((p) => p.id === connectionId);
    if (player) {
      player.eliminated = true;
      player.lives = 0;
    }
    if (getCurrentPlayerId(game) === connectionId) {
      clearTurnTimer(room);
      advanceTurn(game);
      if (game.status === 'finished') {
        broadcastToRoom(room, buildGameOverPayload(room));
      } else {
        broadcastToRoom(room, buildTurnUpdatePayload(room));
        startTurnTimer(room);
      }
    } else if (getActivePlayers(game).length <= 1) {
      // The leaver wasn't the current player, but their elimination left at
      // most one player standing. Finish now - otherwise the game sat
      // in_progress with a lone survivor forced to play out one more turn
      // against nobody before the win fired.
      clearTurnTimer(room);
      advanceTurn(game); // <=1 active -> flips to finished + resolves winnerId
      broadcastToRoom(room, buildGameOverPayload(room));
    }
  }

  broadcastToRoom(room, buildRoomUpdatePayload(room));
}

/**
 * Idle-room reaper sweep. Deletes every room that has been idle longer than
 * ROOM_IDLE_TTL_MS AND is NOT mid-game (game === null, or a finished game) - a
 * live game (any unfinished status) is never reaped no matter how long it drags. Each reaped
 * room's still-connected players get a graceful `room_closed` before teardown so
 * a lingering client isn't left hanging. Collects candidates first, then deletes,
 * so we never mutate the Map mid-iteration. Returns the reaped room codes.
 */
function reapIdleRooms(now = Date.now()) {
  const stale = [];
  for (const room of rooms.values()) {
    // Any LIVE game protects the room (see isGameLive) - an in_progress-only
    // check would let a live game in a non-in_progress phase (e.g. a Blitz
    // intermission) be reaped mid-play.
    if (isGameLive(room)) continue;
    const idleFor = now - (room.lastActivity || room.createdAt || now);
    if (idleFor >= ROOM_IDLE_TTL_MS) stale.push(room);
  }
  stale.forEach((room) => {
    broadcastToRoom(room, {
      type: 'room_closed',
      payload: { code: room.code, reason: 'idle' },
    });
    destroyRoom(room); // same teardown as the empty-room path
    logInfo('room_reaped', { roomCode: room.code, players: room.players.length });
  });
  return stale.map((r) => r.code);
}

// The single server-level reaper interval (not per-room). unref'd so it never
// keeps the process alive on its own. Idempotent start/stop.
let reaperInterval = null;
function startRoomReaper() {
  if (reaperInterval) return reaperInterval;
  reaperInterval = setInterval(() => {
    try {
      reapIdleRooms();
    } catch (err) {
      logError('reaper_sweep_failed', {}, err);
    }
  }, REAPER_SWEEP_MS);
  if (typeof reaperInterval.unref === 'function') reaperInterval.unref();
  return reaperInterval;
}
function stopRoomReaper() {
  if (reaperInterval) {
    clearInterval(reaperInterval);
    reaperInterval = null;
  }
}

/**
 * Display-safe operational stats for the /admin/status endpoint: counts only —
 * no room codes, player names, or connection objects. Cheap enough to compute
 * on every request (one pass over the registry).
 */
function getRoomStats() {
  const stats = {
    rooms: rooms.size,
    publicRooms: 0,
    gamesInProgress: 0,
    players: 0,
    bots: 0,
    spectators: 0,
    roomsByGameType: {},
  };
  for (const room of rooms.values()) {
    if (room.isPublic) stats.publicRooms += 1;
    if (room.game && room.game.status !== 'finished') stats.gamesInProgress += 1;
    stats.spectators += (room.spectators || []).length;
    for (const p of room.players) {
      if (p.isBot) stats.bots += 1;
      else stats.players += 1;
    }
    stats.roomsByGameType[room.gameType] = (stats.roomsByGameType[room.gameType] || 0) + 1;
  }
  return stats;
}

// Test-only: a snapshot of registry size and live timer handles, for the
// t3-harness leak checks (served by t3-harness/server-wrapper.js on a side
// port). Counts every non-null timer slot across all rooms so an uncleaned
// interval/timeout after room teardown shows up as a nonzero delta.
function _getStatsForTesting() {
  let timers = 0;
  let playersTotal = 0;
  for (const room of rooms.values()) {
    if (room.turnTimerInterval) timers += 1;
    if (room.roundTimerInterval) timers += 1;
    if (room.roundPauseTimeout) timers += 1;
    if (room.countdownTimeout) timers += 1;
    if (room.botMoveTimeout) timers += 1;
    if (Array.isArray(room.botFumbleTimeouts)) timers += room.botFumbleTimeouts.length;
    if (Array.isArray(room.blitzBotTimeouts)) timers += room.blitzBotTimeouts.length;
    playersTotal += room.players.length;
  }
  return { rooms: rooms.size, roomTimers: timers, playersTotal };
}

// Test-only: wipe the room registry between tests so listPublicRooms/quickPlay
// see a clean slate. Tears down any timers first so nothing leaks across tests.
function _resetRoomsForTesting() {
  for (const room of rooms.values()) {
    lobbyBots.clearLobbyBotTimer(room);
    houseRooms.clearHouseTimer(room);
    clearAutoStart(room);
    clearTurnTimer(room);
    clearRoundTimer(room);
    clearCountdownTimeout(room);
  }
  rooms.clear();
  recentBotNames.clear();
}

let houseInterval = null;
/** Keep the house rooms going (server.js, on listen). Off with HOUSE_ROOMS=0. */
function startHouseRooms() {
  if (!houseInterval) houseInterval = houseRooms.startHouseRooms(houseDeps);
  return houseInterval;
}
function stopHouseRooms() {
  if (houseInterval) clearInterval(houseInterval);
  houseInterval = null;
}

module.exports = {
  markClientReady,
  READY_CAP_MS,
  createRoom,
  createHouseRoom,
  startHouseRooms,
  stopHouseRooms,
  tickHouseRooms: () => houseRooms.tick(houseDeps),
  _houseStateForTesting: () => houseDeps.state,
  _houseDepsForTesting: () => houseDeps,
  canWatchType,
  joinRoom,
  getRoom,
  listPublicRooms,
  spectateRoom,
  unspectate,
  buildSpectateSnapshot,
  MAX_SPECTATORS,
  quickPlay,
  startGame,
  onLobbyGameTypeChange: (room) => { lobbyBots.onGameTypeChange(room); scheduleLobbyBots(room); },
  resetGame,
  addBot,
  removeBot,
  handleWordSubmission,
  handleOddball,
  openOddballRoom,
  handleCategoryAnswer,
  handleRerollCategory,
  removePlayer,
  broadcastToRoom,
  buildRoomUpdatePayload,
  buildTurnUpdatePayload,
  buildGameOverPayload,
  clearTurnTimer,
  startTurnTimer,
  LEARN_PAUSE_MS,
  startRoundTimer,
  clearRoundTimer,
  // Room lifecycle safety (foundation for public rooms):
  touchRoom,
  failRoom,
  guardRoom,
  getRoomStats,
  reapIdleRooms,
  startRoomReaper,
  stopRoomReaper,
  MAX_PLAYERS_PER_ROOM,
  _resetRoomsForTesting,
  _getStatsForTesting,
};
