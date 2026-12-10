// tests/oddballAnswers.js - answersOf(prompt): the listed answers the server accepts as different ones, best known first.
'use strict';

const odd = require('../oddball');

function answersOf(prompt) {
  const seen = new Set();
  const out = [];
  for (const { canon } of odd.membersOf(prompt)) {
    const j = odd.judge(prompt, canon);
    if (!j.ok || seen.has(j.key)) continue;
    seen.add(j.key);
    out.push(canon);
  }
  return out;
}

module.exports = { answersOf };
