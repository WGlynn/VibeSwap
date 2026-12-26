// ============ Claude Daily Cap ============
//
// Claude is the one paid model the bot can reach, and anyone in a group can cause a call, so
// every Claude request passes through reserve() first (llm-provider.js is the only caller).
// The estimated cost is written to disk before the request and corrected to the real cost after,
// so a crash or a timeout leaves the money counted. A spend file that cannot be read or written
// means no Claude call. The outer limit is the one set in the Claude Console.
//
// CLAUDE_DAILY_USD (default 1) · CLAUDE_SPEND_FILE (default ~/jarvis-bot-logs/claude-spend.json)

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

const spendFile = () => process.env.CLAUDE_SPEND_FILE || join(homedir(), 'jarvis-bot-logs', 'claude-spend.json');

// USD per million tokens, as of 2026-12-10. Haiku 5.5 costs more once a prompt passes 100K tokens.
const PRICES = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50, long: { in: 0.50, out: 2.50 } },
  'claude-sonnet-5-6': { in: 2, out: 10 },
  'claude-opus-5-6': { in: 4, out: 20 },
};
const UNKNOWN_PRICE = { in: 10, out: 50 }; // a model not listed is counted at the dearest rate
const LONG_PROMPT = 100_000;

export function dailyCapUsd() {
  const raw = process.env.CLAUDE_DAILY_USD;
  const cap = raw === undefined || raw.trim() === '' ? 1 : Number(raw);
  return Number.isFinite(cap) && cap > 0 ? cap : 0;
}

export function costUsd(model, usage = {}) {
  const fresh = usage.input_tokens || 0;
  const write = usage.cache_creation_input_tokens || 0;
  const read = usage.cache_read_input_tokens || 0;
  const base = PRICES[model] || UNKNOWN_PRICE;
  const p = base.long && fresh + write + read > LONG_PROMPT ? base.long : base;
  // A cache write is at most 2x input (1-hour); a read is at most 0.1x.
  return ((fresh + write * 2 + read * 0.1) * p.in + (usage.output_tokens || 0) * p.out) / 1e6;
}

// Meant to land above the real cost: 2.5 bytes a token, 5,000 tokens an image, 100,000 a document,
// all of it priced as a cache write when the request asks for caching, and the full output allowance.
export function estimateUsd(model, body) {
  let media = 0;
  const text = JSON.stringify([body.system, body.tools, body.messages], (_k, v) => {
    if (v?.type === 'image') { media += 5_000; return undefined; }
    if (v?.type === 'document') { media += 100_000; return undefined; }
    return v;
  }) || '';
  const tokens = Math.ceil(Buffer.byteLength(text) / 2.5) + media;
  const input = text.includes('"cache_control"') ? { cache_creation_input_tokens: tokens } : { input_tokens: tokens };
  return costUsd(model, { ...input, output_tokens: body.max_tokens || 0 });
}

const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, this PC's day

function load() {
  const file = spendFile();
  if (!existsSync(file)) return { day: today(), usd: 0, calls: 0 };
  const s = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof s.day !== 'string' || !Number.isFinite(s.usd) || s.usd < 0) throw new Error('spend file is malformed');
  return s.day === today() ? s : { day: today(), usd: 0, calls: 0 };
}

function save(state) {
  const file = spendFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(state));
  renameSync(`${file}.tmp`, file);
}

export function spentToday() {
  return load().usd;
}

/**
 * Set money aside for one request. Returns null when it does not fit under today's cap (or the
 * spend file is unusable), otherwise settle(actualUsd). Not calling settle keeps the estimate.
 */
export function reserve(usd) {
  let day;
  try {
    const s = load();
    if (!(s.usd + usd <= dailyCapUsd())) return null;
    day = s.day;
    save({ day, usd: s.usd + usd, calls: (s.calls || 0) + 1 });
  } catch (err) {
    console.error(`[claude-budget] no Claude calls, spend file unusable: ${err.message}`);
    return null;
  }
  return (actualUsd) => {
    try {
      const s = load();
      if (s.day === day) save({ ...s, usd: Math.max(0, s.usd - usd + actualUsd) });
    } catch (err) {
      console.error(`[claude-budget] could not settle a call, its estimate stays counted: ${err.message}`);
    }
  };
}
