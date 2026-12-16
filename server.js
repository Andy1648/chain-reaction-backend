// server.js
// Entry point. An Express app handles a basic health-check route, and a
// WebSocket server (mounted on the same HTTP server) handles all real
// game traffic. Every connected socket gets a random id that doubles as
// its "player id" throughout a room's lifetime.

// Monitoring/analytics FIRST: initSentry() must run before the rest of the app is
// required so Sentry's auto-instrumentation + global uncaught-exception /
// unhandled-rejection handlers are installed. Both are graceful no-ops without
// their env keys and can never block startup or gameplay.
const { Sentry, initSentry, initAnalytics, captureError } = require('./monitoring');
initSentry();
initAnalytics();

// Explicit global error handlers (Sentry's auto ones are disabled in monitoring.js
// so these are the sole handlers). Each wraps the capture so a reporting failure
// can't itself throw, then preserves the prior behavior:
//  - uncaughtException: the process is in an undefined state -> report, log, and
//    exit so the platform restarts a clean instance (same as Node's default and
//    Sentry's default integration). Per-message WS throws never reach here; they're
//    caught in the message handler below, so this only fires for truly fatal errors.
//  - unhandledRejection: report + log, but DO NOT exit — a stray rejection must not
//    drop every live game connection.
process.on('uncaughtException', (err) => {
  try { captureError(err, { kind: 'uncaughtException' }); } catch { /* never throw from a handler */ }
  console.error('Uncaught exception:', err);
  try {
    Sentry.flush(2000).catch(() => {}).finally(() => process.exit(1));
  } catch {
    process.exit(1);
  }
});
process.on('unhandledRejection', (reason) => {
  try {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    captureError(err, { kind: 'unhandledRejection' });
  } catch { /* never throw from a handler */ }
  console.error('Unhandled rejection:', reason);
});

const express = require('express');
const cors = require('cors');
const http = require('http');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

const { markAsValid } = require('./dictionary');
// Structured logging (JSON lines with level/event/roomCode/playerId). logError
// also reports to Sentry, so the handler catch below needs only one call.
const { logInfo, logWarn, logError } = require('./logger');
const {
  createRoom,
  joinRoom,
  getRoom,
  listPublicRooms,
  quickPlay,
  startGame,
  markClientReady,
  resetGame,
  addBot,
  removeBot,
  onLobbyGameTypeChange,
  spectateRoom,
  unspectate,
  buildSpectateSnapshot,
  handleWordSubmission,
  handleOddball,
  openOddballRoom,
  handleRerollCategory,
  removePlayer,
  failRoom,
  getRoomStats,
  broadcastToRoom,
  buildRoomUpdatePayload,
  buildTurnUpdatePayload,
  buildGameOverPayload,
  clearTurnTimer,
  startTurnTimer,
  startRoomReaper,
  startHouseRooms,
} = require('./roomManager');
// FRENCH RUSH CLASS ROOM: its own store and lifecycle (classRoom.js). Every `class_*` message is
// routed there and every socket close is reported to it; nothing else here touches it.
const { createClassHub } = require('./classRoom');

// set_hero: a hero id is a short lowercase slug with an optional -elite / -gold variant (riot, mecha, riot-elite …).
const HERO_ID = /^[a-z]{2,12}(-(elite|gold))?$/;
const HERO_MIN_GAP_MS = 400;
// Category Blitz pack ids — the valid set the host's set_packs selection is checked
// against. Derived from CATEGORY_PACKS so it can't drift from the real assignments.
const { PACK_IDS, ROUND_OPTIONS: BLITZ_ROUND_OPTIONS } = require('./categoryBlitzLogic');
const VALID_PACK_IDS = new Set(PACK_IDS);

// Input hardening + abuse throttles (see security.js). sanitizeName strips
// control/formatting/angle-bracket chars from usernames; slidingWindowAllow
// backs the per-socket message + join caps; MAX_WS_PAYLOAD_BYTES caps frame size.
const {
  sanitizeName,
  slidingWindowAllow,
  MESSAGE_WINDOW_MS,
  MESSAGE_LIMIT,
  JOIN_WINDOW_MS,
  JOIN_LIMIT,
  MAX_WS_PAYLOAD_BYTES,
} = require('./security');

// [T5] Experimental mode registry: extra gameTypes accepted by set_game_type
// and extra error strings consulted by humanizeError. See t5Modes.js.
const { MODES: T5_MODES, ERROR_MESSAGES: T5_ERROR_MESSAGES } = require('./t5Modes');
// WORD RACE quick-match queue (additive: its own messages, see wordRaceMatch.js).
const wordRaceMatch = require('./wordRaceMatch');
// MINER quick-match queue (additive: its own messages, see minerMatch.js).
const minerMatch = require('./minerMatch');

// Pre-warm the dictionary cache with our starter words so the very first
// move of any game doesn't depend on the Dictionary API being reachable.
['garden', 'planet', 'window', 'castle', 'rocket', 'forest', 'bridge', 'pencil', 'guitar', 'mirror', 'jacket', 'turtle']
  .forEach(markAsValid);

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/version', (req, res) => {
  res.json({ commit: process.env.RENDER_GIT_COMMIT || 'unknown' });
});

// Bare liveness ping for the keep-warm cron (see .github/workflows/keepalive.yml).
// Deliberately does zero work: no DB, no Sentry/PostHog, no WS. Just enough to
// wake the Render free-tier instance from sleep.
app.get('/healthz', (req, res) => {
  res.type('text/plain').send('ok');
});

// Protected operational status endpoint (see ADMIN.md). Enabled ONLY when
// ADMIN_TOKEN is set; without it the route 404s like any unknown path, so
// nothing is advertised. Auth: `Authorization: Bearer <token>` header, or
// `?token=<token>` for a quick browser check. Comparison is timing-safe.
app.get('/admin/status', (req, res) => {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return res.status(404).end();
  const supplied =
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.token || '';
  const a = Buffer.from(String(supplied));
  const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const mem = process.memoryUsage();
  res.json({
    status: 'ok',
    commit: process.env.RENDER_GIT_COMMIT || 'unknown',
    uptimeSeconds: Math.round(process.uptime()),
    // Live sockets (includes lobby browsers not yet in any room); the
    // room-scoped counts below come from the registry itself.
    connections: wss.clients.size,
    ...getRoomStats(),
    memory: {
      rssMb: Math.round(mem.rss / 1048576),
      heapUsedMb: Math.round(mem.heapUsed / 1048576),
    },
  });
});

// Explicit Express error middleware (after all routes): report the error to
// Sentry, wrapped so a capture failure can't throw, then pass it through to
// Express's default handler so the HTTP response behavior is unchanged.
app.use((err, req, res, next) => {
  try { captureError(err, { kind: 'express' }); } catch { /* never throw */ }
  next(err);
});

const server = http.createServer(app);
// maxPayload caps a single inbound frame (vector R3). The ws default is ~100 MiB;
// game messages are a few hundred bytes, so 64 KiB is generous. An over-cap frame
// makes ws close the socket with 1009 (message too big) before our handler runs.
const wss = new WebSocketServer({ server, maxPayload: MAX_WS_PAYLOAD_BYTES });

// Tracks which room each live connection currently belongs to, so we can
// clean up properly on disconnect without the client having to tell us.
const connectionToRoomCode = new Map();
// SPECTATE (nov4): the room a socket is WATCHING. Kept apart from connectionToRoomCode on purpose - getRoomForConnection
// never finds a watcher's room, so no game action (submit, typing, start, reroll ...) can come from one.
const spectatorToRoomCode = new Map();
function leaveSpectating(ws) {
  const code = spectatorToRoomCode.get(ws.id);
  if (!code) return;
  spectatorToRoomCode.delete(ws.id);
  const room = getRoom(code);
  unspectate(room, ws.id);
  // the players' N WATCHING (room_update.watchers) drops by one
  if (room) broadcastToRoom(room, buildRoomUpdatePayload(room));
}

// Per-connection create_room throttle: at most CREATE_LIMIT room creations per
// CREATE_WINDOW_MS from a single socket, so one client can't spam the registry.
// (The global MAX_ACTIVE_ROOMS cap in roomManager is the backstop for a client
// that opens many sockets.) Timestamps live on the ws object, so they're freed
// with the connection.
const CREATE_WINDOW_MS = 60 * 1000;
const CREATE_LIMIT = 5;
function allowCreateRoom(ws) {
  const now = Date.now();
  ws._createTimes = (ws._createTimes || []).filter((t) => now - t < CREATE_WINDOW_MS);
  if (ws._createTimes.length >= CREATE_LIMIT) return false;
  ws._createTimes.push(now);
  return true;
}

// Global per-socket inbound message throttle (vectors R1/R2/R6). Every message,
// whatever its type, counts against one generous sliding window so a single
// socket can't flood the handler or amplify via typing_update / spectator_reaction
// / Category Blitz answer spam. Tuned in security.js well above any human's peak
// typing rate. Timestamps live on the ws object, freed with the connection.
function allowMessage(ws) {
  ws._msgTimes = ws._msgTimes || [];
  return slidingWindowAllow(ws._msgTimes, Date.now(), MESSAGE_WINDOW_MS, MESSAGE_LIMIT);
}

const ODD_CHAT_LINES = 4; // the client's presets (oddball/versusState.js CHAT)

// Per-socket join_room throttle (vector R5): blunts room-code brute-forcing and
// join spam without touching the far-higher global message cap.
function allowJoin(ws) {
  ws._joinTimes = ws._joinTimes || [];
  return slidingWindowAllow(ws._joinTimes, Date.now(), JOIN_WINDOW_MS, JOIN_LIMIT);
}

// Detaches the connection from its current room (if any). Called before a
// socket lands in a different room via create_room / join_room / quick_play:
// without it, room-hopping left a "ghost" roster entry behind — the old room
// kept the live connection forever (no code path ever removed it, since
// disconnect cleanup only consults connectionToRoomCode, which the hop
// overwrote). The ghost held a player slot, kept receiving that room's
// broadcasts, and pinned the room in memory. Same teardown as leave_room.
function leaveCurrentRoom(ws) {
  const code = connectionToRoomCode.get(ws.id);
  if (!code) return;
  const room = getRoom(code);
  // Same containment as the 'close' handler: drop the mapping FIRST so it can
  // never dangle if removePlayer throws, and wrap removePlayer so a throw on
  // the OLD room (Word Bomb turn advance, a T5 plugin's handleLeave) can't
  // abort the in-flight create/join that already put this socket into a NEW
  // room — which would strand a ghost entry there,
  // the exact bug this function exists to prevent. failRoom tears the old room
  // down cleanly instead of leaving a half-mutated/frozen game behind.
  connectionToRoomCode.delete(ws.id);
  if (!room) return;
  try {
    removePlayer(room, ws.id);
  } catch (err) {
    failRoom(room, 'room_hop_leave_error', err);
  }
}

function send(ws, type, payload) {
  // try/catch: readyState can flip between the check and the send (teardown
  // race), and this helper also runs outside the message handler's try/catch
  // (e.g. the 'connected' hello) where a throw would otherwise be fatal.
  try {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type, payload }));
    }
  } catch (err) {
    logWarn('ws_send_failed', { playerId: ws.id, msgType: type }, err);
  }
}

const classHub = createClassHub({ send: (ws, type, payload) => send(ws, type, payload), log: logInfo });

function sendError(ws, message, context) {
  send(ws, 'error', { message, context });
}

// A server-level error (rare - e.g. the underlying HTTP server erroring) must
// be visible but must not bring the process down via an unhandled 'error' event.
wss.on('error', (err) => {
  logError('wss_error', {}, err);
});

wss.on('connection', (ws) => {
  ws.id = crypto.randomUUID();

  // Without an 'error' listener, a socket-level error (ECONNRESET from a phone
  // dropping off Wi-Fi mid-frame, an invalid close frame, an over-cap payload)
  // is an unhandled 'error' event -> uncaughtException -> the WHOLE process
  // dies. ws tears the broken socket down itself and 'close' still fires (so
  // the room is cleaned up below); we only need to record it.
  ws.on('error', (err) => {
    logWarn('ws_socket_error', { roomCode: connectionToRoomCode.get(ws.id), playerId: ws.id }, err);
  });

  // The client has no other way to learn its own connection id - room
  // broadcasts include every player's id but never single out "which one
  // is me". Sending this immediately means the frontend can determine
  // host status, whose turn it is, etc. by simple comparison.
  send(ws, 'connected', { id: ws.id });

  ws.on('message', async (raw) => {
    // Global per-socket flood guard FIRST — on the raw frame, before we even
    // parse. Counting after JSON.parse would let a stream of malformed frames
    // (e.g. "{") slip the cap entirely: each would draw an uncounted error reply
    // (a reflected-amplification channel) and an uncapped parse attempt. Over the
    // cap we drop the frame and notify ONCE per burst (tracked by
    // _throttleNotified) so our own error replies can't become an amplifier; the
    // flag resets as soon as the socket is back under the cap.
    if (!allowMessage(ws)) {
      if (!ws._throttleNotified) {
        ws._throttleNotified = true;
        sendError(ws, humanizeError('rate_limited'));
      }
      return;
    }
    ws._throttleNotified = false;

    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      sendError(ws, 'Malformed message - expected JSON.');
      return;
    }

    const { type, payload } = message;

    try {
      if (typeof type === 'string' && type.startsWith('class_')) {
        classHub.handle(ws, type, payload, {
          allowCreate: () => allowCreateRoom(ws),
          allowJoin: () => allowJoin(ws),
        });
        return;
      }
      switch (type) {
        case 'create_room': {
          // Throttle create-spam from a single connection first.
          if (!allowCreateRoom(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'create_room');
            return;
          }
          leaveSpectating(ws);
          const name = sanitizeName(payload?.name);
          // isPublic defaults to false: a plain create_room stays code-only/
          // private exactly as before. Only an explicit true opts into the
          // public list / quick-play.
          const result = createRoom(ws, name, payload?.isPublic === true, { lobbyBots: payload?.lobbyBots === true });
          if (result.error) {
            // Global cap hit (server_busy) - graceful, no crash/silent drop.
            sendError(ws, humanizeError(result.error), 'create_room');
            return;
          }
          const room = result.room;
          // Only after the create succeeded: a failed create (server_busy)
          // shouldn't kick the player out of the room they're already in.
          leaveCurrentRoom(ws);
          connectionToRoomCode.set(ws.id, room.code);
          send(ws, 'room_created', { code: room.code });
          send(ws, ...Object.values(buildRoomUpdatePayload(room)));
          break;
        }

        // Lobby browser: return the list of joinable public rooms. Read-only -
        // no room membership required, so it doesn't go through
        // getRoomForConnection. Replies straight to the asking socket.
        case 'list_public_rooms': {
          send(ws, 'public_rooms', { rooms: listPublicRooms({ withLive: payload?.withLive === true, watchAll: payload?.watchAll === true }) });
          break;
        }

        // Quick Play: join the fullest joinable public room, or spin up a new
        // public one if none exist. Reuses joinRoom's guards (race-safe retry
        // inside quickPlay) and the same create throttle as create_room.
        case 'quick_play': {
          leaveSpectating(ws);
          // quick_play joins a public room too, so it shares the join throttle
          // (it can't target a code, so this isn't a brute-force path — the cap
          // just bounds join/leave churn symmetrically with join_room).
          if (!allowJoin(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'quick_play');
            return;
          }
          const name = sanitizeName(payload?.name);
          // Leave BEFORE the search (not after, like create/join): quick_play's
          // candidate scan could otherwise pick the very room the player is
          // already in and push a duplicate roster entry. Quick-playing is an
          // explicit "abandon where I am, find me a game", so leaving first
          // matches intent even if the search then fails.
          leaveCurrentRoom(ws);
          const result = quickPlay(ws, name, () => allowCreateRoom(ws), { lobbyBots: payload?.lobbyBots === true });
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'quick_play');
            return;
          }
          const room = result.room;
          connectionToRoomCode.set(ws.id, room.code);
          // Mirror create_room / join_room so the (future) client handles both
          // uniformly: a fresh room reports room_created, an existing one
          // room_joined; then everyone in the room gets the updated roster.
          if (result.created) {
            send(ws, 'room_created', { code: room.code });
          } else {
            send(ws, 'room_joined', { code: room.code });
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        case 'join_room': {
          // Throttle join attempts first, so code-guessing / join-spam is capped
          // even below the global message limit.
          if (!allowJoin(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'join_room');
            return;
          }
          const code = (payload?.code || '').toUpperCase().trim();
          const name = sanitizeName(payload?.name);
          leaveSpectating(ws); // a watcher taking a seat (the room is back in its lobby) stops watching first

          // Re-joining the room you're already in is a no-op ack, NOT a
          // leave+rejoin: joinRoom would push a duplicate roster entry, and
          // leaving first would destroy a room you're alone in / churn the
          // host role. Just re-send the confirmation and current roster.
          //
          // Require actual roster membership, not just the mapping: the mapping
          // can outlive membership (a room reaped/failed can't clean the
          // server-scoped connectionToRoomCode, and a reaped code can later be
          // reissued to a different room). Trusting the mapping alone would ack
          // membership in a room the player isn't in — a silent zombie with no
          // error to recover from. If they're not really in it, fall through to
          // joinRoom, which re-adds them or returns a clean error.
          const currentRoom = connectionToRoomCode.get(ws.id) === code ? getRoom(code) : null;
          if (currentRoom && currentRoom.players.some((p) => p.id === ws.id)) {
            send(ws, 'room_joined', { code });
            send(ws, ...Object.values(buildRoomUpdatePayload(currentRoom)));
            return;
          }

          const result = joinRoom(code, ws, name, { allowSpectate: true }); // STEP 54: code-join may spectate

          if (result.error) {
            sendError(ws, humanizeError(result.error), 'join_room');
            return;
          }

          // Only after the join succeeded (see create_room).
          leaveCurrentRoom(ws);
          connectionToRoomCode.set(ws.id, code);
          send(ws, 'room_joined', { code });
          broadcastToRoom(result.room, buildRoomUpdatePayload(result.room));
          // MINER: a code-joiner into a waiting quick-match mine updates its queue (and fills it).
          if (!result.spectator) minerMatch.afterJoin(result.room);
          // STEP 54: joined a Word Bomb round in progress → put the joiner straight into the game
          // view as a spectator (dealt in next turn): the same game_started + turn_update frames
          // everyone else got, sent to this socket only.
          if (result.spectator) {
            send(ws, 'game_started', { difficultyKey: result.room.difficultyKey, gameType: result.room.gameType, spectator: true });
            send(ws, ...Object.values(buildTurnUpdatePayload(result.room)));
          }
          break;
        }

        case 'set_difficulty': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can change difficulty.', 'set_difficulty');
            return;
          }
          const key = payload?.difficultyKey;
          if (!['chill', 'easy', 'medium', 'hard'].includes(key)) {
            sendError(ws, 'Invalid difficulty.', 'set_difficulty');
            return;
          }
          room.difficultyKey = key;
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // Category Blitz: the host picks which category packs are in play. Mirrors
        // set_difficulty — host-only, validated against VALID_PACK_IDS, then broadcast.
        // The next createGame reads room.selectedPacks to filter category picks.
        case 'set_packs': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can change packs.', 'set_packs');
            return;
          }
          const packs = payload?.packs;
          if (!Array.isArray(packs) || packs.length === 0 || !packs.every((p) => VALID_PACK_IDS.has(p))) {
            sendError(ws, 'Invalid packs.', 'set_packs');
            return;
          }
          room.selectedPacks = packs;
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // Category Blitz: the host picks the game length (3 / 5 / 10 rounds).
        // Host-only, validated against ROUND_OPTIONS, then broadcast. Every round
        // is a new category (categoryBlitzLogic never repeats within a game).
        case 'set_rounds': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can change rounds.', 'set_rounds');
            return;
          }
          const rounds = payload?.rounds;
          if (!BLITZ_ROUND_OPTIONS.includes(rounds)) {
            sendError(ws, 'Invalid rounds.', 'set_rounds');
            return;
          }
          room.blitzRounds = rounds;
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // HEROES IN EVERY SEAT (oct21): a player tells the room which hero they have equipped. Purely cosmetic: stored on
        // the room roster entry and relayed in room_update so every client draws it. Shape-checked only (the client owns
        // the roster and falls back to its seat-colour hero for an id it doesn't know). Throttled per player so a spammed
        // change can't flood the room with broadcasts.
        case 'set_hero': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          const hero = payload?.hero;
          if (typeof hero !== 'string' || !HERO_ID.test(hero)) {
            sendError(ws, 'Invalid hero.', 'set_hero');
            return;
          }
          const me = room.players.find((p) => p.id === ws.id);
          if (!me || me.hero === hero) return;
          const now = Date.now();
          if (me.heroAt && now - me.heroAt < HERO_MIN_GAP_MS) return;
          me.hero = hero;
          me.heroAt = now;
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        case 'set_game_type': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can change the game type.', 'set_game_type');
            return;
          }
          const gameType = payload?.gameType;
          if (
            !['word-bomb', 'category-blitz'].includes(gameType) &&
            !T5_MODES[gameType] // [T5] experimental modes are also selectable
          ) {
            sendError(ws, 'Invalid game type.', 'set_game_type');
            return;
          }
          room.gameType = gameType;
          // Difficulty is a Word Bomb concept (its HARD/CRAZY/HELL timer tiers). If
          // the host set HARD then switched to another mode, drop the stale value
          // back to medium so it can't drag in — Blitz then gets its 2 rerolls.
          // Word Bomb keeps its choice.
          if (gameType !== 'word-bomb') room.difficultyKey = 'medium';
          // Bots are mode-specific (their own name pool and behavior per mode);
          // if the host switches modes with a bot still in the lobby, drop it so
          // a stale-flavor bot never carries into a mode it wasn't built for.
          // Re-adding the right kind is one click.
          const soloBot = room.players.find((p) => p.isBot && !p.lobbyBot);
          if (soloBot && soloBot.botGameType !== gameType) removeBot(room);
          // LOBBY BOTS keep their persona and take the new mode's brain (or leave a mode with no bot brain)
          onLobbyGameTypeChange(room);
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // Solo Word Bomb / Category Blitz: the lone player explicitly adds a bot
        // opponent at a chosen difficulty (independent of the room's difficulty).
        // Host-only; addBot enforces the supported-mode / single-human /
        // no-existing-bot guards.
        case 'add_bot': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can add a bot.', 'add_bot');
            return;
          }
          const difficulty = ['easy', 'medium', 'hard'].includes(payload?.difficulty)
            ? payload.difficulty
            : 'medium';
          const result = addBot(room, difficulty);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'add_bot');
            return;
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // Remove the bot from the lobby before starting (host-only).
        case 'remove_bot': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can remove the bot.', 'remove_bot');
            return;
          }
          const result = removeBot(room);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'remove_bot');
            return;
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        case 'start_game': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can start the game.', 'start_game');
            return;
          }
          // daily:true opts a solo Category Blitz start into the Daily
          // Challenge (date-seeded categories, no rerolls). Anything else
          // about the message is unchanged; startGame validates solo-only.
          const result = startGame(room, { daily: payload?.daily === true });
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'start_game');
          }
          break;
        }

        case 'rematch': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          // Rematch is host-controlled DURING a live game (anti-grief: no yanking the
          // board out from under players mid-match). But once the game is OVER, ANY seat
          // still in the room may restart it — otherwise a non-host is stranded at
          // game-over with no way to play again (mp-audit MEDIUM #3), which bites hardest
          // when the host bailed after the result. resetGame doesn't depend on hostId, so
          // a post-game reset by any remaining player is safe.
          const gameOver = !room.game || room.game.status === 'finished';
          if (room.hostId !== ws.id && !gameOver) {
            sendError(ws, 'Only the host can start a rematch mid-game.', 'rematch');
            return;
          }
          resetGame(room);
          break;
        }

        case 'skip_turn': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          // Turn-based games only: getCurrentPlayerId below reads
          // game.turnOrder, which the round-based modes (Blitz / plugin modes)
          // don't have - without the Array check, skip_turn on
          // one of those games threw a TypeError (caught, but surfaced to the
          // player as a generic server error, plus Sentry noise).
          if (!room.game || !Array.isArray(room.game.turnOrder) || room.game.status !== 'in_progress') {
            sendError(ws, 'No active game.', 'skip_turn');
            return;
          }
          const { getCurrentPlayerId, handleTimeout } = require('./gameLogic');
          if (getCurrentPlayerId(room.game) !== ws.id) {
            sendError(ws, "It's not your turn.", 'skip_turn');
            return;
          }
          clearTurnTimer(room);
          // reason: 'skip' so it's tallied as a skip (not a timeout) in the
          // summary; playerId/playerName let the client name the skipper in the
          // live feed even when the skip didn't eliminate them.
          const { eliminatedPlayerId, playerId, playerName } = handleTimeout(room.game, 'skip');
          broadcastToRoom(room, {
            type: 'turn_skipped',
            payload: { eliminatedPlayerId, playerId, playerName },
          });
          // Always send the post-skip state (incl. the eliminated player's final
          // lives=0 / eliminated flag) BEFORE any game_over, so the client's heart
          // display and its timeout/skip tally reflect the eliminating loss rather
          // than freezing on the previous turn. Mirrors the timeout path in
          // roomManager.startTurnTimer.
          broadcastToRoom(room, buildTurnUpdatePayload(room));
          if (room.game.status === 'finished') {
            broadcastToRoom(room, buildGameOverPayload(room));
          } else {
            startTurnTimer(room);
          }
          break;
        }
        // submit_answer is an alias of submit_word so the frontend can use
        // either message type; both route through handleWordSubmission, which
        // dispatches to the right game mode internally. Word Bomb sends
        // { word }, Category Blitz sends { answer } - accept whichever.
        case 'submit_word':
        case 'submit_answer': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          const text = (payload?.word ?? payload?.answer ?? '').toString();
          // Optional submit-time context so the server judges against what the
          // client was SHOWING, not against whatever the round/turn has since
          // become. Word Bomb tags the fragment it typed against (combo); Category
          // Blitz tags its displayed category + round number. All optional and
          // backward-compatible: absent fields fall back to the live game state.
          const context = {
            expectedCombo: payload?.combo ?? payload?.expectedCombo,
            expectedCategory: payload?.category ?? payload?.expectedCategory,
            expectedRound: payload?.roundId ?? payload?.expectedRound,
          };
          const result = await handleWordSubmission(room, ws.id, text, context);
          if (result.error) {
            sendError(ws, humanizeError(result.error), type);
          }
          break;
        }

        // Category Blitz: swap the current round's category for a different one
        // (host-only in multiplayer; free for the solo player, within the
        // per-game reroll allowance set by difficulty).
        case 'reroll_category': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          const result = handleRerollCategory(room, ws.id);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'reroll_category');
          }
          break;
        }

        // FIRST-TURN READY (dec16): the client's input is live. Word Bomb turn 1 / Blitz round 1 hold their clock for it (capped);
        // anywhere else it's a no-op. No reply.
        case 'client_ready': {
          markClientReady(getRoomForConnection(ws), ws.id);
          break;
        }
        // Real-time typing relay (BombParty style): rebroadcast the current
        // player's in-progress text to everyone else so they see it keystroke
        // by keystroke. Deliberately lightweight - no game-state mutation, no
        // validation - just a capped string relayed to the other players.
        case 'typing_update': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (!room.game || room.game.status !== 'in_progress') return;
          const text = (payload?.text || '').toString().slice(0, 50);
          room.players.forEach((p) => {
            if (p.id !== ws.id && p.connection.readyState === 1) {
              p.connection.send(JSON.stringify({
                type: 'typing_update',
                payload: { playerId: ws.id, text },
              }));
            }
          });
          break;
        }

        // Spectator reactions: an eliminated player fires a quick emoji, which
        // we relay to EVERYONE in the room (active players + other spectators).
        // Allow-listed emojis only; no game-state mutation.
        case 'spectator_reaction': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (!room.game || room.game.status !== 'in_progress') return;
          const emoji = (payload?.emoji || '').toString().slice(0, 4);
          const allowedEmojis = ['💀', '🔥', '😂', '👏'];
          if (!allowedEmojis.includes(emoji)) return;
          broadcastToRoom(room, {
            type: 'spectator_reaction',
            payload: {
              playerId: ws.id,
              playerName: room.players.find((p) => p.id === ws.id)?.name || 'Spectator',
              emoji,
            },
          });
          break;
        }

        // Andy oct15 "make it so you can change your name even after you join a multiplayer lobby": rename
        // yourself while the room is in its LOBBY (no game, or the last one finished). Mid-game names stay put —
        // the game's own player list was copied at start. Same sanitizer as join; throttled like joins.
        case 'set_name': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (!allowJoin(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'set_name');
            return;
          }
          if (room.game && room.game.status !== 'finished') {
            sendError(ws, 'You can change your name between games.', 'set_name');
            return;
          }
          const me = room.players.find((p) => p.id === ws.id);
          if (!me) return;
          const name = sanitizeName(payload?.name);
          if (!name || name === me.name) return;
          me.name = name;
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // SPECTATE (nov4): watch a public room's live game read-only. The watcher gets the roster, a game_started marked
        // watchOnly and a snapshot (Word Bomb's turn / Blitz's round), then every room broadcast; it is never a player.
        case 'spectate_room': {
          if (!allowJoin(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'spectate_room');
            return;
          }
          const code = (payload?.code || '').toUpperCase().trim();
          const name = sanitizeName(payload?.name);
          const result = spectateRoom(code, ws, name, { watchAll: payload?.watchAll === true });
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'spectate_room');
            return;
          }
          leaveCurrentRoom(ws); // only after the spectate succeeded (see create_room)
          leaveSpectating(ws);
          spectatorToRoomCode.set(ws.id, code);
          const room = result.room;
          send(ws, 'room_spectating', { code });
          // everyone gets the roster: the watcher its first one, the players their N WATCHING (room_update.watchers)
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          send(ws, 'game_started', { difficultyKey: room.difficultyKey, gameType: room.game.gameType, spectator: true, watchOnly: true });
          for (const msg of buildSpectateSnapshot(room)) send(ws, ...Object.values(msg));
          break;
        }

        case 'stop_spectating': {
          leaveSpectating(ws);
          break;
        }

        case 'leave_room': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          removePlayer(room, ws.id);
          connectionToRoomCode.delete(ws.id);
          break;
        }

        // WORD RACE quick-match: join the fullest waiting race room or open one.
        // Same join + create throttles and room-hop cleanup as quick_play.
        case 'race_quick_match': {
          if (!allowJoin(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'race_quick_match');
            return;
          }
          const name = sanitizeName(payload?.name);
          leaveCurrentRoom(ws);
          const result = wordRaceMatch.quickMatch(ws, name, () => allowCreateRoom(ws), payload?.variant);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'race_quick_match');
            return;
          }
          const room = result.room;
          connectionToRoomCode.set(ws.id, room.code);
          T5_MODES['word-race'].setPace(room, ws.id, payload?.pace);
          send(ws, result.created ? 'room_created' : 'room_joined', { code: room.code });
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          wordRaceMatch.afterJoin(room);
          break;
        }

        // MINER quick-match: join the fullest waiting mine or open one. Same join + create throttles and
        // room-hop cleanup as race_quick_match.
        case 'miner_quick_match': {
          if (!allowJoin(ws)) {
            sendError(ws, humanizeError('rate_limited'), 'miner_quick_match');
            return;
          }
          const name = sanitizeName(payload?.name);
          leaveCurrentRoom(ws);
          const result = minerMatch.quickMatch(ws, name, () => allowCreateRoom(ws));
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'miner_quick_match');
            return;
          }
          const room = result.room;
          connectionToRoomCode.set(ws.id, room.code);
          send(ws, result.created ? 'room_created' : 'room_joined', { code: room.code });
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          minerMatch.afterJoin(room);
          break;
        }

        // MINER: the host seats an extra bot miner in the lobby.
        case 'miner_add_bot': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can add a bot.', 'miner_add_bot');
            return;
          }
          const result = T5_MODES.miner.addLobbyBot(room);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'miner_add_bot');
            return;
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // ODDBALL: the host seats a bot; a player has nothing (SKIP) / is done with the card (NEXT).
        case 'odd_add_bot': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can add a bot.', 'odd_add_bot');
            return;
          }
          const result = T5_MODES.oddball.addLobbyBot(room);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'odd_add_bot');
            return;
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }
        case 'odd_skip':
        case 'odd_ready': {
          const room = getRoomForConnection(ws);
          if (room) handleOddball(room, ws.id, type);
          break;
        }

        case 'odd_go_public': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can open the room.', 'odd_go_public');
            return;
          }
          const result = openOddballRoom(room);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'odd_go_public');
            return;
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }
        // QUICK CHAT: the number of a preset line, never text, so there is nothing to moderate.
        case 'odd_chat': {
          const room = getRoomForConnection(ws);
          const line = payload?.line;
          if (!room || room.gameType !== 'oddball' || !Number.isInteger(line) || line < 0 || line >= ODD_CHAT_LINES) return;
          ws._chatTimes = ws._chatTimes || [];
          if (!slidingWindowAllow(ws._chatTimes, Date.now(), 5000, 4)) return;
          broadcastToRoom(room, { type: 'odd_chat', payload: { id: ws.id, line } });
          break;
        }

        // WORD RACE: the host seats an extra bot racer in the lobby.
        case 'race_add_bot': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.hostId !== ws.id) {
            sendError(ws, 'Only the host can add a bot.', 'race_add_bot');
            return;
          }
          const result = T5_MODES['word-race'].addLobbyBot(room);
          if (result.error) {
            sendError(ws, humanizeError(result.error), 'race_add_bot');
            return;
          }
          broadcastToRoom(room, buildRoomUpdatePayload(room));
          break;
        }

        // WORD RACE: a racer reports their recent ms/word so launch-time bots can
        // be paced to them. Lobby-only; silently ignored outside a race room.
        case 'race_pace': {
          const room = getRoomForConnection(ws);
          if (!room) return;
          if (room.gameType !== 'word-race') {
            sendError(ws, humanizeError('not_a_race_room'), 'race_pace');
            return;
          }
          T5_MODES['word-race'].setPace(room, ws.id, payload?.pace);
          break;
        }

        default:
          sendError(ws, `Unknown message type: ${type}`);
      }
    } catch (err) {
      // Structured log with the full blast-radius context (room, player, message
      // type); logError also reports to Sentry. The graceful sendError still
      // runs and the connection/game continues exactly as before.
      logError(
        'ws_message_error',
        { roomCode: connectionToRoomCode.get(ws.id), playerId: ws.id, wsMessageType: type },
        err
      );
      sendError(ws, 'Server error processing your request.', type);
    }
  });

  ws.on('close', () => {
    try {
      leaveSpectating(ws);
    } catch (err) {
      logError('spectate_close_error', { playerId: ws.id }, err);
    }
    // A class seat is kept for its grace window (classRoom.js), never dropped here.
    try {
      classHub.onClose(ws);
    } catch (err) {
      logError('class_close_error', { playerId: ws.id }, err);
    }
    // Look the room up directly (not via getRoomForConnection, which would try
    // to send an error to a socket that's already gone). Drop the mapping FIRST
    // so it can't leak even if the cleanup below fails.
    const code = connectionToRoomCode.get(ws.id);
    connectionToRoomCode.delete(ws.id);
    const room = code ? getRoom(code) : null;
    if (!room) return;
    try {
      removePlayer(room, ws.id);
    } catch (err) {
      // removePlayer advances turns / restarts timers; if it threw, the room's
      // state can't be trusted. Close that one room cleanly (room_closed +
      // teardown) rather than crash the process or strand a frozen game.
      failRoom(room, 'player_disconnect_error', err);
    }
  });

  function getRoomForConnection(connection) {
    const code = connectionToRoomCode.get(connection.id);
    if (!code) {
      sendError(connection, 'You are not currently in a room.');
      return null;
    }
    const room = getRoom(code);
    if (!room) {
      sendError(connection, 'That room no longer exists.');
      return null;
    }
    return room;
  }
});

function humanizeError(code) {
  const messages = {
    room_not_found: 'No room found with that code.',
    game_already_started: 'That game has already started.',
    room_full: 'That room is full.',
    not_enough_players: 'You need at least 2 players to start.',
    no_active_game: 'There is no active game in this room.',
    not_your_turn: "It's not your turn.",
    round_not_active: 'The round is not currently active.',
    no_rerolls_left: 'No category rerolls left this game.',
    host_only_reroll: 'Only the host can reroll the category.',
    reroll_window_closed: 'Rerolls are only allowed in the first few seconds of a round.',
    rate_limited: "You're creating rooms too fast. Wait a moment and try again.",
    server_busy: 'The server is at capacity right now. Please try again shortly.',
    bot_mode_unsupported: 'Bots are only available in Word Bomb and Category Blitz.',
    bot_already_added: 'There is already a bot in this room.',
    bot_solo_only: 'You can only add a bot when you are the only player.',
    daily_solo_only: 'The Daily Challenge is solo Category Blitz only — no other players or bots.',
    // SPECTATE
    room_not_public: 'Only public games can be watched.',
    not_live: 'That game has ended - join the room instead.',
    spectate_unsupported: "This mode can't be watched yet.",
    already_playing: "You're already playing in that room.",
    spectators_full: 'Too many people are watching that game right now.',
  };
  return messages[code] || T5_ERROR_MESSAGES[code] || 'Something went wrong.';
}

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  // Build the bot-fumble prefix index now, off any turn timer (wordBombBot.warmFumbleIndex).
  setImmediate(() => { try { require('./wordBombBot').warmFumbleIndex(); } catch { /* best effort */ } });
  console.log(`Chain Reaction server listening on port ${server.address().port}`);
  logInfo('server_listening', { port: server.address().port });
  // Surface whether the Category Blitz AI fallback is active. With no key the
  // game still runs fine - list-only validation - but creative answers won't be
  // AI-judged, so make that explicit at boot.
  if (require('./haikuValidator').isEnabled()) {
    console.log('[haikuValidator] Category Blitz AI validation ENABLED (Claude Haiku fallback)');
  } else {
    console.warn(
      '[haikuValidator] ANTHROPIC_API_KEY not set - Category Blitz AI validation DISABLED (list-only)'
    );
  }
  // Start the single idle-room reaper sweep (deletes dead non-empty lobbies).
  startRoomReaper();
  // HOUSE ROOMS (houseRooms.js): bot-hosted public rooms while the list is thin. Never under node --test (a suite counts
  // rooms) and off with HOUSE_ROOMS=0.
  if (process.env.HOUSE_ROOMS !== '0' && !process.env.NODE_TEST_CONTEXT) startHouseRooms();
  classHub.startSweeper();
});

// Test hook: integration tests (t2-server.test.js) boot this real server on an
// ephemeral port (PORT=0) and drive it with real WebSocket clients. Production
// never reads these exports.
module.exports = { server, wss, classHub };
