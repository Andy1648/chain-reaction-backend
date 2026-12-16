// oddballMode.test.js - ODDBALL end to end against the REAL server (server.js on an ephemeral port, real WebSocket
// clients): secret answers, the launch, BONK, the one bounce, NEXT, the results, bots, leaving, spectating.

process.env.PORT = '0';
process.env.ODD_LEAD_MS = '0';
process.env.ODD_ROUND_MS = '1500';
process.env.ODD_NEXT_MS = '1500';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');

const { server, wss } = require('./server');
const { stopRoomReaper, _resetRoomsForTesting } = require('./roomManager');
const odd = require('./oddball');

let port;

class Client {
  constructor() {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.received = [];
    this.waiters = [];
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      // a current client's screen says it is live as soon as the game is dealt (dec16: prompt 1 waits for it, capped)
      if (msg.type === 'odd_start' && !msg.payload.spectate && !this.noReady) this.ws.send(JSON.stringify({ type: 'client_ready', payload: {} }));
      const i = this.waiters.findIndex((w) => w.type === msg.type && w.match(msg));
      if (i !== -1) {
        const [w] = this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.received.push(msg);
      }
    });
  }
  async hello() {
    this.id = (await this.waitFor('connected')).payload.id;
    return this;
  }
  send(type, payload) {
    this.ws.send(JSON.stringify({ type, payload }));
  }
  waitFor(type, match = () => true, ms = 20000) { // ends the moment the frame arrives, so a slow machine only needs room
    const idx = this.received.findIndex((m) => m.type === type && match(m));
    if (idx !== -1) return Promise.resolve(this.received.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for "${type}"`)), ms);
      this.waiters.push({ type, resolve, timer, match });
    });
  }
  close() {
    this.ws.terminate();
  }
}

const clients = [];
async function client() {
  const c = new Client();
  clients.push(c);
  return c.hello();
}

// Answers the server takes as DIFFERENT ones, best known first, for whatever prompt it dealt: not every prompt is in
// blitzCanon.json (56 are LONGSHOT's own), and a list may open with two spellings of one answer ("carrot", "carrots").
const { answersOf } = require('./tests/oddballAnswers');
const obvious = (prompt) => answersOf(prompt)[0];
const second = (prompt) => answersOf(prompt)[1];
const third = (prompt) => answersOf(prompt)[2];
const rarest = (prompt) => answersOf(prompt).at(-1);

async function room({ isPublic = false } = {}) {
  const a = await client();
  const b = await client();
  a.send('create_room', { name: 'ANNA', isPublic });
  const { payload } = await a.waitFor('room_created');
  b.send('join_room', { code: payload.code, name: 'BO' });
  await b.waitFor('room_joined');
  a.send('set_game_type', { gameType: 'oddball' });
  await a.waitFor('room_update', (m) => m.payload.gameType === 'oddball' && m.payload.players.length === 2);
  a.send('start_game', {});
  const [sa] = await Promise.all([a.waitFor('odd_start'), b.waitFor('odd_start')]);
  const [ra, rb] = await Promise.all([a.waitFor('odd_round'), b.waitFor('odd_round')]);
  return { a, b, code: payload.code, sa, ra, rb };
}

test.before(async () => {
  if (!server.listening) await once(server, 'listening');
  port = server.address().port;
});
test.beforeEach(() => {
  _resetRoomsForTesting();
});
test.after(async () => {
  clients.forEach((c) => c.close());
  wss.clients.forEach((c) => c.terminate());
  _resetRoomsForTesting();
  stopRoomReaper();
  wss.close();
  await new Promise((resolve) => server.close(resolve));
});

test('secret until the launch; the same answer is a BONK; everybody sees everybody', async () => {
  const { a, b, sa, ra, rb } = await room();
  assert.equal(sa.payload.players.length, 2, 'two humans play without bots');
  assert.equal(ra.payload.prompt, rb.payload.prompt);
  const word = obvious(ra.payload.prompt);
  a.send('submit_word', { word: 'zzqqxx' });
  assert.equal((await a.waitFor('odd_result')).payload.reason, 'not_on_list');
  a.send('submit_word', { word });
  assert.deepEqual((await a.waitFor('odd_result')).payload.accepted, true);
  const locked = await b.waitFor('odd_locked');
  assert.deepEqual(locked.payload, { ids: [a.id], total: 2 });
  assert.equal(b.received.some((m) => JSON.stringify(m).toLowerCase().includes(`"answer":"${word.toLowerCase()}"`)), false, "B never sees A's answer early");
  b.send('submit_word', { word });
  const [la, lb] = await Promise.all([a.waitFor('odd_launch'), b.waitFor('odd_launch')]);
  assert.deepEqual(la.payload, lb.payload);
  for (const s of la.payload.shots) assert.deepEqual([s.bonk, s.gain], [true, odd.gainFor(s.points, 0, true)]);
});

test('the bounce: private verdict, public flight, both landings agree; NEXT from both skips the wait', async () => {
  const { a, b, ra } = await room();
  const p = ra.payload.prompt;
  a.send('submit_word', { word: rarest(p) });
  b.send('submit_word', { word: obvious(p) });
  const launch = await a.waitFor('odd_launch');
  a.send('submit_word', { word: second(p) });
  const res = await a.waitFor('odd_result', (m) => m.payload.kind === 'bounce');
  assert.equal(res.payload.accepted, true);
  const seen = await b.waitFor('odd_bounce');
  assert.equal(seen.payload.id, a.id);
  a.send('submit_word', { word: third(p) });
  assert.equal((await a.waitFor('odd_result', (m) => !m.payload.accepted)).payload.reason, 'already_locked');
  const [da, db] = await Promise.all([a.waitFor('odd_land'), b.waitFor('odd_land')]);
  assert.deepEqual(da.payload.players, db.payload.players);
  const shot = launch.payload.shots.find((s) => s.id === a.id);
  assert.equal(da.payload.players.find((x) => x.id === a.id).m, shot.gain + seen.payload.gain);
  const t0 = Date.now();
  a.send('odd_ready');
  assert.deepEqual((await b.waitFor('odd_ready')).payload, { ids: [a.id], total: 2 });
  b.send('odd_ready');
  assert.equal((await a.waitFor('odd_round')).payload.round, 2);
  assert.ok(Date.now() - t0 < 1200, 'nobody waits when everybody is ready'); // the wait itself is 1500
});

test('six prompts with nobody pressing anything: it runs itself to the results, SKIP and silence are blanks', async () => {
  const { a, b, ra } = await room();
  let p = ra.payload.prompt;
  const seen = new Set();
  for (let i = 0; i < odd.ROUNDS; i += 1) {
    if (i) p = (await a.waitFor('odd_round')).payload.prompt;
    assert.ok(!seen.has(p));
    seen.add(p);
    if (i === 0) { a.send('submit_word', { word: rarest(p) }); b.send('odd_skip'); } else { a.send('odd_skip'); if (i > 1) b.send('odd_skip'); }
  }
  const over = (await b.waitFor('odd_over')).payload;
  assert.equal(over.reason, 'done');
  assert.deepEqual(over.winnerIds, [a.id]);
  assert.equal(over.standings[0].rows.length, odd.ROUNDS);
  assert.equal(over.standings[1].m, 0);
  a.send('start_game', {});
  await b.waitFor('odd_start'); // REMATCH: the same room, straight into the next game
});

test('a lone player gets bots that play through the real path; a watcher joins mid-game', async () => {
  const a = await client();
  a.send('create_room', { name: 'SOLO', isPublic: true });
  const { payload } = await a.waitFor('room_created');
  a.send('set_game_type', { gameType: 'oddball' });
  a.send('start_game', {});
  const start = await a.waitFor('odd_start');
  assert.equal(start.payload.players.length, 4);
  assert.equal(new Set(start.payload.players.map((x) => x.name)).size, 4);
  for (const x of start.payload.players.filter((y) => y.isBot)) assert.ok(x.hero);
  const r = await a.waitFor('odd_round');
  a.send('submit_word', { word: rarest(r.payload.prompt) });
  const w = await client();
  w.send('spectate_room', { code: payload.code, name: 'W', watchAll: true });
  assert.equal((await w.waitFor('odd_start')).payload.spectate, true);
  assert.equal((await w.waitFor('odd_round')).payload.prompt, r.payload.prompt);
  const launch = await a.waitFor('odd_launch');
  assert.equal(launch.payload.shots.length, 4);
});

test('one of two leaves: the game ends and the one who stayed wins', async () => {
  const { a, b } = await room();
  b.close();
  const over = await a.waitFor('odd_over');
  assert.deepEqual([over.payload.reason, over.payload.winnerIds], ['forfeit', [a.id]]);
});

test('the lobby: the host opens a private room to everyone, and quick chat is a preset number, never text', async () => {
  const a = await client();
  a.send('create_room', { name: 'A', isPublic: false });
  const { payload } = await a.waitFor('room_created');
  a.send('set_game_type', { gameType: 'oddball' });
  await a.waitFor('room_update', (m) => m.payload.gameType === 'oddball' && m.payload.isPublic === false);
  const b = await client();
  b.send('join_room', { code: payload.code, name: 'B' });
  await b.waitFor('room_joined');
  b.send('odd_go_public');
  assert.equal((await b.waitFor('error')).payload.context, 'odd_go_public');
  a.send('odd_go_public');
  await b.waitFor('room_update', (m) => m.payload.isPublic === true);
  b.send('odd_chat', { line: 'free text' });
  b.send('odd_chat', { line: 99 });
  b.send('odd_chat', { line: 2 });
  assert.deepEqual((await a.waitFor('odd_chat')).payload, { id: b.id, line: 2 });
});

test('nothing a player reads says the old name: error texts and the bots\' own names (dec10: ODDBALL became LONGSHOT)', () => {
  const { ERROR_MESSAGES, MODES } = require('./t5Modes');
  const bots = Array.from({ length: 60 }, () => MODES.oddball.createBotPlayer('medium').name);
  for (const text of [...Object.entries(ERROR_MESSAGES).filter(([k]) => !k.includes('miner')).map(([, v]) => v), ...bots]) assert.doesNotMatch(text, /odd\s*ball|miner/i);
  assert.equal(ERROR_MESSAGES.not_an_oddball_room, 'That room is not a LONGSHOT room.');
});
