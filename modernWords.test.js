'use strict';
// modernWords.test.js — dec6: the modern words players typed and Word Bomb refused (the reject log) are accepted now; the
// bot's pool never plays them; real non-words are still refused.
const test = require('node:test');
const assert = require('node:assert');
const { isValidWord } = require('./dictionary');
const fs = require('fs');

const modern = fs.readFileSync(require('path').join(__dirname, 'modernWords.txt'), 'utf8').split(/\s+/).filter(Boolean);

test('every modern word is accepted', async () => {
  assert.ok(modern.length >= 150);
  for (const w of modern) assert.strictEqual(await isValidWord(w), true, w);
  assert.strictEqual(await isValidWord('LARP'), true);
});

test('a non-word is still refused', async () => {
  for (const w of ['larpz', 'qwzx', 'rizzzzq']) assert.strictEqual(await isValidWord(w), false, w);
});

test('the bot never plays them (botWords.txt is untouched)', () => {
  const bot = new Set(fs.readFileSync(require('path').join(__dirname, 'botWords.txt'), 'utf8').split(/\r?\n/).map((w) => w.trim().toLowerCase()));
  for (const w of ['larp', 'rizz', 'yeet', 'wordle', 'queef']) assert.strictEqual(bot.has(w), false, w);
});
