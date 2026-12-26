// Read or add a stance (src/stances.js). Used by Will's session, never by the bot.
//   node scripts/stance.mjs                      show what is held now
//   node scripts/stance.mjs log <key>            every value the key has had
//   node scripts/stance.mjs set <key> <value> --at <when it was said> --by <who> --source <where> [--question q --options '{"a":"..."}']
import { parseArgs } from 'util';
import { addStance, currentStances, readRows } from '../src/stances.js';
const { values: o, positionals: [cmd, key, value] } = parseArgs({ allowPositionals: true, options: { at: { type: 'string' }, by: { type: 'string' }, source: { type: 'string' }, question: { type: 'string' }, options: { type: 'string' } } });
const show = (r) => console.log(`${r.key} = ${r.value}  (${r.by}, said ${r.at}; ${r.source})`);
if (cmd === 'set') {
  const held = addStance({ key, value, at: o.at, by: o.by, source: o.source, ...(o.options ? { question: o.question, options: JSON.parse(o.options) } : {}) });
  show(held);
  if (held.value !== value) console.log(`Recorded as history: a newer statement (${held.at}) already holds ${held.value}.`);
} else if (cmd === 'log') readRows().filter((r) => r.key === key).forEach(show);
else { readRows(); [...currentStances().values()].forEach(show); }
