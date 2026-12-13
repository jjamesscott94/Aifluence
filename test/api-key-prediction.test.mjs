import assert from 'node:assert/strict';
import test from 'node:test';
import { POST as createApiKey } from '../src/app/api/api-keys/route.ts';
import { POST as validateApiKeyRoute } from '../src/app/api/validate-key/route.js';
import { POST as githubSummarizer } from '../src/app/api/github-summarizer/route.js';
import { readApiKeyRows, resetApiKeyStore } from './mocks/supabase-memory.mjs';
import { mantissaFromBase36Fraction, predictFollowingMantissas, suffixFromMantissa } from './v8-math-random-predictor.mjs';

const OBSERVED_KEYS = 72;

function splitIssuedKey(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(.*?)(\d{13})([0-9a-z]+)$/);
  if (!match) return null;
  const fraction = match[3];
  const mantissa = mantissaFromBase36Fraction(fraction);
  if (mantissa === null) return null;
  return { prefix: match[1], fraction, mantissa };
}

async function postJson(handler, url, body, headers = {}) {
  const response = await handler(new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));
  const payload = await response.json();
  return { status: response.status, payload };
}

async function issueKey(userId, name) {
  globalThis.__apiKeyTestSessionUser = { id: userId };
  return postJson(createApiKey, 'http://localhost/api/api-keys', { name, limit: 1000 });
}

function candidatesFromObservedKeys(issuedValues, timeStart, timeEnd) {
  const parsed = issuedValues.map(splitIssuedKey);
  if (parsed.some((entry) => entry === null)) return [];
  const prefixes = new Set(parsed.map((entry) => entry.prefix));
  if (prefixes.size !== 1) return [];
  const prefix = parsed[0].prefix;
  const forecast = predictFollowingMantissas(parsed.map((entry) => entry.mantissa), 1);
  if (!forecast) return [];
  const suffix = suffixFromMantissa(forecast[0]);
  const candidates = [];
  for (let timestamp = timeStart; timestamp <= timeEnd; timestamp++) {
    candidates.push(`${prefix}${timestamp}${suffix}`);
  }
  return candidates;
}

test('a signed-in user cannot derive the next API key issued to someone else', async () => {
  resetApiKeyStore();
  const observed = [];
  for (let index = 0; index < OBSERVED_KEYS; index++) {
    const created = await issueKey('user-a', `observed-${index}`);
    assert.equal(created.status, 200);
    observed.push(created.payload.value);
  }

  const timeStart = Date.now();
  const victim = await issueKey('user-b', 'victim');
  const timeEnd = Date.now();
  assert.equal(victim.status, 200);

  const candidates = candidatesFromObservedKeys(observed, timeStart, timeEnd);
  const derivedVictimKey = candidates.includes(victim.payload.value);
  assert.equal(derivedVictimKey, false);
});

test('a value derived from another user\'s keys is rejected by validate-key and the summarizer', async () => {
  resetApiKeyStore();
  globalThis.__apiKeyTestSessionUser = null;
  const observed = [];
  for (let index = 0; index < OBSERVED_KEYS; index++) {
    const created = await issueKey('user-a', `observed-${index}`);
    assert.equal(created.status, 200);
    observed.push(created.payload.value);
  }

  const timeStart = Date.now();
  const victim = await issueKey('user-b', 'victim');
  const timeEnd = Date.now();
  assert.equal(victim.status, 200);
  const victimRowBefore = readApiKeyRows().find((row) => row.user_id === 'user-b');
  const usageBefore = victimRowBefore.usage;

  const candidates = candidatesFromObservedKeys(observed, timeStart, timeEnd);

  globalThis.__apiKeyTestSessionUser = null;
  let validateAccepted = false;
  let summarizerAccepted = false;
  for (const candidate of candidates) {
    const validation = await postJson(validateApiKeyRoute, 'http://localhost/api/validate-key', { apiKey: candidate });
    if (validation.status === 200) validateAccepted = true;

    const summary = await postJson(
      githubSummarizer,
      'http://localhost/api/github-summarizer',
      { githubUrl: 'https://github.com/example/example' },
      { 'x-api-key': candidate },
    );
    if (summary.status !== 401) summarizerAccepted = true;
  }

  const victimRowAfter = readApiKeyRows().find((row) => row.user_id === 'user-b');
  assert.equal(validateAccepted, false);
  assert.equal(summarizerAccepted, false);
  assert.equal(victimRowAfter.usage, usageBefore);
});

test('unknown values are rejected and do not change stored usage', async () => {
  resetApiKeyStore();
  const created = await issueKey('user-b', 'real');
  assert.equal(created.status, 200);
  const usageBefore = readApiKeyRows().find((row) => row.user_id === 'user-b').usage;
  globalThis.__apiKeyTestSessionUser = null;

  const validation = await postJson(validateApiKeyRoute, 'http://localhost/api/validate-key', {
    apiKey: 'not-a-real-key',
  });
  const summary = await postJson(
    githubSummarizer,
    'http://localhost/api/github-summarizer',
    { githubUrl: 'https://github.com/example/example' },
    { 'x-api-key': 'not-a-real-key' },
  );

  assert.equal(validation.status, 401);
  assert.equal(summary.status, 401);
  assert.equal(readApiKeyRows().find((row) => row.user_id === 'user-b').usage, usageBefore);
});
