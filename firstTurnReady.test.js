// firstTurnReady.test.js — Word Bomb's turn 1 clock waits for every connected human's client_ready (dec16).
// Run with: node --test firstTurnReady.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRoom, joinRoom, startGame, addBot, handleWordSubmission, markClientReady, READY_CAP_MS, getRoom, _resetRoomsForTesting } = require('./roomManager');

let n = 0;
function conn() {
  const c = { id: `r${n++}`, readyState: 1, received: [], send(raw) { c.received.push(JSON.parse(raw)); } };
  return c;
}
const ticks = (c) => c.received.filter((m) => m.type === 'timer_tick').length;
const clockRunning = (room) => !!room.turnTimerInterval;

test.beforeEach(() => _resetRoomsForTesting());
test.after(() => _resetRoomsForTesting());

function twoHumans() {
  const a = conn();
  const b = conn();
  const { room } = createRoom(a, 'A');
  joinRoom(room.code, b, 'B');
  room.gameType = 'word-bomb';
  return { room, a, b };
}

test('both ready early: the clock starts at the 3 s countdown, not before (a normal client is not slowed)', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a, b } = twoHumans();
    startGame(room);
    markClientReady(room, a.id);
    markClientReady(room, b.id);
    test.mock.timers.tick(2999);
    assert.equal(clockRunning(room), false);
    test.mock.timers.tick(1);
    assert.equal(clockRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

test('a slow client: the clock holds past 3 s until its client_ready, then starts at once', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a, b } = twoHumans();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(6000);
    assert.equal(clockRunning(room), false, 'held for the slow client');
    assert.equal(ticks(a), 0, 'no timer_tick during the hold');
    markClientReady(room, b.id);
    assert.equal(clockRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

test('a client that never says ready (old bundle / dead tab) releases at the cap', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a } = twoHumans();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(READY_CAP_MS - 1);
    assert.equal(clockRunning(room), false);
    test.mock.timers.tick(1);
    assert.equal(clockRunning(room), true);
    assert.equal(room.readyGate, null);
  } finally { test.mock.timers.reset(); }
});

test('bots and disconnected humans are not waited for (solo vs bot: the human alone gates it)', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const a = conn();
    const { room } = createRoom(a, 'A');
    room.gameType = 'word-bomb';
    assert.ok(!addBot(room, 'medium').error);
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(3000);
    assert.equal(clockRunning(room), true);
  } finally { test.mock.timers.reset(); }
  _resetRoomsForTesting();
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a, b } = twoHumans();
    startGame(room);
    markClientReady(room, a.id);
    b.readyState = 3; // closed
    test.mock.timers.tick(3000);
    assert.equal(clockRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

test('client_ready outside a hold, or from a stranger, is a no-op; a word accepted during the hold drops the gate', async () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a } = twoHumans();
    markClientReady(room, a.id); // no game yet
    markClientReady(null, a.id);
    startGame(room);
    markClientReady(room, 'nobody');
    assert.equal(room.readyGate.ready.size, 0);
    const cur = room.game.turnOrder[room.game.currentPlayerIndex];
    // a fast player answers during the hold: the turn advances with a live clock, the gate is gone
    const { markAsValid } = require('./dictionary');
    const word = `${room.game.currentCombo}zzq`.toLowerCase();
    markAsValid(word);
    const res = await handleWordSubmission(room, cur, word);
    assert.ok(res.result && res.result.accepted, JSON.stringify(res));
    assert.equal(room.readyGate, null);
    assert.equal(clockRunning(room), true);
    test.mock.timers.tick(READY_CAP_MS);
    assert.ok(getRoom(room.code));
  } finally { test.mock.timers.reset(); }
});

test('a human who joins mid-countdown (dealt in next turn) is not waited for', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a, b } = twoHumans();
    startGame(room);
    const late = conn();
    assert.ok(!joinRoom(room.code, late, 'LATE', { allowSpectate: true }).error);
    assert.ok(room.players.some((p) => p.id === late.id), 'the late joiner is seated');
    assert.ok(!room.game.turnOrder.includes(late.id), '...but not dealt into this game');
    markClientReady(room, a.id);
    markClientReady(room, b.id);
    test.mock.timers.tick(3000);
    assert.equal(clockRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

// ---- Category Blitz round 1 (dec16) ------------------------------------------------------------------------------
function twoBlitz() {
  const a = conn();
  const b = conn();
  const { room } = createRoom(a, 'A');
  joinRoom(room.code, b, 'B');
  room.gameType = 'category-blitz';
  return { room, a, b };
}
const roundRunning = (room) => !!room.roundTimerInterval;

test('Blitz round 1: both ready early → the round clock starts on the 3 s countdown', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a, b } = twoBlitz();
    assert.ok(!startGame(room).error);
    markClientReady(room, a.id);
    markClientReady(room, b.id);
    test.mock.timers.tick(2999);
    assert.equal(roundRunning(room), false);
    test.mock.timers.tick(1);
    assert.equal(roundRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

test('Blitz round 1: a slow client holds the clock until its client_ready; a missing one releases at the cap', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a, b } = twoBlitz();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(6000);
    assert.equal(roundRunning(room), false, 'held for the slow client');
    markClientReady(room, b.id);
    assert.equal(roundRunning(room), true);
  } finally { test.mock.timers.reset(); }
  _resetRoomsForTesting();
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { room, a } = twoBlitz();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(READY_CAP_MS - 1);
    assert.equal(roundRunning(room), false);
    test.mock.timers.tick(1);
    assert.equal(roundRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

test('Blitz solo: the one human gates it (a bot is never waited for)', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const a = conn();
    const { room } = createRoom(a, 'A');
    room.gameType = 'category-blitz';
    startGame(room); // solo Blitz: one player, no bot needed
    markClientReady(room, a.id);
    test.mock.timers.tick(3000);
    assert.equal(roundRunning(room), true);
  } finally { test.mock.timers.reset(); }
});

// ---- Word Race go (dec16) -----------------------------------------------------------------------------------------
function twoRace() {
  const a = conn();
  const b = conn();
  const { room } = createRoom(a, 'A');
  joinRoom(room.code, b, 'B');
  room.gameType = 'word-race';
  return { room, a, b };
}
const raceLive = (room) => room.game && room.game.status === 'in_progress';
const goFrames = (c) => c.received.filter((m) => m.type === 'race_go').length;

test('Word Race: both ready early → race_go on the 3 s count; a slow racer holds it; a missing one releases at the cap', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { room, a, b } = twoRace();
    assert.ok(!startGame(room).error);
    markClientReady(room, a.id);
    markClientReady(room, b.id);
    test.mock.timers.tick(2999);
    assert.equal(raceLive(room), false);
    test.mock.timers.tick(1);
    assert.equal(raceLive(room), true);
    assert.equal(goFrames(a), 1);
  } finally { test.mock.timers.reset(); }
  _resetRoomsForTesting();
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { room, a, b } = twoRace();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(6000);
    assert.equal(raceLive(room), false, 'held for the slow racer');
    assert.equal(goFrames(a), 0, 'no race_go during the hold');
    markClientReady(room, b.id);
    assert.equal(raceLive(room), true);
    assert.equal(goFrames(b), 1);
  } finally { test.mock.timers.reset(); }
  _resetRoomsForTesting();
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { room, a } = twoRace();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(READY_CAP_MS - 1);
    assert.equal(raceLive(room), false);
    test.mock.timers.tick(1);
    assert.equal(raceLive(room), true);
  } finally { test.mock.timers.reset(); }
});

// ---- LONGSHOT (oddball) prompt 1 (dec16) ----------------------------------------------------------------------------
function twoOdd() {
  const a = conn();
  const b = conn();
  const { room } = createRoom(a, 'A');
  joinRoom(room.code, b, 'B');
  room.gameType = 'oddball';
  return { room, a, b };
}
const promptOpen = (room) => !!(room.game && room.game.status === 'aim');
const roundFrames = (c) => c.received.filter((m) => m.type === 'odd_round').length;

test('LONGSHOT: both ready → prompt 1 on the 3 s count; a slow player holds it; a missing one releases at the cap', () => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { room, a, b } = twoOdd();
    assert.ok(!startGame(room).error);
    markClientReady(room, a.id);
    markClientReady(room, b.id);
    test.mock.timers.tick(2999);
    assert.equal(promptOpen(room), false);
    test.mock.timers.tick(1);
    assert.equal(promptOpen(room), true);
    assert.equal(roundFrames(a), 1);
  } finally { test.mock.timers.reset(); }
  _resetRoomsForTesting();
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { room, a, b } = twoOdd();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(6000);
    assert.equal(promptOpen(room), false, 'held for the slow player');
    assert.equal(roundFrames(a), 0, 'no odd_round during the hold');
    markClientReady(room, b.id);
    assert.equal(promptOpen(room), true);
    assert.equal(roundFrames(b), 1);
  } finally { test.mock.timers.reset(); }
  _resetRoomsForTesting();
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { room, a } = twoOdd();
    startGame(room);
    markClientReady(room, a.id);
    test.mock.timers.tick(READY_CAP_MS - 1);
    assert.equal(promptOpen(room), false);
    test.mock.timers.tick(1);
    assert.equal(promptOpen(room), true);
  } finally { test.mock.timers.reset(); }
});
