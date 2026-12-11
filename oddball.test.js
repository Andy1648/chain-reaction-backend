// oddball.test.js - ODDBALL's pure rules: the numbers it shares with the screen, BONK, the one bounce, the ending.
const test = require('node:test');
const assert = require('node:assert/strict');
const odd = require('./oddball');

const CANON = require('./blitzCanon.json');
const BLITZ_NOT = require('./blitzNot');
const lists = require('./oddballLists');
const game = (n = 2) => {
  const g = odd.createGame(Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` })));
  odd.startRound(g);
  g.prompt = 'Pizza toppings';
  return g;
};
const nth = (i) => CANON['Pizza toppings'][i].canon;
const last = () => nth(CANON['Pizza toppings'].length - 1);

test('points, distance and airtime match the frontend (engine.js priorPoints, flight.js)', () => {
  assert.deepEqual([0, 0.08, 0.25, 0.55, 0.8, 0.95, 1, null].map(odd.priorPoints), [10, 30, 50, 70, 85, 100, 100, 60]);
  assert.deepEqual([odd.gainFor(100), odd.gainFor(100, 1), odd.gainFor(100, 0, true), odd.gainFor(0)], [1000, 400, 500, 0]);
  assert.equal(odd.flightMs(10), odd.flightMs(100), 'the same time in the air for every answer');
  assert.ok(odd.flightMs(0) < odd.flightMs(10));
});

test('the deck: no NOT lists, every prompt ranked and asked', () => {
  assert.equal(odd.PROMPTS.length, 364);
  for (const p of odd.PROMPTS) {
    assert.ok(!BLITZ_NOT.isNotList(p), p);
    assert.ok(lists.isNiche(p) || (CANON[p] || []).length >= 6, p);
    assert.ok(lists.askFor(p).length > 2);
  }
});

test('a game of six: known, known, kind, known, kind, any; never two kind in a row, one fan at most, nothing repeated', () => {
  const memory = new Set(); // the room's: carried from game to game (roomMemory.js)
  for (let n = 0; n < 300; n++) {
    const g = odd.createGame([{ id: 'a', name: 'A' }]);
    for (const p of memory) g.used.add(p);
    const six = Array.from({ length: 6 }, () => odd.startRound(g));
    for (const p of g.used) memory.add(p);
    const levels = six.map(lists.levelOf);
    assert.equal(new Set(six).size, 6);
    assert.deepEqual(levels.slice(0, 5), ['known', 'known', 'kind', 'known', 'kind']);
    assert.ok(['known', 'fan'].includes(levels[5]));
  }
});

test('2,400 guesses written without seeing the 60 topics: at least 99% count, and a spelling is never two answers', () => {
  const blind = require('./tests/oddballBlind.json');
  const no = [];
  let all = 0;
  for (const [name, guesses] of Object.entries(blind)) {
    for (const g of guesses) {
      all += 1;
      if (!odd.judge(name, g).ok) no.push(`${name}: ${g}`);
    }
  }
  assert.ok(all >= 2390 && no.length <= all * 0.01, `${no.length} of ${all}: ${no.join(', ')}`);
  assert.equal(odd.judge('Sharks', 'tiger').key, odd.judge('Sharks', 'Tiger Sharks').key);
  assert.notEqual(odd.judge('Programming languages', 'C++').key, odd.judge('Programming languages', 'C').key);
  assert.deepEqual([odd.judge('Sharks', 'zzqqxx').reason, odd.judge('Sharks', 'x').reason], ['not_on_list', 'too_short']);
  assert.equal(odd.judge('Sharks', 'hamerhead').maybe, 'Great hammerhead');
  for (let i = 0; i < 200; i++) {
    const said = odd.botAnswer('Volcanoes', Math.random());
    assert.ok(said === null || odd.judge('Volcanoes', said).ok, said);
  }
  assert.ok(odd.deepCut('Volcanoes'));
});

test('a near miss is offered and costs nothing; nonsense is refused', () => {
  const g = game();
  assert.deepEqual(odd.lock(g, 'p0', 'peperoni'), { accepted: false, reason: 'near', maybe: 'pepperoni' });
  assert.equal(odd.lock(g, 'p0', 'zzqqxx').reason, 'not_on_list');
  assert.equal(odd.lock(g, 'p0', 'pepperoni').accepted, true);
  assert.equal(odd.lock(g, 'p0', last()).reason, 'already_locked');
});

test('BONK: the same first answer, however it is spelled, halves both; a third player keeps it all', () => {
  const g = game(3);
  odd.lock(g, 'p0', 'mushroom');
  odd.lock(g, 'p1', 'Mushrooms');
  odd.lock(g, 'p2', last());
  assert.equal(odd.allLocked(g), true);
  const shots = odd.launch(g, 1000);
  assert.deepEqual(shots.map((s) => s.bonk), [true, true, false]);
  assert.equal(shots[0].gain, odd.gainFor(shots[0].points, 0, true));
  assert.equal(shots[2].gain, 1000);
});

test('two blanks are not a BONK, and a blank cannot bounce', () => {
  const g = game();
  odd.lock(g, 'p0', null);
  const shots = odd.launch(g, 0);
  assert.deepEqual(shots.map((s) => [s.points, s.gain, s.bonk, s.ms]), [[0, 0, false, odd.DUD_MS], [0, 0, false, odd.DUD_MS]]);
  assert.equal(odd.bounce(g, 'p0', 'pepperoni', 10).accepted, false);
});

test('one bounce: in the air only, an answer nobody used, once', () => {
  const g = game();
  odd.lock(g, 'p0', 'pepperoni');
  odd.lock(g, 'p1', 'sausage');
  odd.launch(g, 1000);
  assert.equal(odd.bounce(g, 'p0', 'sausage', 1500).reason, 'already_used');
  assert.equal(odd.bounce(g, 'p0', last(), 1000 + odd.AIR_MS + 1).reason, 'round_over');
  const before = odd.getPlayer(g, 'p0').m;
  assert.equal(odd.bounce(g, 'p0', last(), 1500).accepted, true);
  assert.equal(odd.getPlayer(g, 'p0').m, before + 400);
  assert.equal(odd.bounce(g, 'p0', 'mushrooms', 1600).reason, 'already_locked');
  const l = odd.land(g);
  assert.equal(l.over, false);
  assert.deepEqual([g.players[0].rows[0].second, g.players[0].rows[0].gain], [last(), before + 400]);
});

test('the furthest player still here wins; leaving down to one ends it', () => {
  const g = game(3);
  odd.lock(g, 'p0', last());
  odd.lock(g, 'p1', 'pepperoni');
  odd.lock(g, 'p2', null);
  odd.launch(g, 0);
  assert.equal(odd.markLeft(g, 'p0'), false);
  assert.equal(odd.markLeft(g, 'p2'), true);
  odd.finish(g, 'forfeit');
  assert.deepEqual(g.winnerIds, ['p1']);
  assert.deepEqual(odd.standings(g).map((p) => p.id), ['p1', 'p0', 'p2']);
});

test('a room never waits for a bot to press NEXT', () => {
  const g = game(2);
  g.players[1].isBot = true;
  odd.launch(g, 0);
  odd.land(g);
  assert.equal(odd.allReady(g), false);
  odd.ready(g, 'p0');
  assert.equal(odd.allReady(g), true);
});

test('every prompt that can be dealt plays: a first answer each, a different one bounces, the same one again does not', () => {
  const { answersOf } = require('./tests/oddballAnswers');
  for (const prompt of lists.PROMPTS) {
    const a = answersOf(prompt);
    assert.ok(a.length >= 4, `${prompt}: ${a.length} different answers`);
    const g = odd.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
    odd.startRound(g);
    g.prompt = prompt;
    assert.equal(odd.lock(g, 'a', a.at(-1)).accepted, true, `${prompt}: ${a.at(-1)}`);
    assert.equal(odd.lock(g, 'b', a[0]).accepted, true, `${prompt}: ${a[0]}`);
    odd.launch(g, 0);
    assert.equal(odd.bounce(g, 'a', a[0], 0).reason, 'already_used', `${prompt}: ${a[0]} again`);
    assert.equal(odd.bounce(g, 'a', a[1], 0).accepted, true, `${prompt}: ${a[1]}`);
  }
});
