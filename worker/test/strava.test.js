import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleStravaWebhook } from '../src/strava.js';

const TEST_SECRET = 'a'.repeat(64);
const TEST_TOKEN = 'test-verification-token';
const CALLBACK = `https://example.test/strava/${TEST_SECRET}`;
const ACTIVITY = {
  object_type: 'activity',
  aspect_type: 'create',
  object_id: 12345678901,
  owner_id: 42,
  subscription_id: 123,
  event_time: 1797130433
};

function setup() {
  const pending = [];
  const rates = [];
  const digests = new Set();
  const env = {
    STRAVA_WEBHOOK_SECRET: TEST_SECRET,
    STRAVA_VERIFY_TOKEN: TEST_TOKEN,
    STRAVA_OWNER_ID: String(ACTIVITY.owner_id),
    STRAVA_SUBSCRIPTION_ID: String(ACTIVITY.subscription_id),
    GITHUB_PAT: 'test-github-token',
    WEBHOOK_RATE_LIMIT: {
      async limit({ key }) {
        rates.push(key);
        return { success: true };
      }
    },
    WEBHOOK_EVENT_LIMIT: {
      async limit({ key }) {
        const success = !digests.has(key);
        digests.add(key);
        return { success };
      }
    }
  };
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  return { env, ctx, pending, rates, digests };
}

function validationRequest(overrides = {}) {
  const url = new URL(CALLBACK);
  url.search = new URLSearchParams({
    'hub.mode': 'subscribe',
    'hub.challenge': 'the-challenge',
    'hub.verify_token': TEST_TOKEN,
    ...overrides
  });
  return url;
}

function delivery(event = ACTIVITY, url = CALLBACK) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event)
  });
}

test('GET verifies the Strava challenge before the subscription ID is configured', async () => {
  const env = { STRAVA_WEBHOOK_SECRET: TEST_SECRET, STRAVA_VERIFY_TOKEN: TEST_TOKEN };
  const response = await handleStravaWebhook(new Request(validationRequest()), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type'), /^application\/json/);
  assert.deepEqual(await response.json(), { 'hub.challenge': 'the-challenge' });

  const wrongToken = validationRequest({ 'hub.verify_token': 'invalid' });
  assert.equal((await handleStravaWebhook(new Request(wrongToken), env)).status, 403);
  const repeatedToken = validationRequest();
  repeatedToken.searchParams.append('hub.verify_token', TEST_TOKEN);
  assert.equal((await handleStravaWebhook(new Request(repeatedToken), env)).status, 403);
  const wrongMode = validationRequest({ 'hub.mode': 'unsubscribe' });
  assert.equal((await handleStravaWebhook(new Request(wrongMode), env)).status, 400);
  const emptyChallenge = validationRequest({ 'hub.challenge': '' });
  assert.equal((await handleStravaWebhook(new Request(emptyChallenge), env)).status, 400);
});

test('POST requires the exact path, configured owner, and subscription before any dispatch', async () => {
  const { env, ctx, pending, rates } = setup();
  const wrongPath = delivery(ACTIVITY, 'https://example.test/strava/no-secret');
  assert.equal((await handleStravaWebhook(wrongPath, env, ctx)).status, 401);
  for (const event of [{ ...ACTIVITY, owner_id: 43 }, { ...ACTIVITY, subscription_id: 124 }]) {
    assert.equal((await handleStravaWebhook(delivery(event), env, ctx)).status, 403);
  }
  for (const missing of ['STRAVA_WEBHOOK_SECRET', 'STRAVA_OWNER_ID', 'STRAVA_SUBSCRIPTION_ID', 'GITHUB_PAT', 'WEBHOOK_RATE_LIMIT', 'WEBHOOK_EVENT_LIMIT']) {
    assert.equal((await handleStravaWebhook(delivery(), { ...env, [missing]: undefined }, ctx)).status, 503);
  }
  assert.equal((await handleStravaWebhook(delivery(), env)).status, 503);
  assert.deepEqual(rates, []);
  assert.deepEqual(pending, []);
});

test('POST acknowledges ignored event types and rejects malformed or oversized activity creates', async () => {
  const { env, ctx, pending, rates } = setup();
  for (const event of [
    { ...ACTIVITY, object_type: 'athlete' },
    { ...ACTIVITY, aspect_type: 'update' },
    { ...ACTIVITY, aspect_type: 'delete' }
  ]) {
    assert.equal((await handleStravaWebhook(delivery(event), env, ctx)).status, 200);
  }
  for (const event of [null, [], { ...ACTIVITY, object_id: 0 }, { ...ACTIVITY, event_time: '1797130433' },
    { ...ACTIVITY, event_time: 1797130433000 }]) {
    assert.equal((await handleStravaWebhook(delivery(event), env, ctx)).status, 400);
  }
  const malformed = new Request(CALLBACK, { method: 'POST', body: '{' });
  assert.equal((await handleStravaWebhook(malformed, env, ctx)).status, 400);
  const oversized = new Request(CALLBACK, { method: 'POST', body: new Uint8Array(64 * 1024 + 1) });
  assert.equal((await handleStravaWebhook(oversized, env, ctx)).status, 413);
  assert.deepEqual(rates, []);
  assert.deepEqual(pending, []);
});

test('POST acknowledges before dispatch finishes and sends only the time and digest', { timeout: 2000 }, async t => {
  const { env, ctx, pending } = setup();
  const github = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, 'fetch', () => github.promise);
  const response = await handleStravaWebhook(delivery({ ...ACTIVITY, updates: { title: 'private title' } }), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal(pending.length, 1);
  github.resolve(new Response(null, { status: 204 }));
  await Promise.all(pending);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, request] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://api.github.com/repos/AEliu/concept2-backup/dispatches');
  assert.equal(request.method, 'POST');
  const body = JSON.parse(request.body);
  assert.equal(body.event_type, 'strava_activity_created');
  assert.deepEqual(Object.keys(body.client_payload).sort(), ['event_digest', 'event_time']);
  assert.equal(body.client_payload.event_time, ACTIVITY.event_time);
  assert.match(body.client_payload.event_digest, /^[a-f0-9]{64}$/);
});

test('POST deduplicates a retried delivery and distinguishes activities in the same second', async t => {
  const { env, ctx, pending, rates, digests } = setup();
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const replay = { ...ACTIVITY, updates: { ignored: 'extra delivery metadata' } };
  for (const event of [ACTIVITY, replay, { ...ACTIVITY, object_id: ACTIVITY.object_id + 1 }]) {
    assert.equal((await handleStravaWebhook(delivery(event), env, ctx)).status, 200);
  }
  await Promise.all(pending);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(rates, Array(3).fill('strava-activities'));
  assert.equal(digests.size, 2);
  for (const delivery of fetch.mock.calls) {
    const digest = JSON.parse(delivery.arguments[1].body).client_payload.event_digest;
    assert.equal(digests.has(`strava:${digest}`), true);
  }
});

test('POST rate limits a valid delivery before consuming its deduplication key', async () => {
  const { env, ctx, pending, digests } = setup();
  env.WEBHOOK_RATE_LIMIT.limit = async () => ({ success: false });
  const response = await handleStravaWebhook(delivery(), env, ctx);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.equal(digests.size, 0);
  assert.deepEqual(pending, []);
});

test('background dispatch retries a transient failure with the same payload', async t => {
  const { env, ctx, pending } = setup();
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 502 }));
  assert.equal((await handleStravaWebhook(delivery(), env, ctx)).status, 200);
  await Promise.all(pending);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(fetch.mock.calls[0].arguments[1].body, fetch.mock.calls[1].arguments[1].body);
});

test('failed background delivery logs a fixed message without upstream error details', async t => {
  const { env, ctx, pending } = setup();
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error(`${CALLBACK} ${env.GITHUB_PAT}`);
  });
  const log = t.mock.method(console, 'error', () => {});
  assert.equal((await handleStravaWebhook(delivery(), env, ctx)).status, 200);
  await Promise.all(pending);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['Strava webhook dispatch failed']]);
});
