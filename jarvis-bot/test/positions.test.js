import test from 'node:test';
import assert from 'node:assert/strict';
import { takesCorePosition, holdNote, reviewPosition } from '../src/positions.js';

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
