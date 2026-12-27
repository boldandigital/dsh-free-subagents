/**
 * Sticky-routing behaviour, run with `node --test`.
 *
 * Sticky routing is opt-in (config.stickySessions). These tests pin the contract:
 * off is the old per-call rotation, on keeps one session on one route, a failure
 * or an ineligible step moves the pin, and different sessions still spread out.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeRouter } from '../lib/router.js';
import { normalizeConfig } from '../lib/config.js';

const route = (model, extra = {}) => ({
  provider: 'nvidia', model, freeTier: true, enabled: true,
  tasks: { general: 5 }, maxOutputTokens: 256, ...extra,
});

function fakeCtx(plan, calls) {
  return {
    logger: { warn() {} },
    llm: {
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: `${provider}/${model}`,
        inputModalities: model.includes('vision') ? ['text', 'image'] : ['text'],
        context: { contextWindow: 1000000 }, defaultMaxTokens: 256, reasoning: { efforts: [] },
      }),
      async *stream(options) {
        const id = `${options.provider}/${options.model}`;
        calls.push(id);
        const behaviour = plan[id];
        if (behaviour?.fail) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: behaviour.fail.code, message: behaviour.fail.message ?? behaviour.fail.code } } };
          return;
        }
        yield { type: 'text-delta', text: `ok ${id}` };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
}

const cfgOf = (statePath, chain, stickySessions) => ({
  statePath, chain, maxOutputTokens: 256, maxAttempts: 0, stickySessions,
  quotaCooldownMs: 1e9, rateLimitCooldownMs: 1e9, authCooldownMs: 1e9, errorCooldownMs: 1e9, maxCooldownMs: 1e9,
});

const text = () => ({ messages: [{ role: 'user', content: [{ type: 'text', text: 'do the thing' }] }], signal: new AbortController().signal });
const withSid = sid => ({ ...text(), sessionId: sid });

async function collect(router, options) {
  const chunks = [];
  for await (const chunk of router.adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

test('stickySessions defaults to off and normalizes a boolean', () => {
  assert.equal(normalizeConfig({}).stickySessions, false);
  assert.equal(normalizeConfig({ stickySessions: true }).stickySessions, true);
});

test('off: the same session still rotates per call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sticky-off-'));
  const calls = [];
  const router = makeRouter(fakeCtx({}, calls), cfgOf(join(dir, 'l.json'), [route('a'), route('b'), route('c')], false));
  for (let i = 0; i < 3; i++) await collect(router, withSid('s1'));
  assert.equal(new Set(calls).size, 3, `expected three different routes, got ${calls.join(', ')}`);
  rmSync(dir, { recursive: true, force: true });
});

test('on: one session stays on one route across calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sticky-on-'));
  const calls = [];
  const router = makeRouter(fakeCtx({}, calls), cfgOf(join(dir, 'l.json'), [route('a'), route('b'), route('c')], true));
  await collect(router, withSid('s1'));
  await collect(router, withSid('s1'));
  await collect(router, withSid('s1'));
  assert.deepEqual(calls, [calls[0], calls[0], calls[0]], `expected one route, got ${calls.join(', ')}`);
  rmSync(dir, { recursive: true, force: true });
});

test('different sessions still spread across routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sticky-sids-'));
  const calls = [];
  const router = makeRouter(fakeCtx({}, calls), cfgOf(join(dir, 'l.json'), [route('a'), route('b')], true));
  await collect(router, withSid('s1'));
  await collect(router, withSid('s2'));
  assert.notEqual(calls[0], calls[1], `expected two starting routes, got ${calls.join(', ')}`);
  rmSync(dir, { recursive: true, force: true });
});

test('a failed sticky route falls over and the pin moves to the route that served', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sticky-fail-'));
  const calls = [];
  const plan = {};
  const router = makeRouter(fakeCtx(plan, calls), cfgOf(join(dir, 'l.json'), [route('a'), route('b')], true));
  await collect(router, withSid('s1'));
  const first = calls[0];
  const second = first === 'nvidia/a' ? 'nvidia/b' : 'nvidia/a';
  plan[first] = { fail: { code: 'QUOTA', message: 'quota exceeded' } };
  calls.length = 0;
  await collect(router, withSid('s1'));
  assert.deepEqual(calls, [first, second], `expected fail-over ${first} -> ${second}, got ${calls.join(', ')}`);
  calls.length = 0;
  await collect(router, withSid('s1'));
  assert.deepEqual(calls, [second], `expected the pin to move to ${second}, got ${calls.join(', ')}`);
  rmSync(dir, { recursive: true, force: true });
});

test('no session id degrades to per-call rotation without throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sticky-nosid-'));
  const calls = [];
  const router = makeRouter(fakeCtx({}, calls), cfgOf(join(dir, 'l.json'), [route('a'), route('b')], true));
  await collect(router, text());
  await collect(router, text());
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0], calls[1], `expected rotation, got ${calls.join(', ')}`);
  rmSync(dir, { recursive: true, force: true });
});

test('an ineligible sticky route is skipped and the pin follows the route that served', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sticky-image-'));
  const calls = [];
  const router = makeRouter(fakeCtx({}, calls), cfgOf(join(dir, 'l.json'), [route('text-a'), route('vision-b')], true));
  await collect(router, withSid('s1')); // text step pins text-a
  const image = { sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'image', image: {} }, { type: 'text', text: 'look' }] }], signal: new AbortController().signal };
  calls.length = 0;
  await collect(router, image);
  assert.deepEqual(calls, ['nvidia/vision-b'], `expected the image step on vision-b, got ${calls.join(', ')}`);
  calls.length = 0;
  await collect(router, withSid('s1'));
  assert.deepEqual(calls, ['nvidia/vision-b'], `expected the pin to follow vision-b, got ${calls.join(', ')}`);
  rmSync(dir, { recursive: true, force: true });
});
