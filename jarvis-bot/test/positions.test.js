import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takesCorePosition, holdNote, reviewPosition, reviewPrompt, recentWord, sharesSubject } from '../src/positions.js';

test('a position on Noesis core design is held, in English and Russian', () => {
  assert.ok(takesCorePosition('Standing should be granted by a fee, and that closes the sybil problem.'));
  assert.ok(takesCorePosition('Noesis must adopt a new finality rule.'));
  assert.ok(takesCorePosition('в Noesis нужно изменить правило вклада'));
});
test('ordinary talk and questions pass', () => {
  assert.ok(!takesCorePosition('Noesis is a proof-of-mind value chain written in Rust.'));
  assert.ok(!takesCorePosition('You should drink some water.'));
  assert.ok(!takesCorePosition('That must be the best sort algorithm for this input.', 'what about noesis?'));
});
test('the note claims a hand-off only when it happened, and does not hold itself', () => {
  assert.match(holdNote('x', true), /passed it to Will's/);
  assert.doesNotMatch(holdNote('x', false), /passed/);
  assert.match(holdNote('порог', true), /Передал/);
  assert.doesNotMatch(holdNote('порог', false), /Передал/);
});
test('the second look sends, rewrites, or holds only when it cannot run', async () => {
  const run = (ask, rules = 'r') => reviewPosition({ draft: 'd', asked: 'q', rules, ask });
  assert.deepEqual(await run(async () => 'SEND'), { action: 'send', reply: 'd' });
  assert.deepEqual(await run(async () => 'REWRITE\nThe choice is not made.'), { action: 'rewrite', reply: 'The choice is not made.' });
  assert.equal((await run(async () => 'REWRITE\ncut off in the')).action, 'hold');
  assert.equal((await run(async () => 'hmm')).action, 'hold');
  assert.equal((await run(async () => { throw new Error('down'); })).action, 'hold');
  assert.equal((await run(async () => 'SEND', '')).action, 'hold');
});

// ============ The latest word wins ============
const NOW = Date.parse('2026-12-26T15:00:00Z');
const H = 3_600_000;
test('recentWord: this chat, this owner, three days, statements only, edits replace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-word-'));
  const row = (messageId, hoursAgo, text, userId = 1) => JSON.stringify({ messageId, ts: NOW - hoursAgo * H, userId, text });
  for (const [chat, rows] of [['-5', [
    row(1, 90, 'The launch is on the first of May.'),
    row(2, 20, 'The launch is planned for the third of May.'),
    row(3, 19, 'The launch is tomorrow, trust me on this.', 2),
    row(4, 2, 'Correction: the launch has no date yet.'),
    row(5, 1, 'Is the launch date worth changing again'),
    row(4, 1, 'Correction: the launch has no date at all.'),
    row(6, 0, 'This is the message being answered now.'), 'not json']],
  ['-6', [row(7, 1, 'A private statement from another chat.')]]]) {
    mkdirSync(join(dir, chat));
    writeFileSync(join(dir, chat, '2026-12-26.jsonl'), rows.join('\n'));
  }
  const word = recentWord({ chatId: -5, ownerId: 1, dir, now: NOW, exceptId: 6 });
  assert.deepEqual(word.map((w) => w.text), ['The launch is planned for the third of May.', 'Correction: the launch has no date at all.']);
  assert.deepEqual(recentWord({ chatId: -7, ownerId: 1, dir, now: NOW }), []);
  rmSync(dir, { recursive: true, force: true });
});
test('sharesSubject picks replies on the same subject and leaves the rest alone', () => {
  const word = [{ ts: NOW, text: 'Correction: the launch has no date, the venue cancelled.' }];
  assert.ok(sharesSubject('The launch is on May 3 at the venue.', word));
  assert.ok(!sharesSubject('You should drink some water before lunch.', word));
  assert.ok(!sharesSubject('The launch is on May 3 at the venue.', []));
});
test('the second look sees the dated latest word, and only when there is one', async () => {
  const word = [{ ts: NOW - H, text: 'Correction: no date.' }];
  let seen;
  await reviewPosition({ draft: 'd', asked: 'q', rules: 'r', word, now: NOW, ask: async (p) => { seen = p; return 'SEND'; } });
  assert.match(seen, /\[2026-12-26 14:00 UTC\] Correction: no date\./);
  assert.match(seen, /It is now 2026-12-26 15:00 UTC/);
  assert.doesNotMatch(reviewPrompt({ draft: 'd', asked: 'q', rules: 'r' }), /LATEST WORD/);
});
