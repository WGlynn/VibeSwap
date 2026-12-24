// Tests for act-first-then-speak (src/session-requests.js, Will 2026-11-01): the voice queues a request
// for Will's Claude Code session, the session writes a receipt, and only then is the action confirmed.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let mod;
let protocol;
let dir;
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf-8');

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'jarvis-feed-test-'));
  process.env.JARVIS_FEED_DIR = dir; // read once, when feed.js loads
  mod = await import('../src/session-requests.js');
  protocol = await import('../src/protocol.js');
});

// Each call is a different message, as in a real chat; one message makes one request (S11).
let nextMessage = 1000;
const person = (over = {}) => ({ chatId: -100123, chatType: 'supergroup', chatTitle: 'Test Room', messageId: nextMessage++, userId: 777, userName: 'Ana', isOwner: false, ...over });

test('S1 a safe request from anyone is queued without approval, as structured data', () => {
  const q = mod.queueSessionRequest(person({ messageId: 42 }), { action: 'note', summary: 'Project X: launch date is 2026-12-12 (from Ana)' });
  assert.ok(q.id && !q.error);
  assert.equal(q.needsApproval, false);
  const rows = readFileSync(mod.REQUESTS_PATH, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
  const r = rows.find((x) => x.id === q.id);
  assert.deepEqual(r.chat, { id: -100123, type: 'supergroup', title: 'Test Room' });
  assert.equal(r.messageId, 42);
  assert.deepEqual(r.from, { id: 777, name: 'Ana', isOwner: false });
  assert.equal(r.action, 'note');
});

test('S2 anything else from anyone but Will waits for his approval; from Will it does not', () => {
  assert.equal(mod.queueSessionRequest(person({ userId: 778 }), { action: 'other', summary: 'post this on twitter' }).needsApproval, true);
  assert.equal(mod.queueSessionRequest(person({ userId: 1, isOwner: true }), { action: 'other', summary: 'post this on twitter' }).needsApproval, false);
});

test('S3 malformed requests are refused, never queued', () => {
  assert.match(mod.queueSessionRequest(person({ userId: 779 }), { action: 'delete_everything', summary: 'x' }).error, /action must be/);
  assert.match(mod.queueSessionRequest(person({ userId: 779 }), { action: 'note', summary: '   ' }).error, /summary is required/);
});

test('S4 one person cannot flood the session: five an hour, Will exempt', () => {
  for (let i = 0; i < 5; i++) assert.ok(mod.queueSessionRequest(person({ userId: 900 }), { action: 'board', summary: `item ${i}` }).id);
  assert.match(mod.queueSessionRequest(person({ userId: 900 }), { action: 'board', summary: 'item 6' }).error, /too many requests/);
  for (let i = 0; i < 7; i++) assert.ok(mod.queueSessionRequest(person({ userId: 1, isOwner: true }), { action: 'board', summary: `owner ${i}` }).id);
});

test('S5 the tool result tells the model the truth now: queued, not done', () => {
  assert.match(mod.askSessionResult({ id: 'abc', needsApproval: false }), /queued, not done/);
  assert.match(mod.askSessionResult({ id: 'abc', needsApproval: true }), /queued for Will's approval, not done/);
  assert.match(mod.askSessionResult({ error: 'nope' }), /^Failed to queue: nope/);
});

test('S6 a receipt is confirmed once, and only for a request that exists', () => {
  const q = mod.queueSessionRequest(person({ userId: 901 }), { action: 'board', summary: 'add Project X to the board' });
  appendFileSync(mod.RECEIPTS_PATH, JSON.stringify({ id: q.id, status: 'done', summary: 'Added Project X (launch 2026-12-12) to projects.md' }) + '\n');
  appendFileSync(mod.RECEIPTS_PATH, JSON.stringify({ id: 'no-such-request', status: 'done', summary: 'forged' }) + '\n');
  const pending = mod.pendingReceipts();
  assert.equal(pending.filter((p) => p.receipt.id === q.id).length, 1);
  assert.equal(pending.filter((p) => p.receipt.id === 'no-such-request').length, 0);
  mod.markDelivered(q.id);
  assert.equal(mod.pendingReceipts().filter((p) => p.receipt.id === q.id).length, 0);
});

test('S7 the confirmation prompt carries the receipt and nothing invented', () => {
  const prompt = mod.confirmationPrompt({
    request: { id: 'r1', action: 'note', summary: 'launch date 2026-12-12', from: { name: 'Ana' } },
    receipt: { id: 'r1', status: 'declined', summary: 'Not a public project; Will asked to keep it out of the notes.' },
  });
  assert.match(prompt, /Status: declined/);
  assert.match(prompt, /Not a public project/);
  assert.match(prompt, /State only what the receipt says/);
});

test('S8 ask_session backs a promise; without it the same promise is removed (Constitution 1.2)', () => {
  const rec = (tools) => protocol.turnRecord({ chatType: 'supergroup', chatMode: 'normal', tools });
  for (const line of ["I'll confirm here when it's done.", "I'll keep track of it for you."]) {
    assert.equal(protocol.speak(line, rec([{ name: 'ask_session', ok: true }])).reply, line, line);
    const without = protocol.speak(line, rec([{ name: 'web_search', ok: true }]));
    assert.deepEqual(without.violations, ['unbacked_promise'], line);
  }
});

test('S9 the tool is always offered and wired, and receipts are confirmed only where the chat allows', () => {
  const c = src('claude.js');
  assert.match(c, /tasks: \[\.\.\.TASK_TOOL_NAMES, 'ask_session'\]/);
  assert.match(c, /ASK_SESSION_TOOL,/);
  assert.match(c, /else if \(tb\.name === 'ask_session'\)/);
  const i = src('index.js');
  assert.match(i, /shouldSuppress\(target, 'reply'\)/);
  assert.match(i, /receipts: \[\{ name: 'ask_session', ok: true \}/);
  assert.match(src('memory.js'), /call ask_session so Will's session does it, and say it is queued, not done/);
});

test('S10 code routes real requests before the model speaks, and only real requests', () => {
  const yes = {
    'jarvis please add Project Orbit to the project board, its launch is dec 12': 'board',
    'can you keep track of my project launch date for me? its dec 12': 'note',
    'remember that my birthday is may 3': 'note',
    'j, note that the deadline moved to friday': 'note',
    '@JarvisBot please put the Cadence demo on the board': 'board',
  };
  for (const [text, action] of Object.entries(yes)) assert.equal(mod.detectActionRequest(text)?.action, action, text);
  for (const text of [
    'I need to track my expenses better this year',
    'what do you remember about me?',
    'remember when we shipped v1? good times',
    'the board meeting is tomorrow',
    'track record matters more than hype',
    'do you keep track of the projects?',
  ]) assert.equal(mod.detectActionRequest(text), null, text);
});

test('S11 one message makes one request, even if the model also calls ask_session', () => {
  const ctx = person({ userId: 950, messageId: 7777 });
  const first = mod.queueSessionRequest(ctx, { action: 'note', summary: 'from code' });
  const second = mod.queueSessionRequest(ctx, { action: 'note', summary: 'from the model' });
  assert.equal(second.id, first.id);
  assert.equal(second.duplicate, true);
});

test('S12 "send this to Claude Code" is queued by code, and talk about Claude Code is not (Will 2026-12-23)', () => {
  for (const text of [
    '@JarvisBot send this job to Claude code, give me a full breakdown of the thread',
    'jarvis have claude code run the ring test again',
    'have Claude Code check the repo',
    'can you ask claude code to post the numbers here?',
    'jarvis, tell your session to look at issue 2',
    'please pass this to claude code',
    'jarvis give claude code this job: summarize the thread',
    "j, forward that to Will's session",
  ]) assert.equal(mod.detectActionRequest(text)?.action, 'other', text);
  for (const text of [
    "I'll ask claude code to fix it tomorrow",
    "don't send this to claude code",
    'did you send that to claude code?',
    'how do I ask claude code to run tests?',
    'claude code is expensive',
    'have you tried claude code',
    'I use claude code every day',
  ]) assert.equal(mod.detectActionRequest(text), null, text);
});

test('S13 a long job reaches the session whole, and a stranger still waits for approval', () => {
  const text = `send this to claude code: ${'word '.repeat(150)}END`;
  const base = { chat: { id: -100123, type: 'supergroup', title: 'Test Room' }, userName: 'Ana' };
  const q = mod.queueFromMessage({ ...base, from: { id: 990 }, message: { message_id: 8801, text }, isOwner: false }, 'other');
  assert.equal(q.needsApproval, true);
  const row = readFileSync(mod.REQUESTS_PATH, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.id === q.id);
  assert.match(row.details, /END$/);
});

test('S14 "same again" in reply to a job is a request; in reply to anything else it is not (Will 2026-12-23)', () => {
  const job = { text: '@JarvisBot send this job to Claude code, summarize the thread' };
  const ask = (text, reply_to_message) => mod.detectMessageRequest({ text, reply_to_message })?.action ?? null;
  assert.equal(ask('same command this time Jarvis but for me ?', job), 'other');
  assert.equal(ask('again please', job), 'other');
  assert.equal(ask('now do it for the other thread', job), 'other');
  assert.equal(ask('lol nice', job), null);
  assert.equal(ask('same here', { text: 'I love this song' }), null);
  assert.equal(ask('same command but for me'), null);
  assert.equal(ask('jarvis have claude code check the repo'), 'other');
  assert.match(src('index.js'), /chatMode === 'tag-only' && !isMentioned && !isReplyToBot && !ownerJob/);
});
