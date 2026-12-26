import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addStance, checkStances, conflicts, currentStances, parseStances, readRows, stanceRules, worthTranslating } from '../src/stances.js';

const dir = mkdtempSync(join(tmpdir(), 'jarvis-stances-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(dir, `${n++}.jsonl`);
const DEF = { question: 'When is the launch?', options: { may: 'The launch is in May.', june: 'The launch is in June.' } };
const row = (value, at, extra = {}) => ({ key: 'launch', value, at, by: 'Will', source: 'chat', ...extra });

test('PROPERTY: for every order of recording, the value said last is the one held', () => {
  const said = [['may', '2026-12-20'], ['june', '2026-12-22'], ['undecided', '2026-12-24'], ['may', '2026-12-26']];
  const orders = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => orders([...a.slice(0, i), ...a.slice(i + 1)]).map((r) => [x, ...r])));
  let count = 0;
  for (const order of orders(said)) {
    const p = fresh();
    order.forEach(([v, at], i) => addStance(row(v, at, i ? {} : DEF), p));
    assert.equal(currentStances(p).get('launch').value, 'may');
    assert.equal(readRows(p).length, 4);
    count++;
  }
  assert.equal(count, 24);
});
test('PROPERTY: a conflict is exactly a position that differs from the held one', () => {
  for (const held of ['may', 'june', 'undecided']) for (const taken of ['may', 'june']) {
    const s = new Map([['launch', { ...DEF, value: held }]]);
    assert.equal(conflicts([{ key: 'launch', value: taken }], s).length, held === taken ? 0 : 1);
  }
});
test('two statements at the same moment: the later row holds', () => {
  const p = fresh();
  addStance(row('may', '2026-12-26', DEF), p); addStance(row('june', '2026-12-26'), p);
  assert.equal(currentStances(p).get('launch').value, 'june');
});
test('only listed positions, with a date, a person and a source, get in', () => {
  const p = fresh();
  assert.throws(() => addStance(row('may', '2026-12-26'), p), /new/);
  addStance(row('may', '2026-12-26', DEF), p);
  assert.throws(() => addStance(row('july', '2026-12-26'), p), /not one of/);
  assert.throws(() => addStance(row('constructor', '2026-12-26'), p), /not one of/);
  assert.throws(() => addStance(row('june', 'soon'), p), /date/);
  assert.throws(() => addStance({ ...row('june', '2026-12-26'), source: '' }, p), /source/);
  assert.equal(readRows(p).length, 1);
});
test('an edited, removed or garbled row breaks the chain: no stances rather than a guess', () => {
  const build = () => { const p = fresh(); addStance(row('may', '2026-12-20', DEF), p); addStance(row('june', '2026-12-21'), p); addStance(row('may', '2026-12-22'), p); return p; };
  const lines = (p) => readFileSync(p, 'utf-8').trim().split('\n');
  for (const damage of [
    (p) => writeFileSync(p, lines(p).map((l, i) => (i === 1 ? l.replace('"june"', '"may"') : l)).join('\n')),
    (p) => writeFileSync(p, lines(p).filter((_, i) => i !== 1).join('\n')),
    (p) => appendFileSync(p, 'not json\n'),
  ]) { const p = build(); assert.equal(currentStances(p).size, 1); damage(p); assert.equal(currentStances(p).size, 0); }
});
test('the model can only name listed positions; anything else is unreadable, not a pass', async () => {
  const stances = new Map([['launch', { ...DEF, key: 'launch', value: 'june', by: 'Will', at: '2026-12-26' }]]);
  assert.deepEqual(parseStances('NONE', stances), []);
  assert.deepEqual(parseStances('launch=may', stances), [{ key: 'launch', value: 'may' }]);
  assert.equal(parseStances('launch=july\nother=may', stances), null);
  assert.equal(parseStances('launch=constructor', stances), null);
  const run = (ask) => checkStances({ draft: 'd', asked: 'q', stances, ask });
  assert.equal((await run(async () => 'launch=may')).conflicts.length, 1);
  assert.equal((await run(async () => 'launch=june')).conflicts.length, 0);
  assert.equal((await run(async () => { throw new Error('down'); })).checked, false);
  assert.match(stanceRules(stances), /DECIDED by Will \(2026-12-26\): The launch is in June\./);
});
test('every real reply is translated, whatever words it uses; small talk is not', () => {
  assert.ok(worthTranslating('Before anybody new gets counted, they put a little money on the table.'));
  assert.ok(worthTranslating('Yes.', 'so everybody has to put money down before they join, correct?'));
  assert.ok(!worthTranslating('Good morning!', 'gm'));
});

test('checkReply: a clash found by code never goes out, whatever the reviewer says', async () => {
  const { checkReply } = await import('../src/positions.js');
  const stances = new Map([['launch', { ...DEF, key: 'launch', value: 'june', by: 'Will', at: '2026-12-26' }]]);
  const draft = 'Bring a coat, because it happens while the flowers are out.';
  const run = (translate, ask) => checkReply({ draft, asked: '', stances, translate, ask });
  for (const ask of [async () => 'SEND', async () => 'garbage', async () => { throw new Error('down'); }]) {
    const r = await run(async () => 'launch=may', ask);
    assert.deepEqual([r.action, r.reply, r.conflicts], ['rewrite', 'The launch is in June.', ['launch']]);
  }
  assert.equal((await run(async () => 'NONE', async () => 'SEND')).action, 'send');
  let n = 0; // a misreading that does not repeat, on a reply the reviewer passes, goes out unchanged
  assert.deepEqual(await run(async () => (n++ ? 'NONE' : 'launch=may'), async () => 'SEND'), { action: 'send', reply: draft, core: true, conflicts: [] });
  assert.equal((await run(async () => { throw new Error('down'); }, async () => 'SEND')).action, 'pass');
});
