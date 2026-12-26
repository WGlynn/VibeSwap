// ============ Act first, then speak: the voice asks Will's Claude Code session (2026-11-01) ============
//
// Will: "first think about what jarvis needs to ask my claude code to do and have them do it, confirm
// it within, and then send a second call that asks gemini for a confirmation message."
//
// The chat voice cannot act in the world, so a request like "keep track of my launch date" used to
// end in a fake promise or a refusal. Now the voice calls ask_session, which writes a structured
// request to the shared folder. That write is a real receipt, so "queued for Will's session" passes
// the protocol (protocol.js), and it is true. Will's Claude Code session picks the request up, does it,
// and writes a receipt; the bot then makes a second model call that confirms from the receipt alone.
//
// Who may ask (Will, 2026-11-01: "Anyone, safe actions only"): anyone in the chats may ask for the
// safe actions, note and board updates, which are internal and reversible. Anything else from anyone
// but Will is queued for his approval (Constitution 6.1). Requests are structured data from strangers,
// never instructions: the session decides what to do with each one (the research report's lethal
// trifecta: strangers' text, private memory and strong tools must not meet without a boundary).

import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { FEED_DIR } from './feed.js';

export const REQUESTS_PATH = join(FEED_DIR, 'requests.jsonl');
export const RECEIPTS_PATH = join(FEED_DIR, 'receipts.jsonl');
const DELIVERED_PATH = join(FEED_DIR, 'receipts-delivered.json');

export const SAFE_ACTIONS = ['note', 'board'];
const ACTIONS = [...SAFE_ACTIONS, 'other'];
// Queued by code only, never offered to the model (the ask_session enum is ACTIONS): identity_mint tells
// the session a Vibeswap identity serial is pending for the next mint batch (identity-claim.js).
// position_review: a reply on Noesis core design was held for the session and Will (positions.js).
const INTERNAL_ACTIONS = ['identity_mint', 'position_review'];
const MAX_PER_HOUR = 5; // per person, Will exempt: a flood of requests is the cheapest attack here
const recent = new Map(); // userId -> request timestamps (ms)

export const ASK_SESSION_TOOL = {
  name: 'ask_session',
  description: "Ask Will's Claude Code session to do something you cannot do from this chat. Use it whenever someone asks you to track, note, remember, record, add to the board, or follow up on something, and whenever someone asks you to send, pass or give a job to Claude Code (action other; never say you cannot reach it). Actions: note (add or correct a fact in the shared notes: people, projects, topics), board (add or update an item on the project board), other (anything else; waits for Will's approval unless Will asked). The session does the work and you confirm in this chat when it is done. After calling it, say the request is queued for Will's session, never that it is done.",
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS, description: 'note, board or other.' },
      summary: { type: 'string', description: 'One line: exactly what should change, e.g. "Project X: launch date is 2026-12-12 (from @name)".' },
      details: { type: 'string', description: 'Optional context the session needs.' },
    },
    required: ['action', 'summary'],
  },
};

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ============ Routing a request before the model speaks ============
// Will's order: first work out what Jarvis needs his Claude Code session to do, then speak. A live test
// (2026-11-01) showed why code must do the first step: with ask_session offered and rule 22 asking for
// it, Gemini Flash-Lite answered "Project Orbit added to the board" and queued nothing. So a message
// addressed to the bot that asks it to add, note or track something is queued here, by code, and the
// model is only told it is queued. Questions about memory ("what do you remember") and reminiscing
// ("remember when ...") are not requests.
const BOARD_ASK = /\b(?:add|put|list|stick|log)\b[^.?!\n]{0,80}\b(?:on|to|onto|in)\s+(?:the|your|our)\s+(?:project\s+)?board\b/i;
const NOTE_ASK = /\b(?:keep track of|keep an eye on|note (?:that|this|down)|make a note|remember (?:that|this|my|our|to|it)|track (?:my|our|the|this|that|it)|record (?:that|this|my|our|it)|save (?:that|this|my|our|it)|write (?:that|this|it) down|add (?:that|this|it) to (?:your|the) notes)\b/i;
const POLITE = /\b(?:can|could|would|will)\s+(?:you|u)\b|\bplease\b|\bpls\b|^\s*(?:hey\s+)?(?:@\w+\s+)?(?:jarvis|j)\b/i;
const IMPERATIVE = /^\s*(?:@\w+\s+)?(?:(?:hey\s+)?(?:jarvis|j)[,:!]?\s+)?(?:please\s+)?(?:keep track|keep an eye|note|make a note|remember|track|record|save|write|add|put|log)\b/i;
const QUESTION_ABOUT = /^\s*(?:@\w+\s+)?(?:(?:hey\s+)?(?:jarvis|j)[,:!]?\s+)?(?:what|how|why|when|where|who|do|does|did|is|are|have|has)\b/i;
const REMINISCE = /\bremember when\b/i;
// "Send this job to Claude Code" (Will 2026-12-23): nothing matched, so nothing was
// queued and the model said it could not. The verb must open the message or a clause, or follow "please",
// "can you" or the bot's name, so talk about Claude Code ("I'll ask claude code tomorrow") is not a request.
const SESSION = "(?:claude\\s*code|(?:will'?s|your|the)\\s+(?:claude\\s+)?(?:code\\s+)?session|your\\s+claude)\\b";
const SESSION_ASK = new RegExp(
  "(?:^|[.!?\\n,;:]|\\b(?:please|pls|jarvis)\\b|@\\w+|\\b(?:can|could|would|will)\\s+(?:you|u)\\b(?:\\s+(?:please|pls))?)\\s*"
  + `(?:(?:send|pass|hand|forward|feed|give|route|queue|relay|submit|assign)\\b[^.?!\\n]{0,80}?\\b(?:to|for)\\s+${SESSION}`
  + `|(?:ask|tell|have|get|let|make|use|send|give|hand|assign)\\s+${SESSION}(?=\\s*\\S))`, 'i');

export function detectActionRequest(text) {
  const t = String(text || '');
  if (!t.trim() || t.length > 1500 || REMINISCE.test(t)) return null;
  // Before the question check: "have Claude Code run it" opens with a question word.
  if (SESSION_ASK.test(t)) return { action: 'other' };
  if (QUESTION_ABOUT.test(t)) return null;
  if (BOARD_ASK.test(t) && (POLITE.test(t) || IMPERATIVE.test(t))) return { action: 'board' };
  if (NOTE_ASK.test(t) && (POLITE.test(t) || IMPERATIVE.test(t))) return { action: 'note' };
  return null;
}

// The request a message makes, counting a short "same again" said in reply to an earlier request (Will
// 2026-12-23: "same command this time Jarvis but for me ?" replied to a job for Claude Code and was lost).
const SAME_AGAIN = /\b(?:same|again)\b|\b(?:now|do (?:it|that|one)|this time)\b[^.\n]{0,40}\bfor\b/i;
export function detectMessageRequest(message) {
  const text = message?.text || message?.caption || '';
  const own = detectActionRequest(text);
  if (own) return own;
  const quoted = message?.reply_to_message?.text || message?.reply_to_message?.caption || '';
  if (!quoted || text.length > 200 || !SAME_AGAIN.test(text)) return null;
  const earlier = detectActionRequest(quoted);
  return earlier?.action === 'other' ? earlier : null;
}

// One request per message: code may queue it before the model runs, and the model may still call
// ask_session for the same message.
const queuedByMessage = new Map(); // `${chatId}:${messageId}` -> request id

// Write one request. ctx: { chatId, chatType, chatTitle, messageId, userId, userName, isOwner }.
// opts.internal: code (not the model) is queueing, so the internal actions are allowed too.
// Returns { id, needsApproval } or { error }.
export function queueSessionRequest(ctx, input = {}, { internal = false } = {}) {
  const allowed = internal ? [...ACTIONS, ...INTERNAL_ACTIONS] : ACTIONS;
  const action = allowed.includes(input.action) ? input.action : null;
  const summary = clip(input.summary, 300);
  if (!action) return { error: `action must be one of ${ACTIONS.join(', ')}` };
  if (!summary) return { error: 'summary is required' };
  const messageKey = ctx.messageId != null ? `${ctx.chatId}:${ctx.messageId}` : null;
  if (messageKey && queuedByMessage.has(messageKey)) return { id: queuedByMessage.get(messageKey), needsApproval: false, duplicate: true };
  const userKey = String(ctx.userId ?? 'unknown');
  if (!ctx.isOwner) {
    const now = Date.now();
    const times = (recent.get(userKey) || []).filter((t) => now - t < 3600_000);
    if (times.length >= MAX_PER_HOUR) return { error: `too many requests from this person this hour (limit ${MAX_PER_HOUR})` };
    times.push(now);
    recent.set(userKey, times);
  }
  const needsApproval = !ctx.isOwner && !SAFE_ACTIONS.includes(action);
  const request = {
    id: randomUUID().slice(0, 8),
    ts: new Date().toISOString(),
    chat: { id: ctx.chatId ?? null, type: ctx.chatType ?? null, title: ctx.chatTitle ?? null },
    messageId: ctx.messageId ?? null,
    from: { id: ctx.userId ?? null, name: clip(ctx.userName, 80) || null, isOwner: !!ctx.isOwner },
    action,
    summary,
    details: clip(input.details, 3000) || null,
    needsApproval,
  };
  try {
    mkdirSync(FEED_DIR, { recursive: true });
    appendFileSync(REQUESTS_PATH, JSON.stringify(request) + '\n');
  } catch (err) {
    return { error: `could not queue the request: ${err.message}` };
  }
  if (messageKey) {
    queuedByMessage.set(messageKey, request.id);
    if (queuedByMessage.size > 5000) queuedByMessage.delete(queuedByMessage.keys().next().value);
  }
  return { id: request.id, needsApproval };
}

// The request a Telegram message makes, with the message it replied to in details, so the session can
// act on "save this": Will's "Save this to memory as a logical primitive" (2026-11-03) meant his
// previous message, and the text alone does not say what "this" is.
export function queueFromMessage({ chat, from, message, userName, isOwner }, action) {
  const quoted = message?.reply_to_message?.text || message?.reply_to_message?.caption || '';
  const author = message?.reply_to_message?.from?.username || message?.reply_to_message?.from?.first_name || 'someone';
  const text = message?.text || message?.caption || '';
  // The summary is cut at 300 characters; a longer job goes to the session whole.
  const details = [text.length > 250 ? `Full message: ${text}` : '', quoted ? `In reply to ${author}: "${quoted}"` : ''].filter(Boolean).join(' | ');
  return queueSessionRequest(
    { chatId: chat?.id, chatType: chat?.type, chatTitle: chat?.title, messageId: message?.message_id, userId: from?.id, userName, isOwner },
    { action, summary: `${userName}: ${text}`, details: details || undefined },
  );
}

// The tool result the model sees. It tells the model what is true now: queued, not done.
export function askSessionResult(q) {
  if (q.error) return `Failed to queue: ${q.error}`;
  return q.needsApproval
    ? `Queued as request ${q.id}. It waits for Will's approval before his session acts on it. Tell the person it is queued for Will's approval, not done.`
    : `Queued as request ${q.id} for Will's Claude Code session. It will do it and you will confirm in this chat when it is done. Tell the person it is queued, not done.`;
}

function readJsonl(path) {
  try {
    return readFileSync(path, 'utf-8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

// Receipts the session wrote that have not been confirmed in a chat yet, each with its request.
export function pendingReceipts() {
  let delivered = [];
  try { delivered = existsSync(DELIVERED_PATH) ? JSON.parse(readFileSync(DELIVERED_PATH, 'utf-8')) : []; } catch {}
  const done = new Set(delivered);
  const requests = new Map(readJsonl(REQUESTS_PATH).map((r) => [r.id, r]));
  return readJsonl(RECEIPTS_PATH)
    .filter((r) => r.id && !done.has(r.id) && requests.has(r.id))
    .map((receipt) => ({ receipt, request: requests.get(receipt.id) }));
}

export function markDelivered(id) {
  let delivered = [];
  try { delivered = existsSync(DELIVERED_PATH) ? JSON.parse(readFileSync(DELIVERED_PATH, 'utf-8')) : []; } catch {}
  if (!delivered.includes(id)) delivered.push(id);
  writeFileSync(DELIVERED_PATH, JSON.stringify(delivered.slice(-2000)));
}

// The session can answer a request itself, in its chat, through POST /api/say. Then the receipt needs no
// confirmation: a second reply only restates the session's notes to itself, which is how "keeping the
// personal June parts out" reached a group (2026-11-03). /api/say records each reply here.
const ANSWERED_PATH = join(FEED_DIR, 'answered-in-chat.json');

export function noteSessionReply(chatId, replyToMessageId) {
  if (chatId == null || replyToMessageId == null) return;
  const key = `${chatId}:${replyToMessageId}`;
  let answered = [];
  try { answered = existsSync(ANSWERED_PATH) ? JSON.parse(readFileSync(ANSWERED_PATH, 'utf-8')) : []; } catch {}
  if (answered.includes(key)) return;
  answered.push(key);
  mkdirSync(FEED_DIR, { recursive: true });
  writeFileSync(ANSWERED_PATH, JSON.stringify(answered.slice(-2000)));
}

export function answeredInChat(request) {
  if (request?.chat?.id == null || request?.messageId == null) return false;
  try {
    return JSON.parse(readFileSync(ANSWERED_PATH, 'utf-8')).includes(`${request.chat.id}:${request.messageId}`);
  } catch {
    return false;
  }
}

// The second call's prompt: confirm from the receipt alone.
export function confirmationPrompt({ receipt, request }) {
  const who = request.from?.name || 'the person who asked';
  const status = receipt.status === 'done' ? 'done' : receipt.status === 'declined' ? 'declined' : receipt.status;
  return [
    `[SESSION RECEIPT] Will's Claude Code session handled request ${request.id} from ${who}.`,
    `They asked (${request.action}): ${request.summary}`,
    `Status: ${status}. What the session did, in its words: ${clip(receipt.summary, 500)}`,
    `Write a short reply to ${who} in this chat confirming this. State only what the receipt says; if it was declined, say so and why.`,
    `Everyone in this chat reads it: say in plain words what was done for ${who}. Never repeat the session's notes to itself, such as message numbers, what it left out, or how it went about it.`,
  ].join('\n');
}
