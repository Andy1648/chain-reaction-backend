'use strict';
// roomMemory.js — A ROOM'S ROLLING MEMORY of what its games showed (dec6, Andy nov4 "more combo variety"). nov4 handed a fresh
// game only the room's LAST game, and only when start_game replaced it directly: the lobby rematch (resetGame) dropped the game
// first, so that path remembered nothing. Measured over 10-game room sessions (frontend claude/variety/room-repeat.cjs) a game
// still re-showed 12% of its Word Bomb combos, 7% of its Blitz categories and 20% of its MINER prompts. Now every finished or
// torn-down game ROLLS into room.recentByMode[mode] (newest last, a re-shown item moves to the end), so the next games skip the
// last several games' worth. PURE: no I/O, no timers.

// newest items kept per mode: ~10 long Word Bomb games of 932 combos, ~30 Blitz games of 330 categories, ~18 MINER games of 259
// prompts (below the deck, so a game always has fresh prompts left)
const RECENT_CAP = { 'word-bomb': 450, 'category-blitz': 150, miner: 220, oddball: 200 };

/** `prev` (oldest first) plus `items`, a re-shown item moved to the newest end, the newest `cap` kept. */
function rollRecent(prev, items, cap) {
  const now = [...(items || [])].filter((x) => typeof x === 'string');
  const fresh = new Set(now);
  return [...(prev || [])].filter((x) => !fresh.has(x)).concat(now).slice(-cap);
}

/** What a game of its mode showed (Word Bomb combos, Blitz categories, MINER prompts), or null. The Daily board is fixed: never. */
function shownBy(game) {
  if (!game) return null;
  if (game.gameType === 'word-bomb' && game.usedCombos) return [...game.usedCombos];
  if (game.gameType === 'category-blitz' && game.usedCategories && !game.dailyPlan) return [...game.usedCategories];
  if ((game.gameType === 'miner' || game.gameType === 'oddball') && game.used instanceof Set) return [...game.used];
  return null;
}

const REMEMBERED = new WeakSet(); // games already rolled in (never a property on the game: payload builders read it)

/** Roll the room's current game into its memory (call before the game object is replaced or dropped). Idempotent per game. */
function rememberGame(room) {
  const game = room && room.game;
  const shown = shownBy(game);
  if (!shown || !RECENT_CAP[game.gameType] || REMEMBERED.has(game)) return;
  REMEMBERED.add(game);
  if (!room.recentByMode) room.recentByMode = {};
  room.recentByMode[game.gameType] = rollRecent(room.recentByMode[game.gameType], shown, RECENT_CAP[game.gameType]);
}

/** The room's memory for a mode (an array, possibly empty). */
function recentFor(room, mode) {
  return (room && room.recentByMode && room.recentByMode[mode]) || [];
}

module.exports = { RECENT_CAP, rollRecent, shownBy, rememberGame, recentFor };
