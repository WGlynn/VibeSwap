// ============ Claude as a capped backup: mocked, no real API calls ============
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'jarvis-claude-backup-'));
const SPEND = join(dir, 'spend.json');
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY', 'CEREBRAS_API_KEY', 'OPENROUTER_API_KEY',
  'MISTRAL_API_KEY', 'TOGETHER_API_KEY', 'SAMBANOVA_API_KEY', 'FIREWORKS_API_KEY', 'NOVITA_API_KEY', 'OLLAMA_URL', 'GEMINI_API_KEYS', 'CLAUDE_BACKUP_MODEL']) process.env[k] = '';
Object.assign(process.env, {
  LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'fake-gemini-key', GEMINI_MODEL: 'g-main', GEMINI_FALLBACK_MODELS: '',
  GROQ_API_KEY: 'fake-groq-key', GROQ_MODEL: 'groq-test', CLAUDE_BACKUP_API_KEY: 'fake-claude-key',
  CLAUDE_SPEND_FILE: SPEND, CLAUDE_DAILY_USD: '1', LLM_CALL_LOG: join(dir, 'calls.jsonl'),
});

const calls = [];
let geminiOk, claudeReply;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const claudeOk = (over = {}) => () => json({
  id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'A complete answer written by Claude, long enough to pass the gate.' }],
  stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 100 }, ...over,
});
globalThis.fetch = async (url, init = {}) => {
  const host = new URL(String(url?.url || url)).hostname;
  const body = init.body ? JSON.parse(init.body) : null;
  if (host.includes('googleapis')) {
    calls.push({ to: 'gemini', body });
    return geminiOk
      ? json({ candidates: [{ content: { role: 'model', parts: [{ text: geminiOk }] }, finishReason: 'STOP' }], usageMetadata: {} })
      : json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'mock failure' } }, 403);
  }
  if (host === 'api.anthropic.com') { calls.push({ to: 'claude', body }); return claudeReply(body); }
  if (host.includes('groq')) {
    calls.push({ to: 'groq', body });
    return json({ choices: [{ message: { content: 'A complete answer written by the free overflow model, long enough.' }, finish_reason: 'stop' }], usage: {} });
  }
  throw new Error(`unexpected host ${host}`);
};

const llm = await import('../src/llm-provider.js');
const budget = await import('../src/claude-budget.js');
const today = new Date().toLocaleDateString('en-CA');
const spent = () => JSON.parse(readFileSync(SPEND, 'utf8')).usd;
const reset = ({ gemini = '', claude = claudeOk(), usd = 0 } = {}) => {
  llm.initProvider();
  calls.length = 0; geminiOk = gemini; claudeReply = claude;
  writeFileSync(SPEND, JSON.stringify({ day: today, usd, calls: 0 }));
};
const Q = 'tell me something about bridges please';
const TOOL = { name: 'look', description: 'd', input_schema: { type: 'object', properties: {} } };
const ask = (extra = {}, text = Q) => llm.llmChat({ max_tokens: 500, messages: [{ role: 'user', content: text }], ...extra });
const order = () => [...new Set(calls.map((c) => c.to))];

test('Gemini answers first on every route, and Claude is not called for quality', async () => {
  const texts = [Q, 'hi', 'analyze and explain why this mechanism design holds, step by step', 'write a python function that sorts a list', 'x'.repeat(600)];
  for (const [i, text] of texts.entries()) {
    reset({ gemini: i === 0 ? 'I am not sure.' : 'A full answer from Gemini that is long enough to be accepted as it is, with detail.' });
    await ask({}, text);
    await ask({ tools: [TOOL] }, text);
    assert.deepEqual(order(), ['gemini'], text.slice(0, 40));
  }
});

test('Gemini fails: Haiku 5.5 answers next, with no sampling settings, and the real cost is recorded', async () => {
  for (const extra of [{}, { tools: [TOOL] }, { model: 'g-main' }, { model: 'claude-sonnet-4-5-20250929' }]) {
    reset();
    const r = await ask({ temperature: 0.7, ...extra });
    assert.equal(r._provider, 'claude', JSON.stringify(extra));
    assert.deepEqual(order(), ['gemini', 'claude']);
    const { body } = calls.at(-1);
    assert.equal(body.model, 'claude-haiku-5-5');
    assert.ok(!('temperature' in body));
    assert.ok(Math.abs(spent() - (1000 * 0.10 + 100 * 0.50) / 1e6) < 1e-9);
  }
});

test('background work never reaches Claude; the position check goes to Opus first', async () => {
  reset();
  assert.equal((await ask({ _background: true, model: 'claude-haiku-4-5-20251001' }))._provider, 'groq');
  assert.ok(!order().includes('claude'));
  reset({ gemini: 'A full answer from Gemini that is long enough to be accepted.' });
  const r = await ask({ _background: true, _claudeModel: 'claude-opus-5-6' });
  assert.equal(r._model, 'claude-opus-5-6');
  assert.deepEqual(order(), ['claude']);
  assert.equal(calls[0].body.model, 'claude-opus-5-6');
  assert.ok(!('thinking' in calls[0].body));
});

test('cap reached: no request leaves for Claude, the free models answer, the breaker stays closed', async () => {
  reset({ usd: 0.9999 });
  assert.equal((await ask())._provider, 'groq');
  assert.deepEqual(order(), ['gemini', 'groq']);
  for (let i = 0; i < 12; i++) await ask(); // enough skips to trip the breaker if they counted as failures
  writeFileSync(SPEND, JSON.stringify({ day: today, usd: 0, calls: 0 }));
  assert.equal((await ask())._provider, 'claude');
  reset({ usd: 0.9999, gemini: 'A full answer from Gemini that is long enough to be accepted.' });
  assert.equal((await ask({ _background: true, _claudeModel: 'claude-opus-5-6' }))._provider, 'gemini');
});

test('an unusable spend file or a bad cap means no Claude; a new day starts at zero', async () => {
  reset();
  writeFileSync(SPEND, '{broken');
  assert.equal((await ask())._provider, 'groq');
  for (const bad of ['abc', '-1', '0']) { process.env.CLAUDE_DAILY_USD = bad; assert.equal(budget.dailyCapUsd(), 0); }
  process.env.CLAUDE_DAILY_USD = '1';
  writeFileSync(SPEND, JSON.stringify({ day: '2000-01-01', usd: 99, calls: 9 }));
  assert.equal(budget.spentToday(), 0);
});

test('concurrent calls cannot pass the cap together; a timeout stays counted; an API error does not', async () => {
  reset();
  const held = Array.from({ length: 10 }, () => budget.reserve(0.3)).filter(Boolean);
  assert.equal(held.length, 3);
  assert.ok(spent() <= 1);
  reset({ claude: () => { throw new Error('socket closed'); } });
  await ask();
  assert.ok(spent() > 0);
  reset({ claude: () => json({ type: 'error', error: { type: 'invalid_request_error', message: 'nope' } }, 400) });
  assert.equal((await ask())._provider, 'groq');
  assert.equal(spent(), 0);
});

test('a refusal or an empty reply moves on to the next model', async () => {
  reset({ claude: claudeOk({ stop_reason: 'refusal', content: [] }) });
  assert.equal((await ask())._provider, 'groq');
});

test('history from other providers is cleaned before Claude sees it', () => {
  const body = llm.claudeBody({
    system: 's', max_tokens: 10, messages: [
      { role: 'assistant', content: 'an opening line' },
      { role: 'user', content: [{ type: 'text', text: 'q', extra: 1 }, { type: 'text', text: '' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'tool_use', id: 'toolu_gemini_1', name: 'look', input: {}, signature: 'z' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gemini_1', content: 'ok', _x: 1 }] },
    ],
  }, 'claude-haiku-5-5');
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_gemini_1', name: 'look', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gemini_1', content: 'ok' }] },
  ]);
});

test('prices: Haiku long prompts, cached reads, and an unknown model at the dearest rate', () => {
  assert.equal(budget.costUsd('claude-haiku-5-5', { input_tokens: 1e5 }), 0.01);
  assert.equal(budget.costUsd('claude-haiku-5-5', { input_tokens: 2e5 }), 0.1);
  assert.equal(budget.costUsd('claude-opus-5-6', { cache_read_input_tokens: 1e6 }), 0.4);
  assert.equal(budget.costUsd('claude-future', { output_tokens: 1e6 }), 50);
  const body = { max_tokens: 500, messages: [{ role: 'user', content: Q }] };
  assert.ok(budget.estimateUsd('claude-haiku-5-5', body) > budget.costUsd('claude-haiku-5-5', { input_tokens: 12, output_tokens: 500 }));
});

test('no backup key: Claude is not registered at all', async () => {
  // Runs last: the pool is module state, so this uses a fresh copy of the module.
  process.env.CLAUDE_BACKUP_API_KEY = '';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-not-used-by-the-router';
  const fresh = await import('../src/llm-provider.js?nokey');
  fresh.initProvider();
  assert.ok(!fresh.getRouterStats().providers.includes('claude'));
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
