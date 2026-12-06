'use strict';
// roomMemory.test.js — dec6: a room's memory ROLLS across games and survives the lobby rematch (resetGame dropped it before).
const test = require('node:test');
const assert = require('node:assert');
const M = require('./roomMemory');
const WB = require('./gameLogic');

const players = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
function wbGame(n, recent) {
  const g = WB.createGame(players, 'medium');
  g.gameType = 'word-bomb';
  if (recent && recent.length) WB.applyRecentCombos(g, recent);
  for (let t = 1; t < n; t++) g.currentCombo = WB.nextCombo(g, t);
  return g;
}

test('rollRecent: joins, moves a re-shown item to the end, keeps the newest cap', () => {
  assert.deepStrictEqual(M.rollRecent(['a', 'b', 'c'], ['a', 'd'], 10), ['b', 'c', 'a', 'd']);
  assert.deepStrictEqual(M.rollRecent(['a', 'b', 'c'], ['d'], 2), ['c', 'd']);
  assert.deepStrictEqual(M.rollRecent(null, ['x'], 5), ['x']);
});

test('rememberGame: rolls each game once, per mode; the Daily board never', () => {
  const room = { game: wbGame(20) };
  M.rememberGame(room);
  M.rememberGame(room); // idempotent
  assert.strictEqual(M.recentFor(room, 'word-bomb').length, 20);
  room.game = { gameType: 'category-blitz', usedCategories: new Set(['x', 'y']), dailyPlan: ['x', 'y'] };
  M.rememberGame(room);
  assert.deepStrictEqual(M.recentFor(room, 'category-blitz'), []);
  room.game = { gameType: 'miner', used: new Set(['p1', 'p2']) };
  M.rememberGame(room);
  assert.deepStrictEqual(M.recentFor(room, 'miner'), ['p1', 'p2']);
  assert.strictEqual(M.recentFor(room, 'word-bomb').length, 20, 'other modes keep theirs');
});

test('three Word Bomb games in a row: the third repeats nothing the first two showed', () => {
  for (let trial = 0; trial < 20; trial++) {
    const room = {};
    const shown = new Set();
    for (let g = 0; g < 3; g++) {
      room.game = wbGame(40, M.recentFor(room, 'word-bomb'));
      const these = [...room.game.usedCombos];
      if (g === 2) assert.deepStrictEqual(these.filter((c) => shown.has(c)), [], `trial ${trial}`);
      these.forEach((c) => shown.add(c));
      M.rememberGame(room);
      room.game = null; // the lobby rematch drops the game: the memory stays
    }
  }
});

test('nothing about the memory rides on the game object (payload builders read it)', () => {
  const room = { game: wbGame(5) };
  const keys = Object.keys(room.game).sort().join(',');
  M.rememberGame(room);
  assert.strictEqual(Object.keys(room.game).sort().join(','), keys);
});
