import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply, normalizeConfig } from '../lib/index.js';
import { makeRouter, retryDelay, taskOf } from '../lib/router.js';

const route = (provider, model, extra = {}) => ({ provider, model, freeTier: true, ...extra });
const config = chain => normalizeConfig({ chain, statePath: join(mkdtempSync(join(tmpdir(), 'free-subagents-')), 'state.json') });
const collect = async x => { const out = []; for await (const v of x) out.push(v); return out; };
function engine(chain, behavior = {}, metadata = {}, extraCfg = {}) {
  const cfg = normalizeConfig({ chain, statePath: join(mkdtempSync(join(tmpdir(), 'free-subagents-')), 'state.json'), ...extraCfg }), calls = [];
  const ctx = { logger: { warn() {} }, llm: {
    resolveModelInfo: async (provider, model) => ({ provider, id: model, inputModalities: ['text'], context: { contextWindow: 200000 }, ...metadata[model] }),
    async *stream(options) {
      calls.push(options);
      const f = behavior[options.model];
      if (f) yield* f(options);
      else { yield { type: 'text-delta', index: 0, text: options.model }; yield { type: 'finish', reason: { kind: 'stop' } }; }
    },
  } };
  return { ...makeRouter(ctx, cfg), cfg, calls };
}
const prompt = text => ({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] });

test('task preferences outrank rotation, without reading the system prompt as a task', async () => {
  const x = engine([route('google', 'research', { tasks: { coding: 1, research: 9 } }), route('nvidia', 'coder', { tasks: { coding: 9, research: 1 } })]);
  await collect(x.adapter.stream(prompt('Debug this Python function')));
  assert.equal(x.calls[0].model, 'coder');
  assert.equal(taskOf({ messages: [{ role: 'system', content: [{ type: 'text', text: 'You are a coding agent' }] }, ...prompt('Research sources for a comparison').messages] }), 'research');
});

test('the task is read from the instruction, not from the injected context', () => {
  // The host injects these after the instruction. The skill catalogue alone
  // mentions code, coding, sources, simple and format, so reading it would
  // classify every child as a coding task.
  const injected = [
    { kind: 'agent-instructions', text: '<system-reminder>\nAgent instructions for this workspace.\n' },
    { kind: 'runtime-context', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.' },
    { kind: 'skill-catalog', text: '<system-reminder>\nA skill for every task: sophia-code for code review, a pull request workflow, a repository guide, sources and citations, simple formats.' },
    { kind: 'time-context', text: 'Time sampled while preparing turn 1, step 1: 2026-11-11T23:35:07+01:00[Europe/Brussels]' },
  ];
  // The host also appends its delivery instruction to the task, as a second
  // text block of the same message. It mentions transcripts and reasoning.
  const delivery = 'Your parent agent id is "session-1". Before you finish, send your result to that agent with send_message({...}). The parent shares your workspace but does not automatically receive your transcript, tool output, or reasoning.';
  const messages = instruction => [
    { role: 'user', content: [{ type: 'text', text: instruction }, { type: 'text', text: delivery }], source: { kind: 'user' } },
    ...injected.map(i => ({ role: 'user', content: [{ type: 'text', text: i.text }], source: { kind: i.kind } })),
  ];
  assert.equal(taskOf({ messages: messages('Reply with exactly one line: "R1". No tools.') }), 'general');
  assert.equal(taskOf({ messages: messages('Research sources for a comparison') }), 'research');
  assert.equal(taskOf({ messages: messages('Debug this code snippet mentally') }), 'coding');
});

test('the cursor rotates comparable routes so one free quota is not spent by every child', async () => {
  const x = engine([route('google', 'a'), route('nvidia', 'b')]);
  const seen = [];
  for (let i = 0; i < 4; i++) { await collect(x.adapter.stream(prompt('Debug this code'))); seen.push(x.calls.at(-1).model); }
  assert.deepEqual(seen, ['a', 'b', 'a', 'b']);
  assert.deepEqual([...new Set(x.calls.map(c => c.model))].sort(), ['a', 'b']);
});

test('a clearly weaker route never joins the rotation', async () => {
  const x = engine([route('google', 'weak', { tasks: { coding: 1 } }), route('nvidia', 'strong', { tasks: { coding: 9 } })]);
  for (let i = 0; i < 6; i++) await collect(x.adapter.stream(prompt('Debug this code')));
  assert.deepEqual([...new Set(x.calls.map(c => c.model))], ['strong']);
});

test('a route outside the rotation still serves as the fallback when the tier fails', async () => {
  const fail = async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'exhausted' } } }; };
  const x = engine([route('google', 'weak', { tasks: { coding: 1 } }), route('nvidia', 'strong', { tasks: { coding: 9 } })], { strong: fail });
  await collect(x.adapter.stream(prompt('Debug this code')));
  assert.deepEqual(x.calls.map(c => c.model), ['strong', 'weak']);
});

test('image and context limits exclude unsuitable routes before a provider call', async () => {
  const x = engine([route('google', 'text'), route('nvidia', 'small'), route('google', 'vision')], {}, { small: { inputModalities: ['text', 'image'], context: { contextWindow: 100 } }, vision: { inputModalities: ['text', 'image'] } });
  await collect(x.adapter.stream({ messages: [{ role: 'user', content: [{ type: 'image', data: 'hidden' }] }] }));
  assert.deepEqual(x.calls.map(c => c.model), ['vision']);
});

test('tool limits, output caps and provider reasoning remain route-specific', async () => {
  const x = engine([route('google', 'limited', { maxTools: 1 }), route('nvidia', 'fit', { maxOutputTokens: 2048 })]);
  await collect(x.adapter.stream({ messages: [], tools: [{ name: 'a' }, { name: 'b' }], maxTokens: 500000, reasoningEffort: 'max' }));
  assert.equal(x.calls[0].model, 'fit'); assert.equal(x.calls[0].maxTokens, 2048); assert.equal(x.calls[0].reasoningEffort, undefined);
});

test('measured first-token performance influences equally suitable quick routes', () => {
  const x = engine([route('google', 'slow'), route('nvidia', 'fast')]);
  x.ledger.stats['google/slow'] = { successes: 4, failures: 0, firstTokenMs: 15000 };
  x.ledger.stats['nvidia/fast'] = { successes: 4, failures: 0, firstTokenMs: 100 };
  assert.equal(x.ranked('quick')[0].model, 'fast');
});

test('exhaustion fails closed and stays exhausted after recreating the router', async () => {
  const chain = [route('google', 'a'), route('nvidia', 'b')];
  const fail = async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'exhausted' } } }; };
  const x = engine(chain, { a: fail, b: fail });
  await collect(x.adapter.stream({ messages: [] }));
  const count = x.calls.length;
  const result = await collect(x.adapter.stream({ messages: [] }));
  assert.equal(x.calls.length, count); assert.equal(result.at(-1).reason.failure.code, 'QUOTA');
  const y = engine(chain); Object.assign(y.ledger, { path: x.cfg.statePath }); y.ledger.load();
  await collect(y.adapter.stream({ messages: [] })); assert.equal(y.calls.length, 0);
});

test('an incomplete stream fails over instead of crashing or reporting success', async () => {
  const x = engine([route('google', 'a'), route('nvidia', 'b')], { a: async function* () {} });
  const out = await collect(x.adapter.stream({ messages: [] }));
  assert.deepEqual(x.calls.map(c => c.model), ['a', 'b']); assert.equal(out.at(-1).reason.kind, 'stop');
});

test('metadata-only prefixes from a failed route do not leak into another answer', async () => {
  const x = engine([route('google', 'a'), route('nvidia', 'b')], { a: async function* () { yield { type: 'block-start', index: 9, block: { type: 'text', text: '' } }; yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'retry' } } }; } });
  const out = await collect(x.adapter.stream({ messages: [] }));
  assert.equal(out.some(c => c.index === 9), false);
});

test('cancellation makes no provider calls and short reset hints are respected', async () => {
  const x = engine([route('google', 'a')]);
  const out = await collect(x.adapter.stream({ messages: [], signal: AbortSignal.abort() }));
  assert.equal(x.calls.length, 0); assert.equal(out.at(-1).reason.failure.code, 'ABORTED');
  assert.equal(retryDelay('Please retry in 51.2s.'), 51200);
  x.ledger.park(x.cfg.chain[0], { code: 'RATE_LIMIT', message: 'Please retry in 2s' }, x.cfg);
  assert.ok(x.ledger.entries['google/a'].until <= Date.now() + 2100);
});

test('paid, recursive and duplicate routes are rejected; local and other providers are accepted', () => {
  // OpenRouter free routes must end in :free even when marked freeTier.
  assert.throws(() => config([route('openrouter', 'paid-model')]), /:free/);
  // A route must still be explicitly approved as free-tier, and be well-formed.
  assert.throws(() => config([{ provider: 'google', model: 'a' }]), /approved/);
  assert.throws(() => config([route('google', 'a'), route('google', 'a')]), /duplicate/);
  assert.throws(() => config([{ provider: 'omlx-local', freeTier: true }]), /free provider\/model/);
  // Local and any-other free providers are valid free-pool routes with freeTier.
  const local = config([{ provider: 'omlx-local', model: 'mlx-community/Qwen3.8-27B-4bit', freeTier: true }]);
  assert.equal(local.chain[0].provider, 'omlx-local');
  const mm = config([{ provider: 'minimax', model: 'MiniMax-Text-01', freeTier: true }]);
  assert.equal(mm.chain[0].provider, 'minimax');
});

test('creation policy handles ordinary, resumed and Team children, leaves the parent alone and blocks later paid selection', async () => {
  const listeners = new Map(), selections = [], guards = new Map(), disposed = [];
  const agent = (id, child) => ({ id, session: { header: { origin: child ? 'subagent' : 'web', ...(child ? { parentSession: 'lead' } : {}) } }, model: { select: r => selections.push([id, r]) }, ctx: { on: (event, fn) => { guards.set(id, fn); return () => disposed.push(id); } } });
  const parent = agent('lead'), resumed = agent('resumed', true);
  const ctx = { llm: { registerAdapter() {} }, agents: { list: () => [parent, resumed] }, logger: { info() {}, warn() {} }, on: (event, fn) => listeners.set(event, fn), get() {}, effect: fn => { const d = fn(); assert.equal(typeof d, 'function'); } };
  apply(ctx, { chain: [route('google', 'a')], statePath: config([route('google', 'a')]).statePath });
  const ordinary = agent('ordinary', true), team = agent('team', true);
  listeners.get('agent/created')({ agent: ordinary }); listeners.get('agent/created')({ agent: team }); listeners.get('agent/created')({ agent: ordinary });
  assert.deepEqual(selections.map(s => s[0]), ['resumed', 'ordinary', 'team']);
  assert.ok(selections.every(([, s]) => s.provider === 'free-auto' && s.model === 'auto'));
  await assert.rejects(() => guards.get('team')({}, async () => ({ provider: 'minimax', model: 'paid' })), /blocked/);
  const proposal = Object.freeze({ provider: 'free-auto', model: 'auto', maxTokens: 512000 });
  const selected = await guards.get('ordinary')({}, async () => proposal);
  assert.equal(selected.maxTokens, 8192); assert.equal(proposal.maxTokens, 512000);
  assert.equal(guards.has('lead'), false);
});

test('a delegated child without a parent session still routes to the free pool', async () => {
  const listeners = new Map(), selections = [], guards = new Map();
  const orphan = { id: 'orphan', session: { header: { origin: 'subagent' } }, model: { select: r => selections.push(['orphan', r]) }, ctx: { on: (event, fn) => { guards.set('orphan', fn); return () => {}; } } };
  const ctx = { llm: { registerAdapter() {} }, agents: { list: () => [orphan] }, logger: { info() {}, warn() {} }, on: (event, fn) => listeners.set(event, fn), get() {}, effect: fn => fn() };
  apply(ctx, { chain: [route('google', 'a')], statePath: config([route('google', 'a')]).statePath });
  assert.deepEqual(selections.map(s => s[0]), ['orphan']);
  assert.ok(selections.every(([, s]) => s.provider === 'free-auto' && s.model === 'auto'));
});

test('shared profiles merge persistent cooldowns without overwriting another provider', async () => {
  const x = engine([route('google', 'a'), route('nvidia', 'b')]);
  writeFileSync(x.cfg.statePath, JSON.stringify({ entries: { 'nvidia/b': { until: Date.now() + 60000, code: 'QUOTA' } } }));
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'quota' }, x.cfg);
  const entries = JSON.parse(readFileSync(x.cfg.statePath)).entries;
  assert.ok(entries['google/a']); assert.ok(entries['nvidia/b']);
});

test('a route may set its own reasoning effort, and an unsupported one skips the route', async () => {
  const thinking = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
  const x = engine(
    [route('google', 'thinker', { reasoningEffort: 'high' }), route('nvidia', 'plain', { reasoningEffort: 'high' })],
    {},
    { thinker: thinking },
  );
  await collect(x.adapter.stream(prompt('Reason about this trade-off')));
  assert.equal(x.calls[0].model, 'thinker');
  assert.equal(x.calls[0].reasoningEffort, 'high');
  assert.equal(x.calls.length, 1, 'the model without that level is skipped, not called');
});

test('the parent reasoning effort never leaks into a route without one', async () => {
  const x = engine([route('google', 'plain')]);
  await collect(x.adapter.stream({ ...prompt('Summarize this'), reasoningEffort: 'max' }));
  assert.equal(x.calls[0].reasoningEffort, undefined);
});

test('a paid fallback armed but with no free routes available still answers', async () => {
  const x = engine([route('google', 'free')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid', label: 'Paid' } });
  // Park the only free route so no candidate is eligible.
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  const out = await collect(x.adapter.stream(prompt('Say hi')));
  assert.deepEqual(x.calls.map(c => c.model), ['paid']);
  assert.equal(out.at(-1).reason.kind, 'stop');
});

test('the paid fallback is NOT used when fallback is disabled (fail closed)', async () => {
  const x = engine([route('google', 'free')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  const out = await collect(x.adapter.stream(prompt('Say hi')));
  assert.deepEqual(x.calls.map(c => c.model), []);
  assert.equal(out.at(-1).reason.failure.code, 'QUOTA');
  assert.match(out.at(-1).reason.failure.message, /No paid fallback/);
});

test('the paid fallback runs only after every free route has failed', async () => {
  const fail = async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'exhausted' } } }; };
  const x = engine([route('google', 'a'), route('nvidia', 'b')], { a: fail, b: fail }, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid' } });
  const out = await collect(x.adapter.stream(prompt('Do it')));
  assert.deepEqual(x.calls.map(c => c.model), ['a', 'b', 'paid']);
  assert.equal(out.at(-1).reason.kind, 'stop');
});

test('the paid fallback is not reached when a free route succeeds first', async () => {
  const x = engine([route('google', 'a')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid' } });
  await collect(x.adapter.stream(prompt('Do it')));
  assert.deepEqual(x.calls.map(c => c.model), ['a']);
});

test('fallback attempts are recorded under a namespaced ledger key and capped separately', async () => {
  const x = engine([route('google', 'a')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid', maxOutputTokens: 2048 } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  await collect(x.adapter.stream({ ...prompt('Do it'), maxTokens: 999999 }));
  const fbCall = x.calls.find(c => c.model === 'paid');
  assert.equal(fbCall.maxTokens, 2048);
  assert.ok(x.ledger.stats['fallback/minimax/paid']);
  assert.equal(x.ledger.stats['minimax/paid'], undefined, 'the fallback must not appear as a free route');
});

test('a failed paid fallback surfaces its error and trims the request', async () => {
  const failPaid = async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'paid provider down' } } }; };
  const x = engine([route('google', 'a')], { paid: failPaid }, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid' } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  const out = await collect(x.adapter.stream(prompt('Do it')));
  assert.deepEqual(x.calls.map(c => c.model), ['paid']);
  assert.equal(out.at(-1).reason.failure.code, 'SERVER');
  assert.ok(x.ledger.entries['fallback/minimax/paid'], 'a failed fallback is parked under its own namespace');
});

test('MiniMax Token Plan rate limit (error 2062) is classified as PLAN_QUOTA and parks the fallback', async () => {
  const failPlan = async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 2062, message: 'Token Plan rate limit reached: Upgrade your Token Plan or switch to pay-as-you-go API usage. (2062)' } } }; };
  const x = engine([route('google', 'a')], { 'MiniMax-M3.1-Flash': failPlan }, { 'MiniMax-M3.1-Flash': { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'MiniMax-M3.1-Flash' } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  const out = await collect(x.adapter.stream(prompt('Do it')));
  assert.deepEqual(x.calls.map(c => c.model), ['MiniMax-M3.1-Flash']);
  assert.equal(out.at(-1).reason.failure.code, 'PLAN_QUOTA');
  assert.ok(x.ledger.entries['fallback/minimax/MiniMax-M3.1-Flash'], 'MiniMax Token Plan exhaustion parks the fallback');
});

test('MiniMax Token Plan rate limit by message pattern also parks the fallback', async () => {
  const failPlan = async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'Token Plan rate limit reached: Upgrade your Token Plan (2062)' } } }; };
  const x = engine([route('google', 'a')], { 'MiniMax-M3.1-Flash': failPlan }, { 'MiniMax-M3.1-Flash': { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'MiniMax-M3.1-Flash' } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  const out = await collect(x.adapter.stream(prompt('Do it')));
  assert.equal(out.at(-1).reason.failure.code, 'PLAN_QUOTA');
  assert.ok(x.ledger.entries['fallback/minimax/MiniMax-M3.1-Flash']);
});

test('the paid fallback applies its own reasoning level to the request', async () => {
  const x = engine([route('google', 'a')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid', reasoningEffort: 'high' } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  await collect(x.adapter.stream(prompt('Do it')));
  assert.equal(x.calls.at(-1).model, 'paid');
  assert.equal(x.calls.at(-1).reasoningEffort, 'high', 'the fallback sends its own reasoning level');
});

test('a paid fallback that cannot use its reasoning level fails instead of calling the model', async () => {
  const x = engine([route('google', 'a')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 }, reasoning: { efforts: [{ id: 'low' }] } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid', reasoningEffort: 'high' } });
  x.ledger.park(x.cfg.chain[0], { code: 'QUOTA', message: 'exhausted' }, x.cfg);
  const out = await collect(x.adapter.stream(prompt('Do it')));
  assert.equal(x.calls.length, 0, 'an unusable reasoning level must not reach the provider');
  assert.equal(out.at(-1).reason.failure.code, 'NO_SUITABLE_FREE_ROUTE');
  assert.match(out.at(-1).reason.failure.message, /reasoning effort high/);
});

test('an armed paid fallback is also an escape hatch when no free routes exist', async () => {
  const x = engine([route('google', 'a')], {}, { paid: { inputModalities: ['text'], context: { contextWindow: 100000 } } }, { fallback: { enabled: true, provider: 'minimax', model: 'paid' } });
  // Force an empty pool: disable the only route but keep the paid fallback.
  x.cfg.chain[0].enabled = false;
  const out = await collect(x.adapter.stream(prompt('Do it')));
  assert.deepEqual(x.calls.map(c => c.model), ['paid']);
  assert.equal(out.at(-1).reason.kind, 'stop');
});

test('a local model provider is a first-class free route and is dispatched', async () => {
  const x = engine([{ provider: 'omlx-local', model: 'mlx-community/Qwen3.8-27B-4bit', freeTier: true, tasks: { general: 8 } }], {}, { 'mlx-community/Qwen3.8-27B-4bit': { inputModalities: ['text'], context: { contextWindow: 32000 } } });
  await collect(x.adapter.stream(prompt('Say hi')));
  assert.deepEqual(x.calls.map(c => c.model), ['mlx-community/Qwen3.8-27B-4bit']);
  assert.equal(x.calls[0].provider, 'omlx-local');
  assert.equal(x.calls[0].reasoningEffort, undefined);
});


test('a tool-calls finish is terminal: one route is called and its tool-call answer is relayed once', async () => {
  const toolCall = async function* () {
    yield { type: 'text-delta', index: 0, text: 'checking files' };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  };
  const x = engine([route('google', 'a'), route('nvidia', 'b'), route('openrouter', 'c:free')], { a: toolCall, b: toolCall, 'c:free': toolCall });
  const out = await collect(x.adapter.stream(prompt('Fix this bug in the code')));
  assert.deepEqual(x.calls.map(c => c.model), ['a'], 'the first tool-call answer ends the request');
  const finishes = out.filter(c => c.type === 'finish');
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].reason.kind, 'tool-calls');
  assert.equal(out.at(-1).reason?.failure, undefined, 'no NO_SUITABLE_FREE_ROUTE after a successful tool-call finish');
});

test('the provider retry policy declares retryableCodes so dsh-llm-retry can evaluate it', async () => {
  const x = engine([route('google', 'a')]);
  const policy = x.adapter.providerRetryPolicy();
  assert.equal(policy.mode, 'normal');
  assert.equal(policy.maxRetries, 0);
  assert.ok(Array.isArray(policy.retryableCodes), 'retryableCodes is required by dsh-llm-retry');
  assert.equal(policy.retryableCodes.includes('QUOTA'), false);
});
